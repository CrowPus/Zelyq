import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

/** The app as it is before anyone connects a database. */
describe("with no database connected", () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createApp({ databaseUrl: null, apiDocs: true }, { logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it("is healthy, and says how to connect a database", async () => {
    const response = await request(app.getHttpServer()).get("/health").expect(200);
    expect(response.body.status).toBe("ok");
    expect(response.body.database).toBe("not connected");
    expect(response.body.hint).toMatch(/DATABASE_URL/);
  });

  it("answers a feature that needs the database with 503 and what to do", async () => {
    const response = await request(app.getHttpServer()).get("/notes").expect(503);
    expect(response.body.message).toMatch(/No database is connected.*DATABASE_URL/);
  });

  it("still says what is wrong with a request", async () => {
    const response = await request(app.getHttpServer()).post("/notes").send({}).expect(400);
    expect(response.body.issues.length).toBeGreaterThan(0);
  });

  it("serves its API docs at /docs", async () => {
    await request(app.getHttpServer()).get("/docs").expect(200);
  });
});

describe("with the API docs off", () => {
  it("has no /docs", async () => {
    const app = await createApp({ databaseUrl: null, apiDocs: false }, { logger: false });
    await app.init();
    try {
      await request(app.getHttpServer()).get("/docs").expect(404);
    } finally {
      await app.close();
    }
  });
});
