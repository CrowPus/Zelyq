# NestJS API

A NestJS API on Node 24, with its own PostgreSQL 18. Code is in `src/`, tests
in `test/`, migrations in `migrations/`. `zelyq.runtime.json` says how the
project installs, runs and is checked. The nestjs guide says more.

- What the person asked for wins over the starter's layout: their names,
  structure and README. The `notes` feature is an example; replace it.
- Start the API with Zelyq's `start_preview`; do not run `npm run dev` yourself.
  The preview runs the job worker in the same process.
- Settings are read only in `src/config.ts`, from the environment. A new one goes
  there and in `.env.example`. Secrets come from Vault: never in source, logs or
  `.env.example` values.
- Change a table with `npm run db:new -- what-changed`, then write its SQL (up and
  down). Migrations run before the API starts, as the migration user. The app
  user cannot create, change or drop a table, so never do it from app code.
- Queries go through Kysely (`src/database/`); add new tables to `schema.ts`.
- A background job: add its queue to `src/jobs/queues.ts` (`migrate` creates
  it), send it with `JobSender.send(trx, ...)` inside the transaction that saves
  its data, and work it in `src/jobs/worker.ts`. Never `start()` pg-boss in the
  API and never use `partition: true`.
- Validate request bodies with zod through `parse()` in `src/validation.ts`.
- Tests use their own database (`TEST_DATABASE_URL`), never the dev one.
- To check your work, `npm run check`, once. Zelyq also runs every check when a
  turn ends.
