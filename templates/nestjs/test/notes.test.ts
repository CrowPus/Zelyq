import type { INestApplication } from "@nestjs/common";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { migrate } from "../src/migrate.js";

/**
 * The notes feature against a real PostgreSQL: a database for tests only,
 * because these tests empty the notes table. Set TEST_DATABASE_URL to run
 * them; without it they are skipped.
 */
const url = process.env.TEST_DATABASE_URL || undefined;

function sameDatabase(a: string, b: string): boolean {
  const x = new URL(a);
  const y = new URL(b);
  return x.host === y.host && x.pathname === y.pathname;
}

describe.skipIf(!url)("notes, in PostgreSQL", () => {
  let app: INestApplication;

  async function query(sql: string) {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      return await client.query(sql);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const own = process.env.DATABASE_URL;
    if (url && own && sameDatabase(url, own)) {
      throw new Error("TEST_DATABASE_URL is the same database as DATABASE_URL: refusing to run.");
    }
    await migrate({ databaseUrl: url as string, log: () => undefined });
    app = await createApp({ databaseUrl: url as string, apiDocs: false }, { logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    await query("TRUNCATE notes");
  });

  it("is healthy with its database", async () => {
    const response = await request(app.getHttpServer()).get("/health").expect(200);
    expect(response.body).toEqual({ status: "ok", database: "connected" });
  });

  it("saves, lists and finds a note", async () => {
    const created = await request(app.getHttpServer())
      .post("/notes")
      .send({ body: "  Buy milk  " })
      .expect(201);
    expect(created.body.note.body).toBe("Buy milk");

    const list = await request(app.getHttpServer()).get("/notes").expect(200);
    expect(list.body.notes.map((note: { id: string }) => note.id)).toEqual([created.body.note.id]);

    const found = await request(app.getHttpServer())
      .get(`/notes/${created.body.note.id}`)
      .expect(200);
    expect(found.body.note.body).toBe("Buy milk");
  });

  it("says what is wrong with a request, and saves nothing", async () => {
    for (const body of [{}, { body: "" }, { body: "x".repeat(2001) }, { body: "x", extra: 1 }]) {
      const response = await request(app.getHttpServer()).post("/notes").send(body).expect(400);
      expect(response.body.issues.length).toBeGreaterThan(0);
    }
    expect((await query("SELECT count(*) FROM notes")).rows[0].count).toBe("0");
  });

  it("an unknown or malformed id is a 404 or a 400", async () => {
    await request(app.getHttpServer())
      .get("/notes/00000000-0000-4000-8000-000000000000")
      .expect(404);
    await request(app.getHttpServer()).get("/notes/not-an-id").expect(400);
  });

  it("running the migrations again changes nothing", async () => {
    await migrate({ databaseUrl: url as string, log: () => undefined });
    await request(app.getHttpServer()).get("/notes").expect(200);
  });
});
