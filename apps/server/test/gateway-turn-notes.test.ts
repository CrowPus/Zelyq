import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runMigrations } from "@zelyq/db";
import { WebSocket } from "ws";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { errorNote, noWordsNote, stoppedNote, workDone } from "../src/ws/turn-notes.js";

/**
 * A reply never ends blank. Production, 2026-12: five replies in a row came back empty from a
 * provider that refused each request, a chat with no AI key got no answer at all, and a stopped
 * or silent turn left an empty bubble — after a reload the person saw nothing and could not tell
 * why. The reason now lives in the reply itself.
 */

/** What the fake agent streams after `turn.start`; `end` adds the turn's `turn.end`. */
const script = { events: [] as unknown[], end: true, prompts: 0 };

function fakeAgent() {
  return http.createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (req.method === "GET" && req.url?.match(/\/state$/)) return json(404, {});
      if (req.method === "GET" && req.url === "/providers")
        return json(200, {
          default: "google",
          providers: [
            {
              id: "google",
              label: "Gemini",
              defaultModel: "gemini-3.7-flash",
              apiKeyEnv: ["GEMINI_API_KEY"],
              docsUrl: "https://aistudio.google.com/apikey",
              configured: true,
            },
          ],
        });
      if (req.method === "POST" && req.url === "/sessions") {
        const input = JSON.parse(body);
        return json(201, {
          sessionId: input.sessionId,
          projectId: input.projectId,
          provider: input.provider,
          model: input.model ?? "m",
          effort: input.effort ?? "high",
          engineerMode: false,
          busy: false,
          turns: 0,
          tokensIn: 0,
          tokensOut: 0,
        });
      }
      if (req.method === "POST" && req.url?.match(/\/prompt$/)) {
        script.prompts += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
        send({ type: "turn.start", sessionId: "x", messageId: "m1", at: new Date().toISOString() });
        for (const event of script.events) send(event);
        if (script.end) {
          send({
            type: "turn.end",
            sessionId: "x",
            messageId: "m1",
            stopReason: "end_turn",
            message: {
              id: "m1",
              sessionId: "x",
              role: "assistant",
              content: "",
              thinking: null,
              toolCalls: [],
              attachments: [],
              tokensIn: 1,
              tokensOut: 1,
              createdAt: new Date().toISOString(),
            },
          });
        }
        res.end();
        return;
      }
      json(404, {});
    });
  });
}

