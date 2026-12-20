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

## A database

Zelyq does not make a database for a project. A stack that uses one reads it from `DATABASE_URL`,
which the developer sets by connecting their own PostgreSQL or MySQL in the Backend panel. A stack
must also start without one, and say plainly how to connect one, so a new project previews at once.
The React + Python starter shows the pattern: a SQLite file under `.runtime-data` until a
database is connected.

An early NestJS starter asked for one with `"database"` in this file. That key is refused, with a
message saying to remove it and connect a database in the Backend panel.

## Capabilities

A runtime host says what it can run in its health answer.

| Capability | Meaning |
| --- | --- |
| `react-fastapi-v1` | The host has `uv`, so it can run a Python stack. The name predates the other stacks. |
| `managed-runtime-v2` | The host understands every stack above and a backend with no frontend. |

A Python stack needs `react-fastapi-v1`. Anything other than the two-service React + FastAPI
manifest needs `managed-runtime-v2`. A remote runtime host that lacks one is refused before the
preview starts, with a message saying to upgrade it, rather than failing to read the manifest.
