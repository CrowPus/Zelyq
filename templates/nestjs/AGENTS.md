# NestJS API

A NestJS API on Node 24. Code is in `src/`, tests in `test/`, SQL migrations in
`migrations/`. `zelyq.runtime.json` says how the project installs, runs and is
checked. The nestjs guide says more.

- What the person asked for wins over the starter's layout: their names,
  structure and README. The `notes` feature is an example; replace it.
- Start the API with Zelyq's `start_preview`; do not run `npm run dev` yourself.
- The database is the person's own PostgreSQL, from `DATABASE_URL`. It is
  optional: without it the app starts, `/health` says no database is connected,
  and features that need one answer 503 saying how to connect it. If they want
  one, they connect it in the Backend panel; never invent a database or a URL.
- Settings are read only in `src/config.ts`, from the environment. A new one goes
  there and in `.env.example`. Secrets come from Vault: never in source, logs or
  `.env.example` values.
- Change a table with `npm run migrate:new -- what-changed`, then write its SQL
  (up and down), and add the table to `src/database/schema.ts`. Migrations run
  only when someone runs `npm run migrate`; ask before running it against their
  database.
- Queries go through Kysely (`src/database/`). Validate request bodies with zod
  through `parse()` in `src/validation.ts`.
- Tests that need a database use `TEST_DATABASE_URL`, never `DATABASE_URL`, and
  are skipped without it.
- To check your work, `npm run check`, once. Zelyq also runs every check when a
  turn ends.
