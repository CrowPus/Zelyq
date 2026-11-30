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

/**
 * Talking to the build agent while it works: a message sent mid-turn goes to the running turn
 * (it does not stop it); one the turn cannot take any more gets a turn of its own straight
 * after, in the chat's own mode; files or a `/` pick mid-turn are refused plainly.
 */

const agentState = {
  accept: true,
  steers: [] as string[],
  prompts: [] as string[],
  created: [] as Array<{ engineerMode?: boolean }>,
  holdFirst: true,
  release: () => undefined as void,
};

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
        agentState.created.push({ engineerMode: input.engineerMode });
        return json(201, {
          sessionId: input.sessionId,
          projectId: input.projectId,
          provider: input.provider,
          model: input.model ?? "m",
          effort: input.effort ?? "high",
          engineerMode: input.engineerMode ?? false,
          busy: false,
          turns: 0,
          tokensIn: 0,
          tokensOut: 0,
        });
      }
      if (req.method === "POST" && req.url?.match(/\/steer$/)) {
        agentState.steers.push(JSON.parse(body).text);
        return json(200, { accepted: agentState.accept });
      }
      if (req.method === "POST" && req.url?.match(/\/prompt$/)) {
        agentState.prompts.push(JSON.parse(body).message);
        res.writeHead(200, { "content-type": "text/event-stream" });
        const id = `msg_${agentState.prompts.length}`;
        res.write(
          `data: ${JSON.stringify({ type: "turn.start", sessionId: "x", messageId: id, at: new Date().toISOString() })}\n\n`,
        );
        const end = () => {
          res.write(
            `data: ${JSON.stringify({
              type: "turn.end",
              sessionId: "x",
              messageId: id,
              stopReason: "end_turn",
              message: {
                id,
                sessionId: "x",
                role: "assistant",
                content: "ok",
                thinking: null,
                toolCalls: [],
                attachments: [],
                tokensIn: 1,
                tokensOut: 1,
                createdAt: new Date().toISOString(),
              },
            })}\n\n`,
          );
          res.end();
        };
        if (agentState.holdFirst && agentState.prompts.length === 1) agentState.release = end;
        else end();
        return;
      }
      json(404, {});
    });
  });
}

const tmp = path.join(os.tmpdir(), `zelyq-gateway-steer-${Date.now()}`);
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
    databaseUrl: `file:${path.join(tmp, "steer.db")}`,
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
      previewPortRange: [4986, 4989],
      previewHost: "127.0.0.1",
    },
  };
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: "steer@example.com", name: "Steer", password: "correct-horse-battery" },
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

/** A project's chat: sends the first prompt, then `during` while that turn is held open. */
async function chat(during: (ws: WebSocket) => Promise<void>, turnsToWait: number) {
  const project = (
    await server.app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { cookie },
      payload: { name: `Steer ${Date.now()}` },
    })
  ).json().project;
  const address = server.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/projects/${project.id}`, {
    headers: { cookie },
  });
  const errors: string[] = [];
  let sessionId = "";
  await new Promise<void>((resolve, reject) => {
    let ends = 0;
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "connected") {
        sessionId = msg.sessionId;
        ws.send(JSON.stringify({ type: "prompt", message: "build a shop", engineerMode: true }));
      }
      if (msg.type === "turn.start" && ends === 0 && agentState.prompts.length === 1) {
        void during(ws);
      }
      if (msg.type === "error") errors.push(msg.message);
      if (msg.type === "turn.end") {
        ends += 1;
        if (ends >= turnsToWait) {
          ws.close();
          resolve();
        }
      }
    });
  });
  const stored = (await server.store.messages.listForSession(sessionId)).map((row) => row.content);
  return { errors, stored };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
};

test("a message sent while the agent works goes to the running turn, which does not stop", async () => {
  Object.assign(agentState, {
    accept: true,
    steers: [],
    prompts: [],
    created: [],
    holdFirst: true,
  });
  const { errors, stored } = await chat(async (ws) => {
    ws.send(JSON.stringify({ type: "prompt", message: "make the button blue too" }));
    await until(() => agentState.steers.length > 0);
    agentState.release();
  }, 1);
  assert.deepEqual(agentState.steers, ["make the button blue too"]);
  assert.equal(agentState.prompts.length, 1, "no second turn: the running one took it in");
  assert.deepEqual(errors, []);
  assert.ok(stored.includes("make the button blue too"), "kept in the conversation");
});

test("a message the turn could no longer take gets a turn of its own, in the chat's own mode", async () => {
  Object.assign(agentState, {
    accept: false,
    steers: [],
    prompts: [],
    created: [],
    holdFirst: true,
  });
  const { stored } = await chat(async (ws) => {
    ws.send(JSON.stringify({ type: "prompt", message: "and make it red" }));
    await until(() => agentState.steers.length > 0);
    agentState.release();
  }, 2);
  assert.deepEqual(agentState.prompts, ["build a shop", "and make it red"]);
  assert.ok(
    agentState.created.every((session) => session.engineerMode === true),
    "the follow-up turn keeps Engineer Mode",
  );
  assert.equal(stored.filter((text) => text === "and make it red").length, 1, "stored once");
});

test("files or a / pick mid-turn are refused plainly; the turn goes on", async () => {
  Object.assign(agentState, {
    accept: true,
    steers: [],
    prompts: [],
    created: [],
    holdFirst: true,
  });
  const { errors } = await chat(async (ws) => {
    ws.send(JSON.stringify({ type: "prompt", message: "use this", skills: ["frontend-design"] }));
    await new Promise((r) => setTimeout(r, 200));
    agentState.release();
  }, 1);
  assert.equal(agentState.steers.length, 0);
  assert.ok(
    errors.some((text) => /waits until it is done/.test(text)),
    errors.join(" | "),
  );
});
