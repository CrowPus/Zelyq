import path from "node:path";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { configOrExit, userOf } from "./config.js";
import { QUEUES } from "./jobs/queues.js";

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/**
 * Brings a database up to date, as the migration user, before the app takes
 * traffic. The only process that changes structure:
 *
 * 1. The app's tables, from `migrations/` (node-pg-migrate, plain SQL). Its
 *    record of what ran is in a schema of its own, `migrations`.
 * 2. The job queue's tables (pg-boss's `pgboss` schema): installed or
 *    upgraded, every index it builds in the background finished, and every
 *    queue in `QUEUES` created.
 * 3. Who may do what, said again every time:
 *    - the app user: read and write the app's rows; in `pgboss`, only add a
 *      job (in the same transaction as its data);
 *    - the jobs user: work the queue in `pgboss`; nothing in the app's tables;
 *    - neither may create, change or drop anything.
 */
export async function migrate(input: {
  migrateUrl: string;
  appUser: string;
  jobsUser: string;
  log?: (message: string) => void;
}): Promise<void> {
  const log = input.log ?? console.log;

  await runner({
    databaseUrl: input.migrateUrl,
    dir: migrationsDir,
    direction: "up",
    migrationsTable: "pgmigrations",
    migrationsSchema: "migrations",
    createMigrationsSchema: true,
    useGlob: false,
    log: (message: string) => log(`migrations: ${message}`),
    noLock: false,
  });

  const boss = new PgBoss({
    connectionString: input.migrateUrl,
    migrate: true,
    supervise: false,
    schedule: false,
  });
  boss.on("error", (error) => log(`jobs: ${error.message}`));
  await boss.start();
  // An upgrade can leave index builds for later; they finish here, not in the worker.
  for (let waited = 0; ; waited += 1) {
    const pending = (await boss.getBamStatus()).filter((row) => row.status !== "completed");
    if (pending.length === 0) break;
    if (waited >= 600)
      throw new Error("The job queue's index builds did not finish in 10 minutes.");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  for (const queue of Object.values(QUEUES)) await boss.createQueue(queue);
  await boss.stop({ graceful: true, timeout: 10_000 });
  log(`jobs: queues ready (${Object.values(QUEUES).join(", ")})`);

  const client = new pg.Client({ connectionString: input.migrateUrl });
  await client.connect();
  try {
    const app = client.escapeIdentifier(input.appUser);
    const jobs = client.escapeIdentifier(input.jobsUser);
    await client.query(`
      -- The app's tables: rows for the app user; nothing for the jobs user.
      GRANT USAGE ON SCHEMA public TO ${app};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${app};
      GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${app};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${app};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${app};
      REVOKE ALL ON SCHEMA public FROM ${jobs};
      REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${jobs};

      -- The record of migrations: the migration user's alone.
      REVOKE ALL ON SCHEMA migrations FROM PUBLIC, ${app}, ${jobs};
      REVOKE ALL ON ALL TABLES IN SCHEMA migrations FROM PUBLIC, ${app}, ${jobs};
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA migrations FROM PUBLIC, ${app}, ${jobs};

      -- The queue: start from nothing, then exactly what each needs.
      REVOKE ALL ON SCHEMA pgboss FROM PUBLIC, ${app}, ${jobs};
      REVOKE ALL ON ALL TABLES IN SCHEMA pgboss FROM PUBLIC, ${app}, ${jobs};
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA pgboss FROM PUBLIC, ${app}, ${jobs};
      REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pgboss FROM PUBLIC, ${app}, ${jobs};
      GRANT USAGE ON SCHEMA pgboss TO ${app}, ${jobs};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO ${jobs};
      GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA pgboss TO ${jobs};
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO ${jobs};
      -- Adding a job: read the queue's settings, insert, and read back the new job's id.
      GRANT SELECT ON pgboss.queue TO ${app};
      GRANT INSERT, SELECT (id, start_after) ON pgboss.job, pgboss.job_common TO ${app};
      GRANT EXECUTE ON FUNCTION pgboss.job_now() TO ${app};
    `);
  } finally {
    await client.end();
  }
  log("rights: the app user reads and writes rows; the jobs user works the queue");
}

// `npm run migrate`: the database in DATABASE_MIGRATE_URL; rights for the users in the other two.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = configOrExit(["DATABASE_MIGRATE_URL", "DATABASE_URL", "JOBS_DATABASE_URL"]);
  migrate({
    migrateUrl: config.DATABASE_MIGRATE_URL,
    appUser: userOf(config.DATABASE_URL),
    jobsUser: userOf(config.JOBS_DATABASE_URL),
  }).catch((error: unknown) => {
    console.error(`The database could not be brought up to date: ${(error as Error).message}`);
    process.exit(1);
  });
}
