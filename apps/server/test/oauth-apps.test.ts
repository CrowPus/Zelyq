import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runMigrations } from "@zelyq/db";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";

/**
 * Outside tools that connect with OAuth: registered by a team admin, a person's yes on Zelyq's
 * page, the code traded for tokens, the public API acting as that person on that team only, a
 * refresh token used once, private until the website is proven, events signed.
 */

const tmp = path.join(os.tmpdir(), `zelyq-oauth-apps-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "oauth-apps.db")}`,
  agentUrl: "http://127.0.0.1:59988",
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
    previewPortRange: [4992, 4995],
    previewHost: "127.0.0.1",
  },
};

let server: ZelyqServer;
type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
const as = (cookie: string, method: Method, url: string, payload?: unknown) =>
  server.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
const bearer = (token: string, method: Method, url: string, payload?: unknown) =>
  server.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
const form = (fields: Record<string, string>, url = "/oauth/token", basic?: string) =>
  server.app.inject({
    method: "POST",
    url,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(basic ? { authorization: `Basic ${Buffer.from(basic).toString("base64")}` } : {}),
    },
    payload: new URLSearchParams(fields).toString(),
  });

async function register(email: string) {
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, name: email.split("@")[0], password: "correct-horse-battery" },
  });
  return `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
}

const REDIRECT = "https://tool.example.com/callback";
let owner: string;
let ownerTeam: string;
let stranger: string;
let strangerTeam: string;

before(async () => {
  await fs.mkdir(tmp, { recursive: true });
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  owner = await register("owner@example.com");
  ownerTeam = (await as(owner, "POST", "/api/teams", { name: "Tool Makers" })).json().team.id;
  stranger = await register("stranger@example.com");
  strangerTeam = (await as(stranger, "POST", "/api/teams", { name: "Elsewhere" })).json().team.id;
});

after(async () => {
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function makeApp(body: Record<string, unknown> = {}) {
  const made = await as(owner, "POST", `/api/teams/${ownerTeam}/oauth-apps`, {
    name: "Deploy Bot",
    website: "https://tool.example.com",
    redirectUris: [REDIRECT],
    scopes: ["apps:read", "pipelines:read", "apps:write"],
    ...body,
  });
  assert.equal(made.statusCode, 201, made.body);
  return made.json() as {
    app: { id: string; clientId: string; verifyHost: string; verifyRecord: string };
    secrets: { clientSecret?: string; eventsSecret?: string };
  };
}

/** The person's yes, as the page sends it; the code from where the browser is sent. */
async function allow(
  cookie: string,
  clientId: string,
  teamId: string,
  extra: Record<string, string> = {},
) {
  const answer = await as(cookie, "POST", "/api/oauth/authorize", {
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    state: "xyz",
    teamId,
    allow: true,
    ...extra,
  });
  assert.equal(answer.statusCode, 200, answer.body);
  const url = new URL(answer.json().redirect);
  assert.equal(url.searchParams.get("state"), "xyz");
  return url.searchParams.get("code") ?? "";
}

test("only a team's admins register apps; the secret is shown once and only its end kept", async () => {
  const viewer = await register("viewer@example.com");
  await as(owner, "POST", `/api/teams/${ownerTeam}/members`, {
    email: "viewer@example.com",
    role: "viewer",
  });
  const refused = await as(viewer, "GET", `/api/teams/${ownerTeam}/oauth-apps`);
  assert.equal(refused.statusCode, 403);

  const bad = await as(owner, "POST", `/api/teams/${ownerTeam}/oauth-apps`, {
    name: "Bad",
    website: "https://bad.example.com",
    redirectUris: ["http://bad.example.com/cb"],
    scopes: ["apps:read"],
  });
  assert.equal(bad.statusCode, 400);

  const { app, secrets } = await makeApp();
  assert.match(secrets.clientSecret ?? "", /^zlq_secret_/);
  const listed = (await as(owner, "GET", `/api/teams/${ownerTeam}/oauth-apps`)).json().apps;
  const row = listed.find((one: { id: string }) => one.id === app.id);
  assert.equal(row.secretHint, secrets.clientSecret?.slice(-4));
  assert.equal(JSON.stringify(listed).includes(secrets.clientSecret ?? "-"), false);
  assert.deepEqual(row.scopes.sort(), ["apps:read", "apps:write", "pipelines:read", "profile"]);
});

test("yes → code → tokens → the API acts as the person on that team, within the scopes", async () => {
  const { app, secrets } = await makeApp();
  const view = await as(
    owner,
    "GET",
    `/api/oauth/authorize?client_id=${app.clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&response_type=code&scope=apps:read`,
  );
  assert.equal(view.statusCode, 200, view.body);
  assert.deepEqual(view.json().view.scopes, ["profile", "apps:read"]);
  assert.deepEqual(
    view.json().view.teams.map((team: { id: string }) => team.id),
    [ownerTeam],
    "a private app is offered only its own team",
  );

  const code = await allow(owner, app.clientId, ownerTeam, { scope: "apps:read" });
  const wrongSecret = await form({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: app.clientId,
    client_secret: "zlq_secret_wrong",
  });
  assert.equal(wrongSecret.statusCode, 401);
  assert.equal(wrongSecret.json().error, "invalid_client");

  const tokens = await form(
    { grant_type: "authorization_code", code, redirect_uri: REDIRECT },
    "/oauth/token",
    `${app.clientId}:${secrets.clientSecret}`,
  );
  assert.equal(tokens.statusCode, 200, tokens.body);
  const { access_token, refresh_token, scope, team_id } = tokens.json();
  assert.equal(scope, "profile apps:read");
  assert.equal(team_id, ownerTeam);

  const me = await bearer(access_token, "GET", "/api/v1/me");
  assert.equal(me.statusCode, 200, me.body);
  assert.equal(me.json().user.email, "owner@example.com");
  assert.equal(me.json().team.id, ownerTeam);

  // Another team's app is not this token's, even though the person can see it.
  const mine = await as(owner, "POST", "/api/teams", { name: "Side Team" });
  const sideTeam = mine.json().team.id;
  const elsewhere = await as(owner, "POST", "/api/projects", { name: "Side", teamId: sideTeam });
  assert.equal(elsewhere.statusCode, 201, elsewhere.body);
  const list = await bearer(access_token, "GET", "/api/v1/apps");
  assert.equal(list.statusCode, 200);
  assert.equal(
    list.json().apps.some((p: { teamId: string }) => p.teamId !== ownerTeam),
    false,
  );
  const outside = await bearer(access_token, "GET", `/api/v1/apps/${elsewhere.json().project.id}`);
  assert.equal(outside.statusCode, 404);

  // Not allowed pipelines:read, though the app is registered for it.
  const pipelines = await bearer(access_token, "GET", "/api/v1/pipelines");
  assert.equal(pipelines.statusCode, 403);
  assert.equal(pipelines.json().error.details.reason, "insufficient_scope");
  // The run API's address hears app tokens too, with the same scope rules.
  const run = await bearer(access_token, "POST", "/api/v1/pipelines/pip_none/runs", {});
  assert.equal(run.statusCode, 403, run.body);
  assert.equal(run.json().error.details.reason, "insufficient_scope");
  // Writing needs apps:write.
  const create = await bearer(access_token, "POST", "/api/v1/apps", { name: "Nope" });
  assert.equal(create.statusCode, 403);

  // A browser's session never opens the API.
  const cookieOnly = await as(owner, "GET", "/api/v1/me");
  assert.equal(cookieOnly.statusCode, 401);

  // Refresh: a new pair; the old refresh token used again ends the whole family.
  const refreshed = await form(
    { grant_type: "refresh_token", refresh_token },
    "/oauth/token",
    `${app.clientId}:${secrets.clientSecret}`,
  );
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const next = refreshed.json();
  assert.equal((await bearer(next.access_token, "GET", "/api/v1/me")).statusCode, 200);
  const reused = await form(
    { grant_type: "refresh_token", refresh_token },
    "/oauth/token",
    `${app.clientId}:${secrets.clientSecret}`,
  );
  assert.equal(reused.json().error, "invalid_grant");
  assert.equal((await bearer(next.access_token, "GET", "/api/v1/me")).statusCode, 401);
  const nextRefresh = await form(
    { grant_type: "refresh_token", refresh_token: next.refresh_token },
    "/oauth/token",
    `${app.clientId}:${secrets.clientSecret}`,
  );
  assert.equal(nextRefresh.json().error, "invalid_grant");
});

test("an app with no secret must use PKCE; the verifier must match", async () => {
  const { app, secrets } = await makeApp({ name: "Phone App", confidential: false });
  assert.equal(secrets.clientSecret, undefined);
  const noPkce = await as(owner, "POST", "/api/oauth/authorize", {
    client_id: app.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    teamId: ownerTeam,
    allow: true,
  });
  assert.equal(
    new URL(noPkce.json().redirect).searchParams.get("error"),
    "invalid_request",
    "the error goes back to the app",
  );

  const verifier = "a-long-random-verifier-string-that-is-at-least-43-characters";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const code = await allow(owner, app.clientId, ownerTeam, {
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const wrong = await form({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: app.clientId,
    code_verifier: "not-it",
  });
  assert.equal(wrong.json().error, "invalid_grant");
  const code2 = await allow(owner, app.clientId, ownerTeam, {
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const right = await form({
    grant_type: "authorization_code",
    code: code2,
    redirect_uri: REDIRECT,
    client_id: app.clientId,
    code_verifier: verifier,
  });
  assert.equal(right.statusCode, 200, right.body);
  // A code used twice: the tokens made with it the first time end too.
  const again = await form({
    grant_type: "authorization_code",
    code: code2,
    redirect_uri: REDIRECT,
    client_id: app.clientId,
    code_verifier: verifier,
  });
  assert.equal(again.json().error, "invalid_grant");
  assert.equal((await bearer(right.json().access_token, "GET", "/api/v1/me")).statusCode, 401);
});

test("unknown apps and return addresses stop on Zelyq's page; a bad scope goes back to the app", async () => {
  const { app } = await makeApp();
  const unknown = await as(
    owner,
    "GET",
    `/api/oauth/authorize?client_id=zlq_app_nope&redirect_uri=${encodeURIComponent(REDIRECT)}&response_type=code`,
  );
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().error.details.reason, "unknown_client");
  const elsewhere = await as(
    owner,
    "GET",
    `/api/oauth/authorize?client_id=${app.clientId}&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}&response_type=code`,
  );
  assert.equal(elsewhere.json().error.details.reason, "bad_redirect");
  const scope = await as(
    owner,
    "GET",
    `/api/oauth/authorize?client_id=${app.clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&response_type=code&scope=deployments:write&state=s1`,
  );
  const back = new URL(scope.json().redirect);
  assert.equal(back.searchParams.get("error"), "invalid_scope");
  assert.equal(back.searchParams.get("state"), "s1");
  const no = await as(owner, "POST", "/api/oauth/authorize", {
    client_id: app.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    teamId: ownerTeam,
    allow: false,
  });
  assert.equal(new URL(no.json().redirect).searchParams.get("error"), "access_denied");
});

test("private until the website is proven; public, anyone may connect it to their own team", async () => {
  const { app, secrets } = await makeApp({ name: "Public Tool" });
  const query = `client_id=${app.clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&response_type=code`;
  const before = await as(stranger, "GET", `/api/oauth/authorize?${query}`);
  assert.equal(before.statusCode, 403);
  assert.equal(before.json().error.details.reason, "private_app");

  const early = await as(owner, "PUT", `/api/teams/${ownerTeam}/oauth-apps/${app.id}/visibility`, {
    visibility: "public",
  });
  assert.equal(early.json().error.details.reason, "not_verified");

  server.oauthApps.options.resolveTxt = async () => [["unrelated"]];
  const missing = await as(owner, "POST", `/api/teams/${ownerTeam}/oauth-apps/${app.id}/verify`);
  assert.equal(missing.json().error.details.reason, "record_missing");
  server.oauthApps.options.resolveTxt = async (host) =>
    host === app.verifyHost ? [[app.verifyRecord.slice(0, 20), app.verifyRecord.slice(20)]] : [];
  const verified = await as(owner, "POST", `/api/teams/${ownerTeam}/oauth-apps/${app.id}/verify`);
  assert.equal(verified.statusCode, 200, verified.body);
  assert.equal(verified.json().app.verifiedHost, "tool.example.com");
  const published = await as(
    owner,
    "PUT",
    `/api/teams/${ownerTeam}/oauth-apps/${app.id}/visibility`,
    { visibility: "public" },
  );
  assert.equal(published.json().app.visibility, "public");

  const view = await as(stranger, "GET", `/api/oauth/authorize?${query}`);
  const offered = view.json().view.teams.map((team: { id: string }) => team.id);
  assert.ok(offered.includes(strangerTeam), "their own teams are offered");
  assert.ok(!offered.includes(ownerTeam), "never a team they are not in");
  const code = await allow(stranger, app.clientId, strangerTeam);
  const tokens = await form(
    { grant_type: "authorization_code", code, redirect_uri: REDIRECT },
    "/oauth/token",
    `${app.clientId}:${secrets.clientSecret}`,
  );
  const { access_token } = tokens.json();
  assert.equal((await bearer(access_token, "GET", "/api/v1/me")).json().team.id, strangerTeam);

  // Its team sees it among the team's connected apps; the stranger takes it back.
  const team = await as(stranger, "GET", `/api/teams/${strangerTeam}/connected-apps`);
  assert.equal(team.json().connections[0].app.name, "Public Tool");
  const mine = await as(stranger, "GET", "/api/account/connected-apps");
  const id = mine.json().connections[0].id;
  // Not someone else's to end from their account page.
  assert.equal((await as(owner, "DELETE", `/api/account/connected-apps/${id}`)).statusCode, 404);
  assert.equal((await as(stranger, "DELETE", `/api/account/connected-apps/${id}`)).statusCode, 204);
  assert.equal((await bearer(access_token, "GET", "/api/v1/me")).statusCode, 401);

  // Made private again: other teams' yes ends.
  const code2 = await allow(stranger, app.clientId, strangerTeam);
  const tokens2 = (
    await form(
      { grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT },
      "/oauth/token",
      `${app.clientId}:${secrets.clientSecret}`,
    )
  ).json();
  await as(owner, "PUT", `/api/teams/${ownerTeam}/oauth-apps/${app.id}/visibility`, {
    visibility: "private",
  });
  assert.equal((await bearer(tokens2.access_token, "GET", "/api/v1/me")).statusCode, 401);
});

test("a viewer cannot give an app the right to change things", async () => {
  const viewer = await register("looker@example.com");
  await as(owner, "POST", `/api/teams/${ownerTeam}/members`, {
    email: "looker@example.com",
    role: "viewer",
  });
  const { app } = await makeApp({ name: "Writer" });
  const answer = await as(viewer, "POST", "/api/oauth/authorize", {
    client_id: app.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: "apps:write",
    teamId: ownerTeam,
    allow: true,
  });
  assert.equal(answer.statusCode, 403);
  assert.equal(answer.json().error.details.reason, "role_too_low");
});

test("events go to the app signed, only for teams that let it see that kind of thing", async () => {
  const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  server.oauthApps.options.send = async (url, init) => {
    sent.push({ url, ...init });
    return { status: 200 };
  };
  const { app, secrets } = await makeApp({
    name: "Watcher",
    eventsUrl: "https://tool.example.com/events",
    events: ["app.created"],
  });
  assert.match(secrets.eventsSecret ?? "", /^zlq_whsec_/);

  // No one has said yes yet: nothing is sent.
  await as(owner, "POST", "/api/projects", { name: "Quiet", teamId: ownerTeam });
  await server.oauthApps.settled();
  assert.equal(sent.length, 0);

  const code = await allow(owner, app.clientId, ownerTeam, { scope: "apps:read apps:write" });
  const { access_token } = (
    await form(
      { grant_type: "authorization_code", code, redirect_uri: REDIRECT },
      "/oauth/token",
      `${app.clientId}:${secrets.clientSecret}`,
    )
  ).json();
  const made = await bearer(access_token, "POST", "/api/v1/apps", { name: "From the tool" });
  assert.equal(made.statusCode, 201, made.body);
  await server.oauthApps.settled();
  await server.oauthApps.deliver();
  assert.equal(sent.length, 1);
  const [event] = sent;
  assert.equal(event?.url, "https://tool.example.com/events");
  const body = JSON.parse(event?.body ?? "{}");
  assert.equal(body.type, "app.created");
  assert.equal(body.team_id, ownerTeam);
  assert.equal(body.data.app_id, made.json().app.id);
  const [t, v1] = (event?.headers["zelyq-signature"] ?? "").split(",").map((p) => p.split("=")[1]);
  assert.equal(
    v1,
    createHmac("sha256", secrets.eventsSecret ?? "")
      .update(`${t}.${event?.body}`)
      .digest("hex"),
  );
  const deliveries = await as(
    owner,
    "GET",
    `/api/teams/${ownerTeam}/oauth-apps/${app.id}/deliveries`,
  );
  assert.equal(deliveries.json().deliveries[0].status, "delivered");
});

test("someone who left the team: the app's tokens stop renewing and its events stop", async () => {
  const leaver = await register("leaver@example.com");
  await as(owner, "POST", `/api/teams/${ownerTeam}/members`, {
    email: "leaver@example.com",
    role: "editor",
  });
  const { app, secrets } = await makeApp({
    name: "Left Behind",
    eventsUrl: "https://tool.example.com/events",
    events: ["app.created"],
  });
  const code = await allow(leaver, app.clientId, ownerTeam, { scope: "apps:read" });
  const tokens = (
    await form(
      { grant_type: "authorization_code", code, redirect_uri: REDIRECT },
      "/oauth/token",
      `${app.clientId}:${secrets.clientSecret}`,
    )
  ).json();
  const members = (await as(owner, "GET", `/api/teams/${ownerTeam}/members`)).json().members;
  const them = members.find((m: { email: string }) => m.email === "leaver@example.com");
  const removed = await as(
    owner,
    "DELETE",
    `/api/teams/${ownerTeam}/members/${them.id ?? them.userId}`,
  );
  assert.ok(removed.statusCode < 300, removed.body);

  assert.equal((await bearer(tokens.access_token, "GET", "/api/v1/me")).statusCode, 404);
  const refreshed = await form(
    { grant_type: "refresh_token", refresh_token: tokens.refresh_token },
    "/oauth/token",
    `${app.clientId}:${secrets.clientSecret}`,
  );
  assert.equal(refreshed.json().error, "invalid_grant");
  await as(owner, "POST", "/api/projects", { name: "After they left", teamId: ownerTeam });
  await server.oauthApps.settled();
  await server.oauthApps.deliver();
  const deliveries = await as(
    owner,
    "GET",
    `/api/teams/${ownerTeam}/oauth-apps/${app.id}/deliveries`,
  );
  assert.deepEqual(deliveries.json().deliveries, [], "nothing goes to an app nobody here allows");
});

test("a desktop tool may come back to any port on this computer, nothing else", async () => {
  const { app } = await makeApp({
    name: "Desktop",
    redirectUris: ["http://127.0.0.1/callback"],
    confidential: false,
  });
  const ask = (redirect: string) =>
    as(
      owner,
      "GET",
      `/api/oauth/authorize?client_id=${app.clientId}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&code_challenge=${"a".repeat(43)}&code_challenge_method=S256`,
    );
  assert.equal((await ask("http://127.0.0.1:53211/callback")).statusCode, 200);
  assert.equal(
    (await ask("http://127.0.0.1:53211/other")).json().error.details.reason,
    "bad_redirect",
  );
  assert.equal(
    (await ask("http://localhost:53211/callback")).json().error.details.reason,
    "bad_redirect",
  );
});
