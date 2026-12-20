import type { Kysely } from "kysely";
import { PgBoss } from "pg-boss";
import type { Database } from "../database/schema.js";
import { noteCreated } from "../notes/note-created.job.js";
import { type JobData, QUEUES } from "./queues.js";

/**
 * pg-boss as the worker runs it: on the jobs user, which owns nothing and
 * cannot change a table. Everything pg-boss would otherwise change while it
 * runs is off here and done by `migrate` instead:
 *
 * - `migrate: false`: the queue tables are created and upgraded by `migrate`.
 * - `reindex: false`: no index rebuilds while running.
 * - `persistQueueStats` stays off: no daily statistics tables.
 * - Queues are created by `migrate`, never with `partition: true`.
 */
export function workerBoss(jobsDatabaseUrl: string): PgBoss {
  return new PgBoss({
    connectionString: jobsDatabaseUrl,
    migrate: false,
    reindex: false,
    persistQueueStats: false,
    application_name: "{{projectSlug}}-worker",
  });
}

/**
 * Starts working every queue. Handlers get the app's database (the app user)
 * for the app's own data; the jobs user is only for the queue. Returns a stop.
 */
export async function startWorker(
  jobsDatabaseUrl: string,
  db: Kysely<Database>,
  log: (message: string) => void = console.log,
): Promise<{ boss: PgBoss; stop: () => Promise<void> }> {
  const boss = workerBoss(jobsDatabaseUrl);
  boss.on("error", (error) => log(`jobs: ${error.message}`));
  await boss.start();
  await boss.work<JobData[typeof QUEUES.noteCreated]>(QUEUES.noteCreated, async (jobs) => {
    for (const job of jobs) await noteCreated(db, job.data);
  });
  log(`jobs: working ${Object.values(QUEUES).join(", ")}`);
  return { boss, stop: () => boss.stop({ graceful: true, timeout: 10_000 }) };
}
