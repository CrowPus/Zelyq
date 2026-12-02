import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { NO_AI_KEY_REASON, noAiKeyError } from "@zelyq/core";
import { runMigrations } from "@zelyq/db";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";

/**
 * Whether a team can use Ops, talking with Ops and voice input, asked before anyone tries: a team
 * uses its own key, and the server's only where it may (a team a server admin is in, or when the
 * server shares its keys). Never a key in the answer.
 */

const tmp = path.join(os.tmpdir(), `zelyq-ai-readiness-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "ai-readiness.db")}`,
  agentUrl: "http://127.0.0.1:59997",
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
  runtime: {
    kind: "local",
    workspaceDir: path.join(tmp, "workspace"),
    execTimeoutMs: 30_000,
    previewPortRange: [4960, 4963],
    previewHost: "127.0.0.1",
  },
};

let server: ZelyqServer;
const register = async (email: string) => {
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, name: email.split("@")[0], password: "correct-horse-battery" },
  });
  assert.equal(response.statusCode, 201, response.body);
  return `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
};
const call = (cookie: string, method: "GET" | "PUT", url: string, payload?: unknown) =>
  server.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

before(async () => {
  await fs.mkdir(tmp, { recursive: true });
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
});
after(async () => {
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

test("a team without its own key is told before it tries; the server's keys reach only where they may", async () => {
  const admin = await register("admin@example.com"); // the first account: the server's admin
  const member = await register("member@example.com");
  const adminTeam = (await call(admin, "GET", "/api/teams")).json().teams[0].id;
  const memberTeam = (await call(member, "GET", "/api/teams")).json().teams[0].id;
  // The server has keys for Claude, Gemini and OpenAI; it does not share them.
  const saved = await call(admin, "PUT", "/api/settings", {
    anthropicApiKey: "sk-ant-server-key-1234",
    geminiApiKey: "AIza-server-key-1234",
    openaiApiKey: "sk-server-openai-1234",
    speechProvider: "openai",
  });
  assert.equal(saved.statusCode, 200, saved.body);

  const memberSays = (await call(member, "GET", `/api/teams/${memberTeam}/ai-readiness`)).json();
  assert.deepEqual(
    [memberSays.ops.ready, memberSays.talk.ready, memberSays.voice.ready],
    [false, false, false],
    "a team without its own key may not use the server's",
  );
  assert.ok(!JSON.stringify(memberSays).includes("server-key"), "no key in the answer");

  // A team a server admin is in may use the server's keys.
  const adminSays = (await call(admin, "GET", `/api/teams/${adminTeam}/ai-readiness`)).json();
  assert.deepEqual([adminSays.ops.ready, adminSays.talk.ready], [true, true]);

  // The team adds its own Gemini key: talking with Ops works for it; Ops (Claude) still does not.
  const own = await call(member, "PUT", `/api/teams/${memberTeam}/ai-keys/google`, {
    key: "AIzaTeamOwnGeminiKey1234",
  });
  assert.equal(own.statusCode, 200, own.body);
  const after = (await call(member, "GET", `/api/teams/${memberTeam}/ai-readiness`)).json();
  assert.equal(after.talk.ready, true);
  assert.equal(after.ops.ready, false);
  assert.equal(after.ops.provider, "anthropic");

  // Someone outside the team cannot ask.
  assert.equal((await call(member, "GET", `/api/teams/${adminTeam}/ai-readiness`)).statusCode, 404);

  // Studio says whether the key is there, apart from whether a model is chosen.
  const studio = (
    await call(member, "GET", `/api/images/capabilities?teamId=${memberTeam}`)
  ).json();
  const gemini = studio.providers.find((p: { id: string }) => p.id === "google");
  const openai = studio.providers.find((p: { id: string }) => p.id === "openai");
  assert.equal(gemini?.hasKey, true, "the team's own Gemini key");
  assert.equal(openai?.hasKey, false, "the server's OpenAI key is not this team's to use");
});

test("every no-key error says where to add the team's key, and offers an agent only where it can do the work", () => {
  for (const section of ["build", "images", "video", "ops"] as const) {
    const error = noAiKeyError(section, "Gemini");
    assert.equal(error.details?.reason, NO_AI_KEY_REASON);
    assert.match(error.message, /^Your team has no Gemini key/);
    assert.match(error.message, /Team settings → AI keys/);
    assert.match(error.message, /connect your own agent/);
  }
  for (const section of ["voice", "talk"] as const) {
    const error = noAiKeyError(section, "OpenAI");
    assert.match(error.message, /Team settings → AI keys/);
    assert.doesNotMatch(error.message, /agent/, "no outside agent can do this one");
  }
});
