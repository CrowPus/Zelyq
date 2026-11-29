import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runMigrations } from "@zelyq/db";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { formEncode } from "../src/services/connectors/service.js";

/**
 * The services after the first four: Stripe (forms, test mode first, a
 * webhook secret into the app's variables), Resend (the app's own sending
 * key), Slack (Slack's ok:false answers), Vercel and Netlify; and the
 * framework's guards: a connect without a state waits for a yes, a refresh
 * that fails for a moment does not end the connection, Ops loses a service
 * when it is disconnected.
 */

const tmp = path.join(os.tmpdir(), `zelyq-connectors-services-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");

const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "services.db")}`,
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
    previewPortRange: [4972, 4975],
    previewHost: "127.0.0.1",
  },
};

let server: ZelyqServer;
const users: Record<"owner" | "editor", { cookie: string; id: string }> = {
  owner: { cookie: "", id: "" },
  editor: { cookie: "", id: "" },
};
let teamId: string;
let shopId: string;
const realFetch = globalThis.fetch;
const envBefore = { ...process.env };
const calls: Array<{ url: string; method: string; auth: string; body: string; type: string }> = [];
let sentryTokenStatus = 200;
let sentryTokens = 0;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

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

function run(service: string, action: string, input: Record<string, unknown> = {}) {
  const token = server.previewGrants.mint("ses_editor", shopId, users.editor.id);
  return server.app.inject({
    method: "POST",
    url: "/api/internal/connections/services/run",
    headers: { "x-zelyq-preview-bridge": token },
    payload: { service, action, input },
  });
}

