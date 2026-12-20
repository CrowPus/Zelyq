import type { INestApplication } from "@nestjs/common";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { testDatabase } from "./helpers.js";

const { urls } = testDatabase();
let app: INestApplication;

beforeAll(async () => {
  app = await createApp(urls.app, { logger: false });
  await app.init();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  const client = new pg.Client({ connectionString: urls.migrate });
  await client.connect();
  await client.query("TRUNCATE notes; DELETE FROM pgboss.job;");
  await client.end();
});

describe("GET /health", () => {
  it("answers once the app and its database do", async () => {
    const response = await request(app.getHttpServer()).get("/health").expect(200);
    expect(response.body).toEqual({ status: "ok", database: "ok" });
  });
});

describe("notes", () => {
  it("a note is saved, listed and found", async () => {
    const created = await request(app.getHttpServer())
      .post("/notes")
      .send({ body: "  Buy milk  " })
      .expect(201);
    expect(created.body.note.body).toBe("Buy milk");
    expect(created.body.note.processed_at).toBeNull();

    const list = await request(app.getHttpServer()).get("/notes").expect(200);
    expect(list.body.notes.map((note: { id: string }) => note.id)).toEqual([created.body.note.id]);

    const found = await request(app.getHttpServer())
      .get(`/notes/${created.body.note.id}`)
      .expect(200);
    expect(found.body.note.body).toBe("Buy milk");
  });

  it("saving a note queues its job in the same transaction", async () => {
    const created = await request(app.getHttpServer())
      .post("/notes")
      .send({ body: "x" })
      .expect(201);
    const client = new pg.Client({ connectionString: urls.migrate });
    await client.connect();
    const jobs = await client.query("SELECT data FROM pgboss.job WHERE name = 'note.created'");
    await client.end();
    expect(jobs.rows).toEqual([{ data: { noteId: created.body.note.id } }]);
  });

  it("says what is wrong with a request, and saves nothing", async () => {
    for (const body of [{}, { body: "" }, { body: "x".repeat(2001) }, { body: "x", extra: 1 }]) {
      const response = await request(app.getHttpServer()).post("/notes").send(body).expect(400);
      expect(response.body.issues.length).toBeGreaterThan(0);
    }
    const list = await request(app.getHttpServer()).get("/notes").expect(200);
    expect(list.body.notes).toEqual([]);
  });

  it("an unknown or malformed id is a 404 or a 400", async () => {
    await request(app.getHttpServer())
      .get("/notes/00000000-0000-4000-8000-000000000000")
      .expect(404);
    await request(app.getHttpServer()).get("/notes/not-an-id").expect(400);
  });
});
