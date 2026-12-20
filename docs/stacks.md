# Stacks and the runtime contract

A stack is a folder in [`templates/`](../templates/) with a `template.json`. A stack that runs
more than one dev server — or a backend at all — also has a `zelyq.runtime.json`, which tells
the runtime how to install it, start it, and check it. This page describes that file.

## `zelyq.runtime.json`

```json
{
  "version": 1,
  "stack": "nestjs",
  "install": [{ "command": "pnpm install --frozen-lockfile", "timeoutMs": 600000 }],
  "services": [
    { "id": "backend", "argv": ["pnpm", "dev"], "healthPath": "/health" }
  ],
  "checks": [{ "name": "Tests", "command": "pnpm test" }]
}
```

| Field | Meaning |
| --- | --- |
| `stack` | One of `react-fastapi`, `fastapi`, `nestjs`. It decides which toolchain the host needs. |
| `install` | Commands run when the dependency files change, or an install folder is missing. |
| `services` | A `backend`, then optionally a `frontend`. See below. |
| `migrate` | Optional. Brings Zelyq's own development database up to date before the backend starts. |
| `database` | Optional. `{ "engine": "postgresql" }` gives the project its own PostgreSQL. See below. |
| `checks` | The commands the agent runs to call a change done. |

The file is project content, so it is parsed as untrusted input: working directories must stay
inside the project, unknown keys are refused, and timeouts are bounded.

### One service or two

- **Backend and frontend.** The frontend is what the browser opens. The backend listens on a
  private port, and the frontend reaches it through `ZELYQ_API_TARGET`.
- **Backend alone.** For an API-only stack. The backend is the preview itself: it gets the
  preview's port and host, so its health page and API docs open in the browser.

Each service gets its own `PORT` and `HOST`, and `{port}` and `{host}` in `argv` are replaced
with the same values. An app that reads `PORT` listens where Zelyq checks it.

### Dependencies

An install is skipped while the dependency files in each install directory are unchanged and
their install folders exist: `package.json`, `package-lock.json` and `pnpm-lock.yaml` install
into `node_modules`; `pyproject.toml`, `uv.lock` and `.python-version` into `.venv`.

## A project's own PostgreSQL

A stack whose manifest says `"database": { "engine": "postgresql" }` gets a PostgreSQL 18 of its
own while it is being built. Only the container runtime provides it (`ZELYQ_RUNTIME=container`).
The local runtime refuses such a project and says so.

- **One container per project.** It sits on a network of its own with no route out, and the
  project's own container is the only other thing on it. No port is published, so nothing on the
  host's other networks or the internet reaches it, and no other project does either.
- **Two databases.** `app` is for development and keeps its data. `app_test` is for tests, so a
  test run never touches what someone built by hand.
- **Two users.** `app_owner` owns the tables and is what migrations use. `app_user` is what the
  app connects as: it reads and writes rows, and cannot create, change or drop anything.
- **Kept between restarts.** The data is in a volume. The database stops when the preview stops
  or goes idle, starts again with the next preview or command, and is deleted with the project.
- **Limited.** 256 MB of memory by default (`ZELYQ_PREVIEW_DATABASE_MEMORY`), one CPU.
- **A database keeps its version.** The major version it was made with is recorded, and it is
  always started with that one: a newer server never opens an older one's data folder.

Commands and the preview get:

| Variable | Connects as | To |
| --- | --- | --- |
| `DATABASE_URL` | `app_user` | `app` |
| `DATABASE_MIGRATE_URL` | `app_owner` | `app` |
| `TEST_DATABASE_URL` | `app_user` | `app_test` |
| `TEST_DATABASE_MIGRATE_URL` | `app_owner` | `app_test` |
| `JOBS_DATABASE_URL` | `app_jobs` | `app` |
| `TEST_JOBS_DATABASE_URL` | `app_jobs` | `app_test` |

`app_jobs` is for a job queue kept in the database, such as pg-boss. It may connect and nothing
more: the project's migrations give it the queue's schema, and it never sees the app's tables.
Databases made before it was added are left as they were, without it.

A project connected to a database of its own keeps its `DATABASE_URL`; only the test variables
are added. The passwords are made for each project and kept beside the projects, never
in one; the superuser's is never handed out.

## Capabilities

A runtime host says what it can run in its health answer.

| Capability | Meaning |
| --- | --- |
| `react-fastapi-v1` | The host has `uv`, so it can run a Python stack. The name predates the other stacks. |
| `managed-runtime-v2` | The host understands every stack above and a backend with no frontend. |
| `preview-postgres-v1` | The host gives a project that asks for one its own PostgreSQL. |

A Python stack needs `react-fastapi-v1`. Anything other than the two-service React + FastAPI
manifest needs `managed-runtime-v2`, and a manifest with `database` needs `preview-postgres-v1`. A remote runtime host that lacks one is refused before the
preview starts, with a message saying to upgrade it, rather than failing to read the manifest.