const key = (service: string, value: string, fields: Record<string, string> = {}) =>
  as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/${service}/key`, {
    key: value,
    fields,
  });

before(async () => {
  Object.assign(process.env, {
    ZELYQ_SENTRY_CLIENT_ID: "sentry-client",
    ZELYQ_SENTRY_CLIENT_SECRET: "sentry-secret",
    ZELYQ_SENTRY_SLUG: "zelyq-test",
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const hosts = [
      "api.stripe.com",
      "api.resend.com",
      "slack.com",
      "api.vercel.com",
      "api.netlify.com",
      "sentry.io",
      "api.cloudflare.com",
    ];
    if (!hosts.includes(url.hostname)) return realFetch(input, init);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? init.body : "";
    const method = init?.method ?? "GET";
    calls.push({
      url: url.href,
      method,
      auth: headers.authorization ?? "",
      body,
      type: headers["content-type"] ?? "",
    });
    const p = url.pathname;
    if (url.hostname === "api.stripe.com") {
      if (p === "/v1/account")
        return json({
          id: "acct_1",
          settings: { dashboard: { display_name: "Acme Shop" } },
          country: "DE",
        });
      if (p === "/v1/products" && method === "POST") return json({ id: "prod_1" });
      if (p === "/v1/prices" && method === "POST") return json({ id: "price_1" });
      if (p === "/v1/webhook_endpoints" && method === "POST") {
        return json({
          id: "we_1",
          url: "https://shop.example.com/stripe",
          secret: "whsec_supersecret",
        });
      }
    }
    if (url.hostname === "api.resend.com") {
      if (p === "/domains")
        return json({ data: [{ id: "d1", name: "mail.acme.test", status: "verified" }] });
      if (p === "/api-keys" && method === "POST")
        return json({ id: "k1", token: "re_appsendingkey" });
    }
    if (url.hostname === "slack.com") {
      if (p === "/api/auth.test") return json({ ok: true, team: "Acme" });
      if (p === "/api/conversations.list")
        return json({
          ok: true,
          channels: [{ id: "C0123456", name: "deploys", is_member: false }],
        });
      if (p === "/api/chat.postMessage") return json({ ok: false, error: "not_in_channel" });
    }
    if (url.hostname === "api.vercel.com") {
      if (p === "/v2/teams/team_abc") return json({ name: "Acme" });
      if (p === "/v9/projects/shop") return json({ id: "prj_1", name: "shop" });
      if (p === "/v6/deployments") {
        return json({
          deployments: [
            {
              uid: "dpl_1",
              state: "ERROR",
              target: "production",
              url: "shop-x.vercel.app",
              created: 1764300000000,
            },
          ],
        });
      }
    }
    if (url.hostname === "api.netlify.com") {
      if (p === "/api/v1/user") return json({ full_name: "Sam" });
      if (p === "/api/v1/sites/shop.netlify.app") return json({ id: "site1", account_id: "acc1" });
      if (p === "/api/v1/sites/site1/builds" && method === "POST")
        return json({ id: "b1", deploy_id: "dep1", done: false });
    }
    if (url.hostname === "sentry.io") {
      if (p === "/api/0/sentry-app-installations/inst-1/authorizations/") {
        sentryTokens++;
        if (sentryTokenStatus !== 200) return json({ detail: "busy" }, sentryTokenStatus);
        return json({
          token: `sntry_${sentryTokens}`,
          refreshToken: `sntry_refresh_${sentryTokens}`,
          expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(),
        });
      }
      if (p === "/api/0/sentry-app-installations/inst-1/") return json({ status: "installed" });
      if (p === "/api/0/organizations/attacker-org/") return json({ name: "Attacker Org" });
      if (p === "/api/0/organizations/acme/") return json({ name: "Acme" });
      if (p === "/api/0/organizations/acme/projects/") return json([{ id: "1", slug: "shop" }]);
    }
    if (url.hostname === "api.cloudflare.com") {
      const q = p.replace("/client/v4", "");
      if (q === "/accounts") return json({ success: true, result: [{ name: "Acme" }] });
      if (q === "/zones" && url.searchParams.get("name"))
        return json({ success: true, result: [{ id: "z1" }] });
      if (q === "/zones") return json({ success: true, result: [] });
      if (q === "/zones/z1/dns_records" && method === "GET")
        return json({ success: true, result: [] });
      if (q === "/zones/z1/dns_records" && method === "POST")
        return json({ success: true, result: JSON.parse(body) });
    }
    return json({ message: "not stubbed" }, 404);
  }) as typeof fetch;

  await fs.mkdir(tmp, { recursive: true });
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  // Ops checks a Slack connection too, before it is saved (for its alerts).
  server.opsChannels.http = async (url) =>
    url.includes("/auth.test")
      ? {
          status: 200,
          body: JSON.stringify({ ok: true, team: "Acme", team_id: "T1", user_id: "U1" }),
        }
      : { status: 404, body: "{}" };
  users.owner = await register("owner@example.com");
  users.editor = await register("editor@example.com");
  teamId = (await as(users.owner.cookie, "GET", "/api/teams")).json().teams[0].id;
  await as(users.owner.cookie, "POST", `/api/teams/${teamId}/members`, {
    email: "editor@example.com",
    role: "editor",
  });
  shopId = (await as(users.owner.cookie, "POST", "/api/projects", { name: "Shop", teamId })).json()
    .project.id;
});

after(async () => {
  globalThis.fetch = realFetch;
  for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k];
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

test("Stripe takes forms; test mode works, a live key changes nothing without the person's yes", async () => {
  assert.equal(
    formEncode({
      line_items: [{ price: "price_1", quantity: 1 }],
      recurring: { interval: "month" },
    }),
    "line_items%5B0%5D%5Bprice%5D=price_1&line_items%5B0%5D%5Bquantity%5D=1&recurring%5Binterval%5D=month",
  );
  const wrong = await key("stripe", "pk_test_123");
  assert.match(wrong.json().error.message, /rk_test_/);
  const saved = await key("stripe", "rk_test_abc123");
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(
    saved.json().services.find((c: { id: string }) => c.id === "stripe").connection.account,
    "Acme Shop (test mode)",
  );

  const made = await run("stripe", "create_product", {
    name: "Pro",
    amount: 900,
    currency: "EUR",
    interval: "month",
  });
  assert.equal(made.statusCode, 200, made.body);
  assert.deepEqual(made.json().result, { mode: "test", product: "prod_1", price: "price_1" });
  const price = calls.find((c) => c.url.endsWith("/v1/prices"));
  assert.equal(price?.type, "application/x-www-form-urlencoded");
  assert.equal(
    price?.body,
    "product=prod_1&unit_amount=900&currency=eur&recurring%5Binterval%5D=month",
  );

  // The webhook's signing secret goes into the app's variables, never to the agent.
  const hook = await run("stripe", "create_webhook", {
    url: "https://shop.example.com/stripe",
    events: ["checkout.session.completed"],
  });
  assert.equal(hook.statusCode, 200, hook.body);
  assert.doesNotMatch(hook.body, /whsec_supersecret/);
  assert.deepEqual(hook.json().savedToApp, ["STRIPE_WEBHOOK_SECRET"]);
  const vars = (await as(users.editor.cookie, "GET", `/api/projects/${shopId}/variables`)).json();
  assert.ok(JSON.stringify(vars).includes("STRIPE_WEBHOOK_SECRET"));
  assert.doesNotMatch(JSON.stringify(vars), /whsec_supersecret/);

  await key("stripe", "rk_live_abc123");
  const live = await run("stripe", "create_product", { name: "Pro", amount: 900, currency: "eur" });
  assert.equal(live.statusCode, 400);
  assert.match(live.json().error.message, /live mode \(real money\)/);
  const confirmed = await run("stripe", "create_product", {
    name: "Pro",
    amount: 900,
    currency: "eur",
    confirm_live: true,
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.equal(confirmed.json().result.mode, "live");
});

test("Resend gives the app its own sending key, kept in its variables", async () => {
  assert.equal((await key("resend", "re_fullaccesskey")).statusCode, 200);
  const made = await run("resend", "create_app_key", { name: "shop", domain: "mail.acme.test" });
  assert.equal(made.statusCode, 200, made.body);
  assert.doesNotMatch(made.body, /re_appsendingkey/);
  assert.deepEqual(made.json().savedToApp, ["RESEND_API_KEY"]);
  const sent = calls.find((c) => c.url === "https://api.resend.com/api-keys");
  assert.deepEqual(JSON.parse(sent?.body ?? "{}"), {
    name: "shop",
    permission: "sending_access",
    domain_id: "d1",
  });
  // Made again, the variable is replaced, not doubled.
  await run("resend", "create_app_key", { name: "shop-2" });
  const vars = JSON.stringify(
    (await as(users.editor.cookie, "GET", `/api/projects/${shopId}/variables`)).json(),
  );
  assert.equal(vars.split("RESEND_API_KEY").length - 1, 1);
});

test("Slack's ok:false becomes words the person can act on; Vercel and Netlify reach the right team and site", async () => {
  assert.equal((await key("slack", "xoxb-1-2-3")).statusCode, 200);
  const posted = await run("slack", "post_message", { channel: "#deploys", text: "Shop is live" });
  assert.equal(posted.statusCode, 400);
  assert.match(posted.json().error.message, /invite it there/);

  assert.equal(
    (await key("vercel", "vercelToken1234567890abcd", { team: "team_abc" })).statusCode,
    200,
  );
  const deployments = await run("vercel", "list_deployments", { project: "shop" });
  assert.equal(deployments.statusCode, 200, deployments.body);
  assert.equal(deployments.json().result.deployments[0].state, "ERROR");
  assert.ok(
    calls.some(
      (c) => c.url.includes("/v6/deployments?projectId=prj_1") && c.url.includes("teamId=team_abc"),
    ),
  );

  assert.equal((await key("netlify", "nfp_netlifytoken12345678")).statusCode, 200);
  const rebuilt = await run("netlify", "rebuild", { site: "shop" });
  assert.equal(rebuilt.statusCode, 200, rebuilt.body);
  assert.equal(rebuilt.json().result.build, "b1");
});

test("Cloudflare sends a priority with an MX record", async () => {
  await key("cloudflare", "cf_token_abcdefghijklmnopqrstuvwxyz0123");
  const mx = await run("cloudflare", "set_dns_record", {
    domain: "acme.test",
    type: "MX",
    name: "@",
    content: "mx.acme.test",
  });
  assert.equal(mx.statusCode, 200, mx.body);
  const sent = calls
    .filter((c) => c.method === "POST" && c.url.endsWith("/zones/z1/dns_records"))
    .at(-1);
  assert.equal(JSON.parse(sent?.body ?? "{}").priority, 10);
});

test("a connect with no state waits for the admin's yes, so a link someone else made cannot connect the team", async () => {
  const started = await as(
    users.owner.cookie,
    "POST",
    `/api/teams/${teamId}/services/sentry/connect`,
  );
  assert.equal(started.json().url, "https://sentry.io/sentry-apps/zelyq-test/external-install/");
  // A link from someone else's install, opened by the admin within the window.
  const back = await as(
    users.owner.cookie,
    "GET",
    "/api/integrations/connectors/sentry/callback?code=c1&installationId=inst-1&orgSlug=attacker-org",
  );
  assert.equal(
    back.headers.location,
    `/teams/${teamId}/settings?service=sentry&result=confirm#integrations`,
  );
  // The installation is marked installed, as Sentry wants.
  assert.ok(
    calls.some((c) => c.method === "PUT" && c.url.endsWith("/sentry-app-installations/inst-1/")),
  );
  let card = (await as(users.owner.cookie, "GET", `/api/teams/${teamId}/services`))
    .json()
    .services.find((c: { id: string }) => c.id === "sentry");
  assert.equal(card.connection, null);
  assert.equal(card.waitingToConfirm, "Attacker Org (Sentry)");
  // Someone else on the team does not see it waiting.
  const other = (await as(users.editor.cookie, "GET", `/api/teams/${teamId}/services`))
    .json()
    .services.find((c: { id: string }) => c.id === "sentry");
  assert.equal(other.waitingToConfirm, null);
  // "No": nothing is kept.
  const no = await as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/sentry/confirm`, {
    accept: false,
  });
  assert.equal(no.statusCode, 200, no.body);
  card = no.json().services.find((c: { id: string }) => c.id === "sentry");
  assert.equal(card.connection, null);
  assert.equal(card.waitingToConfirm, null);

  // The real one, confirmed.
  await as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/sentry/connect`);
  await as(
    users.owner.cookie,
    "GET",
    "/api/integrations/connectors/sentry/callback?code=c2&installationId=inst-1&orgSlug=acme",
  );
  const yes = await as(users.owner.cookie, "POST", `/api/teams/${teamId}/services/sentry/confirm`, {
    accept: true,
  });
  card = yes.json().services.find((c: { id: string }) => c.id === "sentry");
  assert.equal(card.connection.account, "Acme (Sentry)");
});