const tmp = path.join(os.tmpdir(), `zelyq-turn-notes-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
let agent: http.Server;
let server: ZelyqServer;
let cookie = "";

before(async () => {
  await fs.mkdir(tmp, { recursive: true });
  process.env.ZELYQ_PROVIDER = "google";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  agent = fakeAgent();
  await new Promise<void>((resolve) => agent.listen(0, "127.0.0.1", resolve));
  const address = agent.address();
  const agentPort = typeof address === "object" && address ? address.port : 0;
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
    isProduction: true,
    corsOrigin: ["*"],
    databaseUrl: `file:${path.join(tmp, "notes.db")}`,
    agentUrl: `http://127.0.0.1:${agentPort}`,
    provider: "google",
    model: "gemini-3.7-flash",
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
      previewPortRange: [4990, 4993],
      previewHost: "127.0.0.1",
    },
  };
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: "notes@example.com", name: "Notes", password: "correct-horse-battery" },
  });
  cookie = `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
  await server.store.settings.set("shareServerKeys", "true");
});

after(async () => {
  await server.close();
  await new Promise<void>((resolve) => agent.close(() => resolve()));
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  delete process.env.ZELYQ_PROVIDER;
  delete process.env.GEMINI_API_KEY;
});

/** Sends one prompt to a new app's chat; returns what was streamed live and what was saved. */
async function turn(events: unknown[], end: boolean, as = cookie) {
  Object.assign(script, { events, end });
  const project = (
    await server.app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { cookie: as },
      payload: { name: `Notes ${Date.now()}` },
    })
  ).json().project;
  const address = server.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/projects/${project.id}`, {
    headers: { cookie: as },
  });
  const live: string[] = [];
  const errors: Array<{ message: string; reason?: string }> = [];
  let sessionId = "";
  await new Promise<void>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "connected") {
        sessionId = msg.sessionId;
        ws.send(JSON.stringify({ type: "prompt", message: "build a messenger" }));
      }
      if (msg.type === "text.delta") live.push(msg.text);
      if (msg.type === "error") errors.push({ message: msg.message, reason: msg.reason });
      if (msg.type === "error" || msg.type === "turn.end" || msg.type === "aborted") resolve();
    });
  });
  // The turn's saving runs after its last event.
  for (let i = 0; i < 200; i++) {
    const session = await server.store.sessions.findById(sessionId);
    const rows = await server.store.messages.listForSession(sessionId);
    if (session?.status === "idle" && rows.some((row) => row.role === "assistant")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  ws.close();
  const rows = await server.store.messages.listForSession(sessionId);
  return {
    live: live.join(""),
    errors,
    saved: rows.filter((row) => row.role === "assistant").map((row) => row.content),
  };
}

test("an AI that refuses the request: the reason is in the reply, live and after a reload", async () => {
  const { live, saved } = await turn(
    [
      {
        type: "error",
        sessionId: "x",
        code: "bad_request",
        message: "Provider returned error: model not available",
        fatal: false,
      },
    ],
    false,
  );
  assert.equal(saved.length, 1);
  assert.match(saved[0] ?? "", /stopped with an error/);
  assert.match(saved[0] ?? "", /pick another AI in the model menu/);
  assert.match(saved[0] ?? "", /model not available/);
  assert.match(live, /stopped with an error/, "said live too, not only after a reload");
});

test("a retry in progress adds nothing to the reply", async () => {
  const { saved } = await turn(
    [
      {
        type: "error",
        sessionId: "x",
        code: "retrying",
        message: "High demand — retrying (1/3) in 2s…",
        fatal: false,
      },
      { type: "text.delta", sessionId: "x", messageId: "m1", text: "Built the shop." },
    ],
    true,
  );
  assert.deepEqual(saved, ["Built the shop."]);
});

test("a turn that worked but said nothing: the reply says what it did", async () => {
  const call = {
    id: "c1",
    name: "write_file",
    input: { path: "src/App.tsx" },
    result: "ok",
  };
  const { saved } = await turn(
    [
      { type: "tool.start", sessionId: "x", messageId: "m1", call },
      { type: "tool.end", sessionId: "x", messageId: "m1", call },
    ],
    true,
  );
  assert.equal(saved.length, 1);
  assert.match(saved[0] ?? "", /finished without writing a reply/);
  assert.match(saved[0] ?? "", /`src\/App\.tsx`/);
});

test("a stopped turn says it was stopped, and what was done before the stop", async () => {
  const call = { id: "c1", name: "edit_file", input: { path: "src/Chat.tsx" }, result: "ok" };
  const { saved, live } = await turn(
    [
      { type: "text.delta", sessionId: "x", messageId: "m1", text: "Adding the chat list." },
      { type: "tool.end", sessionId: "x", messageId: "m1", call },
      { type: "aborted", sessionId: "x", messageId: "m1" },
    ],
    false,
  );
  assert.match(
    saved[0] ?? "",
    /^Adding the chat list\.\n\n_Stopped by you\. Done before the stop: changed `src\/Chat\.tsx`\._$/,
  );
  assert.match(live, /Stopped by you/);
});

test("no AI key: the chat keeps the reason as the reply, not a message nobody answered", async () => {
  // Someone on their own team: the server's first account is its admin, whose teams use its keys.
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: "nokey@example.com", name: "No key", password: "correct-horse-battery" },
  });
  const theirs = `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
  await server.store.settings.set("shareServerKeys", "false");
  try {
    const before = script.prompts;
    const { saved, errors } = await turn([], true, theirs);
    assert.equal(script.prompts, before, "the AI is never asked");
    assert.equal(errors[0]?.reason, "no_key");
    assert.equal(saved.length, 1);
    assert.match(saved[0] ?? "", /no .*key/i);
  } finally {
    await server.store.settings.set("shareServerKeys", "true");
  }
});

test("the notes: plain words, no wall of provider JSON", () => {
  assert.equal(errorNote("retrying", "x"), null);
  assert.match(errorNote("rate_limited", "429", "google") ?? "", /^_Gemini is busy/);
  assert.match(
    errorNote("unauthorized", "401", "openrouter") ?? "",
    /OpenRouter did not accept the key/,
  );
  const long = errorNote("bad_request", `{"error":"${"x".repeat(1000)}"}`, "xai") ?? "";
  assert.ok(long.length < 500, "a provider's long body is cut");
  assert.match(
    errorNote("max_tokens", "The response was too long.") ?? "",
    /^_The response was too long\._$/,
  );
  assert.equal(stoppedNote([]), "_Stopped by you._");
  assert.match(noWordsNote([]), /without writing a reply or doing anything/);
  const many = Array.from({ length: 9 }, (_, i) => ({
    id: String(i),
    name: "write_file",
    input: { path: `f${i}.ts` },
  }));
  assert.match(workDone(many), /and 3 more$/);
  assert.equal(
    workDone([
      { id: "a", name: "run_command", input: { command: "npm test" } },
      { id: "b", name: "write_file", input: { path: "a.ts" }, isError: true },
    ]),
    "ran 1 command",
  );
});
