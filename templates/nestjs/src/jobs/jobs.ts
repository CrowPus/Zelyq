import type { Kysely, Transaction } from "kysely";
import { fromKysely, PgBoss } from "pg-boss";
import type { Database } from "../database/schema.js";
import type { JobData, QueueName } from "./queues.js";

/**
 * Adds jobs, as the app's own user, inside the app's own transaction: a job is
 * saved with the data it is about, or not at all. It is never started, so it
 * never runs maintenance or changes a table; the worker works the jobs.
 */
export class JobSender {
  private readonly boss: PgBoss;

  constructor(db: Kysely<Database>) {
    // migrate and supervise stay off: pg-boss's Kysely adapter is only for
    // adding jobs, and this user may not change a table anyway.
    this.boss = new PgBoss({
      db: fromKysely(db),
      migrate: false,
      supervise: false,
      schedule: false,
    });
  }

  async send<Q extends QueueName>(
    trx: Transaction<Database>,
    queue: Q,
    data: JobData[Q],
  ): Promise<string> {
    const id = await this.boss.send(queue, data as object, { db: fromKysely(trx) });
    if (!id) throw new Error(`The ${queue} job was not added.`);
    return id;
  }
}

/** Nest's token for the JobSender. */
export const JOBS = Symbol("JOBS");
