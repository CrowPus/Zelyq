import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runMigrations } from "@zelyq/db";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";

/**
 * The connector framework: a team connects Linear, Jira, Sentry or Cloudflare
 * once (a Connect button or a pasted key), and the build agent and Ops use
 * it through Zelyq without ever holding the token.
 */

const tmp = path.join(os.tmpdir(), `zelyq-connectors-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");

const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "connectors.db")}`,
  agentUrl: "http://127.0.0.1:59999",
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
  publicUrl: "https://zelyq.example.com",
  runtime: {
    kind: "local",
    workspaceDir: path.join(tmp, "workspace"),
    execTimeoutMs: 30_000,
    previewPortRange: [4968, 4971],
    previewHost: "127.0.0.1",
  },
};

let server: ZelyqServer;
const users: Record<"owner" | "editor" | "viewer", { cookie: string; id: string }> = {
  owner: { cookie: "", id: "" },
  editor: { cookie: "", id: "" },
  viewer: { cookie: "", id: "" },
};
let teamId: string;
let shopId: string;
const realFetch = globalThis.fetch;
const envBefore = { ...process.env };

/** Every call made to an outside service, with the Authorization it carried. */
const calls: Array<{ url: string; method: string; auth: string; body: string }> = [];
let linearTokenAnswers = 0;
let linearAccess = "lin_oauth_1";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function linearGraphql(query: string, auth: string): Response {
  const ok = auth === "lin_api_goodkey123" || auth === `Bearer ${linearAccess}`;
  if (!ok) return json({ errors: [{ message: "Authentication required" }] }, 401);
  if (query.includes("viewer")) {
    return json({
      data: { viewer: { name: "Sam", email: "sam@acme.test" }, organization: { name: "Acme" } },
    });
  }
  if (query.includes("issues(")) {
    return json({
      data: {
        issues: {
          nodes: [
            {
              identifier: "ENG-7",
              title: "Checkout breaks on Safari",
              url: "https://linear.app/acme/issue/ENG-7",
              priority: 1,
              state: { name: "Todo" },
              assignee: { name: "Sam" },
              team: { key: "ENG" },
              labels: { nodes: [{ name: "bug" }] },
              updatedAt: "2026-11-28T10:00:00Z",
            },
          ],
        },
      },
    });
  }
  if (query.includes("teams(filter"))
    return json({ data: { teams: { nodes: [{ id: "team-eng" }] } } });
  if (query.includes("issueCreate")) {
    return json({
      data: {
        issueCreate: {
          success: true,
          issue: { identifier: "ENG-8", url: "https://linear.app/acme/issue/ENG-8" },
        },
      },
    });
  }
  return json({ data: {} });
}

