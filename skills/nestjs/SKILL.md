---
name: nestjs
description: Build and verify a Zelyq NestJS API project — Node 24, TypeScript, the person's own PostgreSQL (optional) through Kysely, node-pg-migrate SQL migrations, Vitest and Biome. Use for projects whose zelyq.runtime.json declares the nestjs stack.
---

# NestJS API

## The user's request wins

Everything below describes the starter's defaults. When the request says
otherwise, follow the request: their module names, folder layout, routes and
README. The `notes` feature (`src/notes/`, `migrations/*_notes.sql` and its
tests) is an example: replace it with what they asked for rather than building
beside it. Keep `/health` and `src/config.ts`.

A long specification with numbered requirements or phases is a programme, not a
feature: call `use_skill("spec-driven-production-build")` and follow it.

## You have a step budget: spend it building

- Do not verify the starter first. It is known-good and every check passes.
- Call `start_preview` once, early. It installs and starts the API. Do not run
  `npm run dev` yourself.
- To check your work, run `npm run check`, once, as one step. It runs exactly
  the project's checks (types, lint, tests, build), the same ones Zelyq runs
  when your turn ends.
- After editing, `npm run format` fixes formatting and import order.

## Map

| Path | What it is |
| --- | --- |
| `src/main.ts` | The entry: reads settings, starts Nest on `HOST:PORT` |
| `src/app.ts`, `src/app.module.ts` | Nest setup, Swagger at `/docs`, the module list |
| `src/config.ts` | Every setting, read from the environment and checked with zod |
| `src/database/database.ts` | The Kysely instance, or none; `connected(db)` answers 503 without one |
| `src/database/schema.ts` | Kysely table types: one interface per table |
| `src/migrate.ts` | Runs the SQL migrations on `DATABASE_URL` |
| `src/validation.ts` | `parse(schema, value)`: a zod check that answers 400 with the issues |
| `migrations/` | Plain SQL migrations, `-- Up Migration` then `-- Down Migration` |
| `test/` | Vitest; database tests run only with `TEST_DATABASE_URL` |

## Settings and secrets

- A new setting goes in the schema in `src/config.ts`, and in `.env.example`
  with an empty value or a placeholder.
- Secrets come from Vault as environment variables. Never write a value into
  source, a test, a log line or `.env.example`. Use `list_secret_names` to see
  what the app gets. Nothing reads a `.env` file.
- A setting that is set but wrong stops the process with a message naming it.

## The database

The database is the person's own PostgreSQL, from `DATABASE_URL`. Zelyq does not
make one. It is optional:

- Without it the app starts, `/health` says `"database": "not connected"`, and
  anything that needs the database answers 503 with how to connect one. Keep it
  that way: get the database through `connected(this.db)`.
- If the person wants their data kept, tell them to connect their PostgreSQL in
  the Backend panel ("My PostgreSQL database"). Never invent a URL or start a
  database yourself.

To change a table:

1. `npm run migrate:new -- what-changed`, then write the SQL, up and down.
2. Update `src/database/schema.ts` to match.
3. Migrations run only when someone runs `npm run migrate`. It changes the
   person's database: ask before running it.

## Tests

- `npm test` needs no database. Tests that do use `TEST_DATABASE_URL`, a
  database they may empty, and are skipped without it (see `test/notes.test.ts`,
  which also migrates it first and refuses to run on `DATABASE_URL`).
- Test through HTTP with supertest and `createApp`.

## Shipping

- `Dockerfile` builds on `node:24-bookworm-slim`, runs as `node`, and answers its
  own health check. Run `node dist/migrate.js` before a new version takes
  traffic. `/docs` is off there unless `API_DOCS=on`.
- Node 24 is named in `.nvmrc`, `engines` and the Dockerfile. Change all three
  together.
