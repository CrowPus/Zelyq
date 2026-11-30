import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runMigrations } from "@zelyq/db";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";

/**
 * A team's address: chosen when the team is made or later, never one of Zelyq's own pages or
 * another team's (now or before a rename); an old address still opens the team, for its members
 * only; only an admin changes it.
 */

const tmp = path.join(os.tmpdir(), `zelyq-team-address-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "team-address.db")}`,
  agentUrl: "http://127.0.0.1:59987",
  provider: "anthropic",
  model: "claude-opus-5",
  effort: "high",
  allowRegistration: true,
  sessionTtlDays: 30,
  templatesDir: path.join(repoRoot, "templates"),
  webDir: null,
  secretKey: undefined,
  secretKeyFile: path.join(tmp, "secret.key"),
  attachmentsDir: path.join(tmp, "attachments"),
  uploadedSkillsDir: path.join(tmp, "skills"),
  pipelinesDir: path.join(tmp, "pipelines"),
  runtime: {
    kind: "local",
    workspaceDir: path.join(tmp, "workspace"),
    execTimeoutMs: 30_000,
    previewPortRange: [4996, 4999],
    previewHost: "127.0.0.1",
  },
};

let server: ZelyqServer;
const as = (cookie: string, method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
  server.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function register(email: string) {
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, name: email.split("@")[0], password: "correct-horse-battery" },
  });
  return `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
}

before(async () => {
  await fs.mkdir(tmp, { recursive: true });
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
});

after(async () => {
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

test("two teams with one name get two addresses; Zelyq's own pages are never one", async () => {
  const a = await register("a@example.com");
  const first = await as(a, "POST", "/api/teams", { name: "Rovax Technologies" });
  const second = await as(a, "POST", "/api/teams", { name: "Rovax Technologies" });
  assert.equal(first.json().team.slug, "rovax-technologies");
  assert.equal(second.json().team.slug, "rovax-technologies-2");
  const admin = await as(a, "POST", "/api/teams", { name: "Admin" });
  assert.equal(admin.json().team.slug, "admin-2", "not /admin, which is Zelyq's own page");
});

test("an address can be chosen, and is checked before it is taken", async () => {
  const b = await register("b@example.com");
  const check = (
    await as(b, "GET", "/api/teams/address?slug=rovax-technologies&name=Rovax%20Technologies")
  ).json();
  assert.equal(check.available, false);
  assert.match(check.problem, /Another team/);
  assert.equal(check.suggestion, "rovax-technologies-3");
  assert.equal((await as(b, "GET", "/api/teams/address?slug=docs")).json().available, false);
  assert.match(
    (await as(b, "GET", "/api/teams/address?slug=Bad Name")).json().problem,
    /lower-case/,
  );

  const chosen = await as(b, "POST", "/api/teams", { name: "Rovax", slug: "rovax" });
  assert.equal(chosen.statusCode, 201, chosen.body);
  assert.equal(chosen.json().team.slug, "rovax");
  const taken = await as(b, "POST", "/api/teams", { name: "Other", slug: "rovax" });
  assert.equal(taken.statusCode, 400);
  for (const slug of ["api", "ops", "vault", "pipelines", "runner-agent"]) {
    const reserved = await as(b, "POST", "/api/teams", { name: "Other", slug });
    assert.equal(reserved.statusCode, 400, `${slug} is Zelyq's own`);
  }
});

test("renaming: the old address still opens the team for its members, and nobody else can take it", async () => {
  const owner = await register("owner@example.com");
  const team = (await as(owner, "POST", "/api/teams", { name: "Acme", slug: "acme" })).json().team;
  const viewer = await register("viewer@example.com");
  await as(owner, "POST", `/api/teams/${team.id}/members`, {
    email: "viewer@example.com",
    role: "viewer",
  });

  const refused = await as(viewer, "PATCH", `/api/teams/${team.id}`, { slug: "acme-labs" });
  assert.equal(refused.statusCode, 403, "only an admin changes it");

  const renamed = await as(owner, "PATCH", `/api/teams/${team.id}`, {
    name: "Acme Labs",
    slug: "acme-labs",
  });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().team.slug, "acme-labs");
  assert.equal(renamed.json().team.name, "Acme Labs");

  const moved = await as(viewer, "GET", "/api/teams/moved/acme");
  assert.equal(moved.statusCode, 200);
  assert.equal(moved.json().slug, "acme-labs");
  assert.equal(moved.json().id, team.id);
  // Its address now also answers (a member whose list is not fresh yet).
  assert.equal((await as(viewer, "GET", "/api/teams/moved/acme-labs")).json().id, team.id);
  const stranger = await register("stranger@example.com");
  assert.equal((await as(stranger, "GET", "/api/teams/moved/acme")).statusCode, 404);

  const grab = await as(stranger, "POST", "/api/teams", { name: "Acme", slug: "acme" });
  assert.equal(grab.statusCode, 400, "an old address is not given to another team");

  // Taking its own old address back is fine.
  const back = await as(owner, "PATCH", `/api/teams/${team.id}`, { slug: "acme" });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal((await as(viewer, "GET", "/api/teams/moved/acme-labs")).json().slug, "acme");
});