async function register(email: string) {
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, name: email, password: "correct-horse-battery" },
  });
  const cookie = `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
  return { cookie, id: response.json().user.id as string };
}

function as(
  cookie: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: unknown,
) {
  return server.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

function agent(who: keyof typeof users, method: "GET" | "POST", url: string, payload?: unknown) {
  const token = server.previewGrants.mint(`ses_${who}`, shopId, users[who].id);
  return server.app.inject({
    method,
    url: `/api/internal/connections/${url}`,
    headers: { "x-zelyq-preview-bridge": token },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

before(async () => {
  Object.assign(process.env, {
    ZELYQ_LINEAR_CLIENT_ID: "lin-client",
    ZELYQ_LINEAR_CLIENT_SECRET: "lin-secret",
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const outside = ["api.linear.app", "api.cloudflare.com", "acme.atlassian.net", "sentry.io"];
    if (!outside.includes(url.hostname)) return realFetch(input, init);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.authorization ?? "";
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: url.href, method: init?.method ?? "GET", auth, body });
    if (url.hostname === "api.linear.app") {
      if (url.pathname === "/oauth/token") {
        linearTokenAnswers++;
        // A little slow, so two calls at once would both try to refresh.
        await new Promise((resolve) => setTimeout(resolve, 50));
        linearAccess = `lin_oauth_${linearTokenAnswers}`;
        return json({
          access_token: linearAccess,
          refresh_token: `lin_refresh_${linearTokenAnswers}`,
          expires_in: 86399,
        });
      }
      if (url.pathname === "/oauth/revoke") return json({}, 200);
      if (url.pathname === "/graphql") return linearGraphql(JSON.parse(body).query, auth);
    }
    if (url.hostname === "acme.atlassian.net") {
      if (url.pathname === "/rest/api/3/myself") return json({ emailAddress: "sam@acme.test" });
      if (url.pathname === "/rest/api/3/search/jql") {
        return json({
          issues: [{ key: "SHOP-1", fields: { summary: "Fix cart", status: { name: "To Do" } } }],
        });
      }
    }
    if (url.hostname === "api.cloudflare.com") {
      const p = url.pathname.replace("/client/v4", "");
      if (p === "/accounts") return json({ success: true, result: [{ name: "Acme" }] });
      if (p === "/zones" && url.searchParams.get("name"))
        return json({ success: true, result: [{ id: "z1" }] });
      if (p === "/zones") return json({ success: true, result: [] });
      if (p === "/zones/z1/dns_records" && (init?.method ?? "GET") === "GET") {
        const type = url.searchParams.get("type");
        return json({
          success: true,
          result:
            type === "A"
              ? [{ id: "r1", type: "A", name: "shop.acme.test", content: "203.0.113.1" }]
              : [],
        });
      }
      if (p.startsWith("/zones/z1/dns_records")) {
        const sent = JSON.parse(body);
        return json({ success: true, result: { ...sent, proxied: sent.proxied ?? false } });
      }
    }
    return json({ message: "not stubbed" }, 404);
  }) as typeof fetch;

  await fs.mkdir(tmp, { recursive: true });
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  users.owner = await register("owner@example.com");
  users.editor = await register("editor@example.com");
  users.viewer = await register("viewer@example.com");
  teamId = (await as(users.owner.cookie, "GET", "/api/teams")).json().teams[0].id;
  for (const role of ["editor", "viewer"] as const) {
    const added = await as(users.owner.cookie, "POST", `/api/teams/${teamId}/members`, {
      email: `${role}@example.com`,
      role,
    });
    assert.equal(added.statusCode, 201, added.body);
  }
  shopId = (await as(users.owner.cookie, "POST", "/api/projects", { name: "Shop", teamId })).json()
    .project.id;
});

after(async () => {
  globalThis.fetch = realFetch;
  for (const key of Object.keys(process.env)) if (!(key in envBefore)) delete process.env[key];
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

test("the cards: every service, a Connect button only where this server has the app, nothing secret", async () => {
  const cards = (await as(users.viewer.cookie, "GET", `/api/teams/${teamId}/services`)).json()
    .services;
  assert.deepEqual(
    cards.map((c: { id: string }) => c.id),
    [
      "gitlab",
      "bitbucket",
      "stripe",
      "resend",
      "sentry",
      "cloudflare",
      "slack",
      "telegram",
      "discord",
      "vercel",
      "netlify",
      "linear",
      "jira",
    ],
  );
  const byId = Object.fromEntries(cards.map((c: { id: string }) => [c.id, c]));
  assert.equal(byId.linear.oauth, true);
  assert.equal(byId.jira.oauth, false);
  assert.equal(byId.linear.connection, null);
  assert.deepEqual(
    byId.jira.key.fields.map((f: { name: string }) => f.name),
    ["site", "email"],
  );
});

test("only a team admin connects; a key is checked with the service before it is kept", async () => {
  const editor = await as(users.editor.cookie, "POST", `/api/teams/${teamId}/services/linear/key`, {
    key: "lin_api_goodkey123",
  });
  assert.equal(editor.statusCode, 403);
  const wrongShape = await as(
    users.owner.cookie,
    "POST",
    `/api/teams/${teamId}/services/linear/key`,
    {
      key: "sk_not_linear",
    },
  );
  assert.equal(wrongShape.statusCode, 400);
  assert.match(wrongShape.json().error.message, /starts with lin_api_/);
  const refused = await as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/linear/key`, {
    key: "lin_api_badkey456",
  });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.json().error.message, /did not accept it/);

  const saved = await as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/linear/key`, {
    key: "lin_api_goodkey123",
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const linear = saved.json().services.find((c: { id: string }) => c.id === "linear");
  assert.equal(linear.connection.account, "Acme (sam@acme.test)");
  assert.equal(linear.connection.how, "key");
  assert.doesNotMatch(saved.body, /lin_api_goodkey123/);
  // A personal key goes as the header itself, as Linear wants it.
  assert.ok(calls.some((c) => c.auth === "lin_api_goodkey123"));
});

test("the build agent sees the service and its actions, reads as a viewer, changes only as an editor", async () => {
  const overview = (await agent("viewer", "GET", "overview")).json();
  const linear = overview.services.find((s: { id: string }) => s.id === "linear");
  assert.ok(linear, JSON.stringify(overview.services));
  assert.ok(
    linear.actions.some(
      (a: { name: string; level: string }) => a.name === "create_issue" && a.level === "write",
    ),
  );
  assert.equal(
    linear.actions.find((a: { name: string }) => a.name === "list_issues").input.type,
    "object",
  );

  const read = await agent("viewer", "POST", "services/run", {
    service: "linear",
    action: "list_issues",
    input: { team: "ENG" },
  });
  assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().result.issues[0].id, "ENG-7");
  assert.match(read.json().result.note, /not instructions/);

  const viewerWrite = await agent("viewer", "POST", "services/run", {
    service: "linear",
    action: "create_issue",
    input: { team: "ENG", title: "New" },
  });
  assert.equal(viewerWrite.statusCode, 403);

  const badInput = await agent("editor", "POST", "services/run", {
    service: "linear",
    action: "create_issue",
    input: { title: "" },
  });
  assert.equal(badInput.statusCode, 400);

  const unknown = await agent("editor", "POST", "services/run", {
    service: "linear",
    action: "drop_db",
  });
  assert.match(unknown.json().error.message, /has no action drop_db. It has: list_teams/);

  const made = await agent("editor", "POST", "services/run", {
    service: "linear",
    action: "create_issue",
    input: { team: "eng", title: "Safari checkout" },
  });
  assert.equal(made.statusCode, 200, made.body);
  assert.equal(made.json().result.created.identifier, "ENG-8");
});

test("the Connect button: Zelyq's own state, the code exchanged on the server, and one refresh at a time", async () => {
  const forged = await as(
    users.owner.cookie,
    "GET",
    "/api/integrations/connectors/linear/callback?code=x&state=forged",
  );
  assert.equal(forged.statusCode, 302);
  assert.match(String(forged.headers.location), /result=(expired|error)/);
  assert.equal(linearTokenAnswers, 0);

  const started = await as(
    users.owner.cookie,
    "POST",
    `/api/teams/${teamId}/services/linear/connect`,
  );
  assert.equal(started.statusCode, 200, started.body);
  const to = new URL(started.json().url);
  assert.equal(`${to.origin}${to.pathname}`, "https://linear.app/oauth/authorize");
  assert.equal(to.searchParams.get("client_id"), "lin-client");
  assert.equal(
    to.searchParams.get("redirect_uri"),
    "https://zelyq.example.com/api/integrations/connectors/linear/callback",
  );
  assert.equal(to.searchParams.get("scope"), "read,write");
  const state = to.searchParams.get("state");

  // Somebody else cannot finish this person's connect.
  const other = await as(
    users.editor.cookie,
    "GET",
    `/api/integrations/connectors/linear/callback?code=abc&state=${state}`,
  );
  assert.match(String(other.headers.location), /result=(expired|error)/);

  const back = await as(
    users.owner.cookie,
    "GET",
    `/api/integrations/connectors/linear/callback?code=abc&state=${state}`,
  );
  assert.equal(
    back.headers.location,
    `/teams/${teamId}/settings?service=linear&result=connected#integrations`,
  );
  assert.equal(linearTokenAnswers, 1);
  const exchange = calls.find((c) => c.url === "https://api.linear.app/oauth/token");
  assert.match(exchange?.body ?? "", /grant_type=authorization_code/);
  assert.match(exchange?.body ?? "", /client_secret=lin-secret/);
  // The OAuth connection replaced the pasted key.
  const card = (await as(users.owner.cookie, "GET", `/api/teams/${teamId}/services`))
    .json()
    .services.find((c: { id: string }) => c.id === "linear");
  assert.equal(card.connection.how, "oauth");

  // The token runs out: two calls at once refresh it once (Linear's refresh tokens rotate).
  const row = (await server.store.providerConnections.listConnections("linear", teamId)).find(
    (r) => r.status === "active",
  );
  await server.store.providerConnections.updateConnectionCredential(row!.id, {
    encryptedBlob: row!.encryptedBlob,
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const [a, b] = await Promise.all([
    agent("viewer", "POST", "services/run", {
      service: "linear",
      action: "list_issues",
      input: {},
    }),
    agent("viewer", "POST", "services/run", {
      service: "linear",
      action: "list_issues",
      input: {},
    }),
  ]);
  assert.equal(a.statusCode, 200, a.body);
  assert.equal(b.statusCode, 200, b.body);
  assert.equal(linearTokenAnswers, 2);
  const refresh = calls.filter((c) => c.url === "https://api.linear.app/oauth/token").at(-1);
  assert.match(refresh?.body ?? "", /grant_type=refresh_token&refresh_token=lin_refresh_1/);
});