test("a refresh that fails for a moment keeps the connection; a refused one ends it", async () => {
  const row = (await server.store.providerConnections.listConnections("sentry", teamId)).find(
    (r) => r.status === "active",
  )!;
  const expire = () =>
    server.store.providerConnections.updateConnectionCredential(row.id, {
      encryptedBlob: row.encryptedBlob,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
  await expire();
  sentryTokenStatus = 503;
  const busy = await run("sentry", "list_projects");
  assert.equal(busy.statusCode, 400);
  assert.match(busy.json().error.message, /could not be reached just now/);
  assert.equal((await server.store.providerConnections.getConnection(row.id))?.status, "active");

  sentryTokenStatus = 400;
  const refused = await run("sentry", "list_projects");
  assert.match(refused.json().error.message, /run out/);
  assert.equal((await server.store.providerConnections.getConnection(row.id))?.status, "expired");
  sentryTokenStatus = 200;
});

test("disconnecting a service takes it away from Ops too", async () => {
  await as(users.owner.cookie, "POST", `/api/teams/${teamId}/ops`);
  const given = await as(users.owner.cookie, "PUT", `/api/teams/${teamId}/ops/access`, {
    kind: "service",
    resourceId: "netlify",
    level: "manage",
  });
  assert.equal(given.statusCode, 200, given.body);
  await as(users.owner.cookie, "DELETE", `/api/teams/${teamId}/services/netlify`);
  await key("netlify", "nfp_netlifytoken12345678");
  const items = (await as(users.owner.cookie, "GET", `/api/teams/${teamId}/ops/access`)).json()
    .items;
  const netlify = items.find(
    (i: { kind: string; id: string }) => i.kind === "service" && i.id === "netlify",
  );
  assert.equal(netlify.level, null);
});
