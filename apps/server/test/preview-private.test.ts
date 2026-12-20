import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { previewHostLabel } from "@zelyq/core";
import { runMigrations } from "@zelyq/db";
import { WebSocket, WebSocketServer } from "ws";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";

/**
 * A private preview: only signed-in members of its team can open it, and
 * knowing its address is not enough. Enforced by the server on every request
 * and every live-reload socket, not by hiding the link.
 */

const tmp = path.join(os.tmpdir(), `zelyq-preview-private-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const DOMAIN = "previews.test";
const APP = "https://zelyq.test";

let server: ZelyqServer;
const cookies = { owner: "", editor: "", stranger: "" };
let teamId = "";
let api: { id: string; slug: string };
let site: { id: string; slug: string };
let devServer: http.Server;
let devPort: number;
/** What reached the dev server: how many requests, and the cookies on the last one. */
let hits = 0;
let lastCookie: string | undefined;

const hostOf = (project: { id: string; slug: string }) => `${previewHostLabel(project)}.${DOMAIN}`;

async function register(email: string): Promise<string> {
  const registered = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, name: email.split("@")[0], password: "correct-horse-battery" },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  return `zelyq_session=${registered.cookies.find((c) => c.name === "zelyq_session")?.value}`;
}

async function create(name: string): Promise<{ id: string; slug: string }> {
  const created = await server.app.inject({
    method: "POST",
    url: "/api/projects",
    headers: { cookie: cookies.owner },
    payload: { name, template: "vite-react", teamId },
  });
  assert.equal(created.statusCode, 201, created.body);
  const project = created.json().project;
  // A started preview, as the proxy finds it: the record the runtime writes.
  const records = path.join(tmp, "workspace", ".zelyq-previews");
  await fs.mkdir(records, { recursive: true });
  await fs.writeFile(
    path.join(records, `${project.id}.json`),
    JSON.stringify({ pid: 1, port: devPort, startedAt: new Date().toISOString(), ownerPid: 1 }),
  );
  return project;
}

function visit(host: string, url = "/", headers: Record<string, string> = {}) {
  return server.app.inject({
    method: "GET",
    url,
    headers: { host, accept: "text/html", "sec-fetch-mode": "navigate", ...headers },
  });
}

/** Signs in through Zelyq as a person, and returns the pass cookie their browser would keep. */
async function passFor(cookie: string, project: { id: string; slug: string }, to = "/") {
  const sent = await server.app.inject({
    method: "GET",
    url: `/api/projects/${project.id}/preview/access?to=${encodeURIComponent(to)}`,
    headers: { cookie },
  });
  assert.equal(sent.statusCode, 302, sent.body);
  const back = new URL(sent.headers.location as string);
  assert.equal(back.origin, `https://${hostOf(project)}`);
  const traded = await visit(hostOf(project), `${back.pathname}${back.search}`);
  assert.equal(traded.statusCode, 302, traded.body);
  assert.equal(traded.headers.location, to);
  const setCookie = String(traded.headers["set-cookie"]);
  return {
    cookie: setCookie.split(";")[0] as string,
    setCookie,
    ticketPath: `${back.pathname}${back.search}`,
  };
}

