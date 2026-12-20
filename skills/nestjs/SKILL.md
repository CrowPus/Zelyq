---
name: nestjs
description: Build and verify a Zelyq NestJS API project — Node 24, its own PostgreSQL 18 through Kysely, node-pg-migrate migrations, pg-boss jobs and Vitest. Use for projects whose zelyq.runtime.json declares the nestjs stack.
---

# NestJS API

## The user's request wins

Everything below describes the starter's defaults. When the request says
otherwise, follow the request: their module names, folder layout, routes and
README. The `notes` feature (`src/notes/`, `migrations/*_notes.sql`, the
`note.created` job and their tests) is an example: replace it with what they
asked for rather than building beside it. Keep `/health`, `src/config.ts`,
`src/migrate.ts`, `src/jobs/` and the three database users.

A long specification with numbered requirements or phases is a programme, not a
feature: call `use_skill("spec-driven-production-build")` and follow it.

## You have a step budget: spend it building

- Do not verify the starter first. It is known-good and every check passes.
- Call `start_preview` once, early. It installs, migrates, and starts the API
  with the job worker in the same process. Do not run `npm run dev` yourself.
- To check your work, run `npm run check`, once, as one step. It runs exactly
  the project's checks (types, lint, tests, build), the same ones Zelyq runs
  when your turn ends.
- After editing, `npm run format` fixes formatting and import order.

## Map

| Path | What it is |
| --- | --- |
| `src/main.ts` | The API's entry: reads settings, starts Nest, `--with-worker` also starts the worker |
| `src/worker.ts` | The worker on its own, for deploys |
| `src/app.ts`, `src/app.module.ts` | Nest setup, Swagger at `/docs`, the module list |
| `src/config.ts` | Every setting, read from the environment and checked with zod |
| `src/database/schema.ts` | Kysely table types: one interface per table |
| `src/jobs/queues.ts` | Queue names and the data each job carries |
| `src/jobs/jobs.ts` | `JobSender`: adds a job inside your transaction |
| `src/jobs/worker.ts` | Which handler works which queue |
| `src/migrate.ts` | Runs migrations, sets up pg-boss and the queues, sets every user's rights |
| `src/validation.ts` | `parse(schema, value)`: a zod check that answers 400 with the issues |
| `migrations/` | Plain SQL migrations, `-- Up Migration` then `-- Down Migration` |
| `test/` | Vitest on the test database; `helpers.ts` gives its URLs |

## Settings and secrets

- A new setting goes in `settings` in `src/config.ts`, in the `configOrExit([...])`
  list of each entry that needs it, and in `.env.example` with a placeholder.
- Secrets come from Vault as environment variables. Never write a value into
  source, a test, a log line or `.env.example`. Use `list_secret_names` to see
  what the app gets. Nothing reads a `.env` file.
- A missing setting stops the process with a message naming it. Keep it that
  way: no defaults for anything secret.

## The database

Three users, and the code relies on their separation:

- **Migration user** (`DATABASE_MIGRATE_URL`): owns every table. Only `migrate` uses it.
- **App user** (`DATABASE_URL`): reads and writes rows, adds jobs. It cannot create,
  change or drop a table, so DDL in app code fails with "permission denied".
- **Jobs user** (`JOBS_DATABASE_URL`): works the queue in schema `pgboss`. It cannot
  see the app's tables; handlers use the app's Kysely instance for data.

To change a table:

1. `npm run db:new -- what-changed`, then write the SQL, up and down.
2. Update `src/database/schema.ts` to match.
3. The preview migrates when it starts. Run `npm run db:migrate` yourself only if the
   preview is already running.

New tables in `public` are granted to the app user by `migrate`. A new schema needs
its grants added in `src/migrate.ts`.

## Jobs (pg-boss)

1. Name the queue and its data in `src/jobs/queues.ts`. `migrate` creates every
   queue listed there.
2. Send the job with `jobs.send(trx, QUEUES.x, data)` inside the transaction that
   saves the data it is about. If the transaction rolls back, there is no job.
3. Work it in `src/jobs/worker.ts` with a handler like `src/notes/note-created.job.ts`.
   Make handlers safe to run twice: a job can be retried.

Never call `start()` on a PgBoss in the API, never pass `partition: true`, and never
turn on `migrate`, `reindex` or `persistQueueStats` in the worker. Each of those changes
tables while running, which the jobs user is not allowed to do. Schedules and queue
options belong in `migrate`.

## Tests

- `npm test` runs on `TEST_DATABASE_URL`, never the dev database. The global setup
  migrates it first, so tests see the same tables and rights as the app.
- Empty the tables a test uses in `beforeEach`, as the migration user (see
  `test/notes.test.ts`). The app user is not meant to clean up.
- Test through HTTP with supertest and `createApp`, and the rights with a plain `pg`
  client as the user in question (see `test/jobs.test.ts`).

## Shipping

- `Dockerfile` builds on `node:24-bookworm-slim`, runs as `node`, and answers its own
  health check. Run `node dist/migrate.js` before the new version takes traffic, and
  `node dist/worker.js` as a process of its own beside the API.
- Node 24 is named in `.nvmrc`, `engines` and the Dockerfile. Change all three together.