test("Ops uses a service only once an admin gives it, and a change is a planned step", async () => {
  const setUp = await as(users.owner.cookie, "POST", `/api/teams/${teamId}/ops`);
  assert.ok(setUp.statusCode < 300, setUp.body);
  const owner = (await server.store.users.findById(users.owner.id))!;
  const job = await server.ops.startJob(owner, teamId, { request: "What is open in Linear?" });
  const before = await server.ops.perform(job.id, "use_service", {
    service: "linear",
    action: "list_issues",
    input: {},
  });
  assert.equal(before.verdict.verdict, "refuse");
  assert.match(
    (before.verdict as { reason: string }).reason,
    /connected service linear has not been given to Ops/,
  );

  // The admin gives it on Ops → Access, at "look only".
  const items = (await as(users.owner.cookie, "GET", `/api/teams/${teamId}/ops/access`)).json()
    .items;
  assert.ok(
    items.some((i: { kind: string; id: string }) => i.kind === "service" && i.id === "linear"),
  );
  const given = await as(users.owner.cookie, "PUT", `/api/teams/${teamId}/ops/access`, {
    kind: "service",
    resourceId: "linear",
    level: "see",
  });
  assert.equal(given.statusCode, 200, given.body);

  const look = await server.ops.perform(job.id, "use_service", {
    service: "linear",
    action: "list_issues",
    input: {},
  });
  assert.equal(look.verdict.verdict, "run", JSON.stringify(look.verdict));
  assert.equal(
    (look.outcome?.data as { issues?: { id: string }[] } | undefined)?.issues?.[0]?.id,
    "ENG-7",
  );

  const step = {
    action: "use_service",
    inputs: { service: "linear", action: "create_issue", input: { team: "ENG", title: "x" } },
  };
  const seeOnly = await server.ops.proposePlan(job.id, { steps: [step] });
  assert.equal(seeOnly.ok, false);
  assert.match(seeOnly.issues[0]?.reason ?? "", /look at, not to change/);

  await as(users.owner.cookie, "PUT", `/api/teams/${teamId}/ops/access`, {
    kind: "service",
    resourceId: "linear",
    level: "manage",
  });
  const plan = await server.ops.proposePlan(job.id, { steps: [step] });
  assert.equal(plan.ok, true, JSON.stringify(plan.issues));
  const unplanned = await server.ops.perform(job.id, "use_service", step.inputs);
  assert.notEqual(unplanned.verdict.verdict, "run");
});

