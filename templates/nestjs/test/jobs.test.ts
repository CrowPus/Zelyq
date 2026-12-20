import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "../src/database/database.js";
import { JobSender } from "../src/jobs/jobs.js";
import { QUEUES } from "../src/jobs/queues.js";
import { startWorker } from "../src/jobs/worker.js";
import { testDatabase } from "./helpers.js";

const { urls } = testDatabase();
const db = createDatabase(urls.app, 2);
const jobs = new JobSender(db);

/** A plain connection as one of the three users, for asking it to do something. */
async function as(
  url: string,
  query: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(query);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  } finally {
    await client.end();
  }
}

async function count(sql: string): Promise<number> {
  const client = new pg.Client({ connectionString: urls.migrate });
  await client.connect();
  try {
    return Number((await client.query(sql)).rows[0].count);
  } finally {
    await client.end();
  }
}

beforeEach(async () => {
  const client = new pg.Client({ connectionString: urls.migrate });
  await client.connect();
  await client.query("TRUNCATE notes; DELETE FROM pgboss.job;");
  await client.end();
});

afterAll(async () => {
  await db.destroy();
});

describe("a job and its data are saved together", () => {
  it("a rolled-back transaction leaves no job, and no note", async () => {
    await expect(
      db.transaction().execute(async (trx) => {
        const note = await trx
          .insertInto("notes")
          .values({ body: "never kept" })
          .returning("id")
          .executeTakeFirstOrThrow();
        await jobs.send(trx, QUEUES.noteCreated, { noteId: note.id });
        throw new Error("something later failed");
      }),
    ).rejects.toThrow("something later failed");
    expect(await count("SELECT count(*) FROM notes")).toBe(0);
    expect(await count("SELECT count(*) FROM pgboss.job WHERE name = 'note.created'")).toBe(0);
  });

  it("a committed transaction keeps both", async () => {
    await db.transaction().execute(async (trx) => {
      const note = await trx
        .insertInto("notes")
        .values({ body: "kept" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await jobs.send(trx, QUEUES.noteCreated, { noteId: note.id });
    });
    expect(await count("SELECT count(*) FROM notes")).toBe(1);
    expect(await count("SELECT count(*) FROM pgboss.job WHERE name = 'note.created'")).toBe(1);
  });

  it("the worker works the job as the jobs user, and the data as the app user", async () => {
    const note = await db.transaction().execute(async (trx) => {
      const saved = await trx
        .insertInto("notes")
        .values({ body: "work me" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await jobs.send(trx, QUEUES.noteCreated, { noteId: saved.id });
      return saved;
    });
    const errors: string[] = [];
    const worker = await startWorker(urls.jobs, db, (message) => {
      if (message.startsWith("jobs: ") && !message.includes("working")) errors.push(message);
    });
    try {
      let processed: Date | null = null;
      for (let i = 0; i < 40 && !processed; i++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        processed = (
          await db
            .selectFrom("notes")
            .select("processed_at")
            .where("id", "=", note.id)
            .executeTakeFirstOrThrow()
        ).processed_at;
      }
      expect(processed).toBeInstanceOf(Date);
      // It never needed to change a table: nothing went wrong while it ran.
      expect(errors).toEqual([]);
    } finally {
      await worker.stop();
    }
  });
});

describe("each user can do only its own part", () => {
  it("the jobs user cannot read the app's tables", async () => {
    const read = await as(urls.jobs, "SELECT * FROM public.notes");
    expect(read.ok).toBe(false);
    expect(read.ok ? "" : read.error).toMatch(/permission denied/);
  });

  it("the app user cannot create, change or drop a table", async () => {
    for (const statement of [
      "CREATE TABLE public.mine (x int)",
      "ALTER TABLE notes ADD COLUMN x int",
      "DROP TABLE notes",
      "CREATE TABLE pgboss.mine (x int)",
      "DROP TABLE pgboss.job",
    ]) {
      const tried = await as(urls.app, statement);
      expect(tried.ok, statement).toBe(false);
      expect(tried.ok ? "" : tried.error, statement).toMatch(/permission denied|must be owner/);
    }
  });

  it("the jobs user cannot change the queue's tables either", async () => {
    for (const statement of [
      "CREATE TABLE pgboss.mine (x int)",
      "ALTER TABLE pgboss.job ADD COLUMN x int",
      "REINDEX TABLE pgboss.job",
      "DROP TABLE pgboss.job",
    ]) {
      const tried = await as(urls.jobs, statement);
      expect(tried.ok, statement).toBe(false);
      expect(tried.ok ? "" : tried.error, statement).toMatch(/permission denied|must be owner/);
    }
  });

  it("the app user can add a job but cannot read what jobs carry", async () => {
    const read = await as(urls.app, "SELECT data FROM pgboss.job");
    expect(read.ok).toBe(false);
    expect(read.ok ? "" : read.error).toMatch(/permission denied/);
  });
});