function socket(host: string, cookie?: string): Promise<"open" | number> {
  const address = server.app.server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${address.port}/`, ["vite-hmr"], {
      headers: { host, ...(cookie ? { cookie } : {}) },
    });
    client.once("open", () => {
      client.close();
      resolve("open");
    });
    client.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
    client.once("error", () => resolve(0));
    setTimeout(() => reject(new Error("no answer")), 10_000).unref();
  });
}

before(async () => {
  await fs.mkdir(tmp, { recursive: true });
  devServer = http.createServer((request, response) => {
    hits += 1;
    lastCookie = request.headers.cookie;
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<h1>the private data</h1>");
  });
  new WebSocketServer({
    server: devServer,
    handleProtocols: (protocols) => (protocols.has("vite-hmr") ? "vite-hmr" : false),
  });
  await new Promise<void>((resolve) => devServer.listen(0, "127.0.0.1", resolve));
  devPort = (devServer.address() as AddressInfo).port;

  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
    isProduction: true,
    corsOrigin: ["*"],
    databaseUrl: `file:${path.join(tmp, "preview.db")}`,
    agentUrl: "http://127.0.0.1:59992",
    provider: "anthropic",
    model: "claude-opus-5",
    effort: "high",
    allowRegistration: true,
    sessionTtlDays: 30,
    templatesDir: path.join(repoRoot, "templates"),
    webDir: null,
    publicUrl: APP,
    secretKey: randomBytes(32).toString("base64"),
    secretKeyFile: path.join(tmp, "secret.key"),
    attachmentsDir: path.join(tmp, "attachments"),
    uploadedSkillsDir: path.join(tmp, "skills"),
    runtime: {
      kind: "local",
      workspaceDir: path.join(tmp, "workspace"),
      execTimeoutMs: 30_000,
      previewPortRange: [4931, 4934],
      previewHost: "127.0.0.1",
      previewUrlTemplate: `https://{name}.${DOMAIN}`,
    },
  };
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  await server.app.listen({ host: "127.0.0.1", port: 0 });

  cookies.owner = await register("owner@example.com");
  teamId = (
    await server.app.inject({
      method: "GET",
      url: "/api/teams",
      headers: { cookie: cookies.owner },
    })
  ).json().teams[0].id;
  cookies.editor = await register("editor@example.com");
  const added = await server.app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/members`,
    headers: { cookie: cookies.owner },
    payload: { email: "editor@example.com", role: "editor" },
  });
  assert.ok(added.statusCode < 300, added.body);
  cookies.stranger = await register("stranger@example.com");

  api = await create("Api");
  site = await create("Site");
  const made = await server.app.inject({
    method: "PATCH",
    url: `/api/projects/${api.id}`,
    headers: { cookie: cookies.editor },
    payload: { previewAccess: "team" },
  });
  assert.equal(made.statusCode, 200, made.body);
  assert.equal(made.json().project.previewAccess, "team");
});

after(async () => {
  await server.close();
  await new Promise<void>((resolve) => devServer.close(() => resolve()));
  await fs.rm(tmp, { recursive: true, force: true });
});

test("an app's preview is public unless it is made private, as before", async () => {
  const shown = await server.app.inject({
    method: "GET",
    url: `/api/projects/${site.id}`,
    headers: { cookie: cookies.owner },
  });
  assert.equal(shown.json().project.previewAccess, "public");
  const open = await visit(hostOf(site));
  assert.equal(open.statusCode, 200);
  assert.match(open.body, /the private data/);
  assert.equal(await socket(hostOf(site)), "open");
});

test("knowing a private preview's address is not enough", async () => {
  const before = hits;
  // A person opening it is sent to Zelyq to sign in, and back.
  const page = await visit(hostOf(api), "/orders?page=2");
  assert.equal(page.statusCode, 302);
  assert.equal(
    page.headers.location,
    `${APP}/api/projects/${api.id}/preview/access?to=${encodeURIComponent("/orders?page=2")}`,
  );
  assert.equal(page.headers["cache-control"], "no-store");
  // A script, a file, an API call: refused outright.
  const call = await server.app.inject({
    method: "GET",
    url: "/api/orders",
    headers: { host: hostOf(api), accept: "application/json" },
  });
  assert.equal(call.statusCode, 401);
  const post = await server.app.inject({
    method: "POST",
    url: "/api/orders",
    headers: { host: hostOf(api), "content-type": "application/json" },
    payload: { x: 1 },
  });
  assert.equal(post.statusCode, 401);
  // Under any name with its tail, too.
  const renamed = await visit(`anything-${api.id.slice(-6)}.${DOMAIN}`);
  assert.equal(renamed.statusCode, 302);
  // Its live-reload socket as well.
  assert.equal(await socket(hostOf(api)), 401);
  assert.equal(hits, before, "nothing reached the app");

  // Zelyq's session cookie on the preview's address is no pass either.
  const session = await visit(hostOf(api), "/", { cookie: cookies.owner });
  assert.equal(session.statusCode, 302);
});

test("a member signs in at Zelyq, comes back with a pass, and the app never sees it", async () => {
  const { cookie, setCookie } = await passFor(cookies.editor, api, "/orders?page=2");
  assert.match(
    setCookie,
    /^__Host-zelyq_preview=.+; HttpOnly; Secure; SameSite=None; Partitioned$/,
  );
  const page = await visit(hostOf(api), "/orders?page=2", { cookie: `theme=dark; ${cookie}` });
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /the private data/);
  assert.equal(lastCookie, "theme=dark", "the pass is not passed on");
  assert.equal(await socket(hostOf(api), cookie), "open");

  // The pass is for this app only.
  await server.app.inject({
    method: "PATCH",
    url: `/api/projects/${site.id}`,
    headers: { cookie: cookies.owner },
    payload: { previewAccess: "team" },
  });
  await new Promise((resolve) => setTimeout(resolve, 5_100));
  assert.equal((await visit(hostOf(site), "/", { cookie })).statusCode, 302);
  await server.app.inject({
    method: "PATCH",
    url: `/api/projects/${site.id}`,
    headers: { cookie: cookies.owner },
    payload: { previewAccess: "public" },
  });
});

test("a ticket works once, and only on its own app's address", async () => {
  const { ticketPath } = await passFor(cookies.owner, api);
  assert.equal((await visit(hostOf(api), ticketPath)).statusCode, 403, "used already");

  const sent = await server.app.inject({
    method: "GET",
    url: `/api/projects/${site.id}/preview/access`,
    headers: { cookie: cookies.owner },
  });
  const back = new URL(sent.headers.location as string);
  const elsewhere = await visit(hostOf(api), `${back.pathname}${back.search}`);
  assert.equal(elsewhere.statusCode, 403, "a ticket for another app");
  assert.equal(elsewhere.headers["set-cookie"], undefined);
});

test("the app page is told whether this server can keep a preview private", async () => {
  // This server serves previews by name, from loopback, with its own address set: it can.
  const member = await server.app.inject({
    method: "GET",
    url: `/api/projects/${api.id}/preview/private`,
    headers: { cookie: cookies.editor },
  });
  assert.equal(member.statusCode, 200, member.body);
  assert.deepEqual(member.json(), { problem: null });
  // Only the app's team asks.
  const stranger = await server.app.inject({
    method: "GET",
    url: `/api/projects/${api.id}/preview/private`,
    headers: { cookie: cookies.stranger },
  });
  assert.equal(stranger.statusCode, 404);
  const nobody = await server.app.inject({
    method: "GET",
    url: `/api/projects/${api.id}/preview/private`,
  });
  assert.equal(nobody.statusCode, 401);
});

test("someone outside the team gets nothing, signed in or not", async () => {
  const stranger = await server.app.inject({
    method: "GET",
    url: `/api/projects/${api.id}/preview/access`,
    headers: { cookie: cookies.stranger },
  });
  assert.equal(stranger.statusCode, 404);
  assert.equal(stranger.headers.location, undefined);

  const nobody = await server.app.inject({
    method: "GET",
    url: `/api/projects/${api.id}/preview/access`,
  });
  assert.equal(nobody.statusCode, 401);
  assert.match(nobody.body, /Sign in to Zelyq/);
  assert.equal(nobody.headers.location, undefined);

  // A made-up ticket.
  const forged = await visit(hostOf(api), "/__zelyq/preview-access?ticket=eyJ1IjoieCJ9.abc&to=/");
  assert.equal(forged.statusCode, 403);
});

test("only a team admin opens a private preview to everyone", async () => {
  const editor = await server.app.inject({
    method: "PATCH",
    url: `/api/projects/${api.id}`,
    headers: { cookie: cookies.editor },
    payload: { previewAccess: "public" },
  });
  assert.equal(editor.statusCode, 403, editor.body);
  const owner = await server.app.inject({
    method: "PATCH",
    url: `/api/projects/${api.id}`,
    headers: { cookie: cookies.owner },
    payload: { previewAccess: "public" },
  });
  assert.equal(owner.statusCode, 200, owner.body);
  // Within the few seconds an address is remembered for, it is public again.
  await new Promise((resolve) => setTimeout(resolve, 5_100));
  assert.equal((await visit(hostOf(api))).statusCode, 200);
});