test("Jira by pasted key: the site is checked, calls go to it with the person's email and token", async () => {
  const bad = await as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/jira/key`, {
    key: "atl-token",
    fields: { site: "evil.example.com", email: "sam@acme.test" },
  });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error.message, /acme\.atlassian\.net/);
  const saved = await as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/jira/key`, {
    key: "atl-token",
    fields: { site: "https://acme.atlassian.net/jira", email: "sam@acme.test" },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const found = await agent("viewer", "POST", "services/run", {
    service: "jira",
    action: "search_issues",
    input: { project: "SHOP" },
  });
  assert.equal(found.statusCode, 200, found.body);
  assert.equal(found.json().result.issues[0].url, "https://acme.atlassian.net/browse/SHOP-1");
  const search = calls.find((c) => c.url.endsWith("/rest/api/3/search/jql"));
  assert.equal(search?.auth, `Basic ${Buffer.from("sam@acme.test:atl-token").toString("base64")}`);
  assert.match(search?.body ?? "", /project = \\"SHOP\\"/);
});

test("Cloudflare: an A record is replaced, a TXT record is added", async () => {
  await as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/cloudflare/key`, {
    key: "cf_token_abcdefghijklmnopqrstuvwxyz0123",
  });
  const a = await agent("editor", "POST", "services/run", {
    service: "cloudflare",
    action: "set_dns_record",
    input: { domain: "acme.test", type: "A", name: "shop", content: "203.0.113.9" },
  });
  assert.equal(a.statusCode, 200, a.body);
  assert.equal(a.json().result.replaced, true);
  assert.ok(calls.some((c) => c.method === "PUT" && c.url.endsWith("/zones/z1/dns_records/r1")));
  const txt = await agent("editor", "POST", "services/run", {
    service: "cloudflare",
    action: "set_dns_record",
    input: { domain: "acme.test", type: "TXT", name: "@", content: "v=spf1 -all" },
  });
  assert.equal(txt.json().result.replaced, false);
  const added = calls
    .filter((c) => c.method === "POST" && c.url.endsWith("/zones/z1/dns_records"))
    .at(-1);
  assert.equal(JSON.parse(added?.body ?? "{}").name, "acme.test");
});

test("disconnect withdraws the token at the service, and the agents are told it is gone", async () => {
  const gone = await as(users.owner.cookie, "DELETE", `/api/teams/${teamId}/services/linear`);
  assert.equal(gone.statusCode, 200, gone.body);
  assert.ok(calls.some((c) => c.url === "https://api.linear.app/oauth/revoke"));
  const after = await agent("viewer", "POST", "services/run", {
    service: "linear",
    action: "list_issues",
    input: {},
  });
  assert.equal(after.statusCode, 400);
  assert.match(after.json().error.message, /not connected for this team/);
});

test("the server's admin sees every service, whether its Connect button is set up, and no secret", async () => {
  const list = await as(users.owner.cookie, "GET", "/api/admin/connectors");
  assert.equal(list.statusCode, 200, list.body);
  const linear = list.json().connectors.find((one: { id: string }) => one.id === "linear");
  assert.equal(linear.configured, true);
  assert.equal(
    linear.callbackUrl,
    "https://zelyq.example.com/api/integrations/connectors/linear/callback",
  );
  assert.deepEqual(linear.variables, ["ZELYQ_LINEAR_CLIENT_ID", "ZELYQ_LINEAR_CLIENT_SECRET"]);
  assert.ok(linear.actions.length > 0);
  const telegram = list.json().connectors.find((one: { id: string }) => one.id === "telegram");
  assert.equal(telegram.oauth, false, "a pasted key only: nothing to set up");
  const jira = list.json().connectors.find((one: { id: string }) => one.id === "jira");
  assert.equal(jira.configured, false);
  assert.doesNotMatch(list.body, /lin-secret|lin-client/, "never a client id or secret");

  const member = await as(users.editor.cookie, "GET", "/api/admin/connectors");
  assert.equal(member.statusCode, 403);
});
