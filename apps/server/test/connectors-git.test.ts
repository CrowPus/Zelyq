import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runMigrations } from "@zelyq/db";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { GIT_TOKEN_HELPER, gitUserFor, gitUserForUrl } from "../src/services/git.js";
import { gitHostOf, repoPathOf } from "../src/services/git-hosts.js";
import { checkoutCommands } from "../src/services/pipelines/scripts.js";

/**
 * GitLab and Bitbucket as git hosts, like GitHub: the team's connection
 * reaches their repositories (git gets the username each host wants), an app
 * can be given one of their repositories, and merge or pull requests are
 * opened there.
 */

const tmp = path.join(os.tmpdir(), `zelyq-connectors-git-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");

const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "git.db")}`,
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
    previewPortRange: [4976, 4979],
    previewHost: "127.0.0.1",
  },
};

let server: ZelyqServer;
let owner = { cookie: "", id: "" };
let teamId: string;
let shopId: string;
let blogId: string;
const realFetch = globalThis.fetch;
const calls: Array<{ url: string; method: string; body: string }> = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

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

function agent(projectId: string, method: "GET" | "POST", url: string, payload?: unknown) {
  const token = server.previewGrants.mint(`ses_${projectId}`, projectId, owner.id);
  return server.app.inject({
    method,
    url: `/api/internal/connections/${url}`,
    headers: { "x-zelyq-preview-bridge": token },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

before(async () => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.hostname !== "gitlab.com" && url.hostname !== "api.bitbucket.org")
      return realFetch(input, init);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: url.href, method, body });
    const p = url.pathname;
    if (url.hostname === "gitlab.com") {
      if (p === "/api/v4/user") return json({ username: "sam" });
      if (p === "/api/v4/projects" && method === "GET") {
        return json([
          {
            path_with_namespace: "acme/blog",
            visibility: "private",
            default_branch: "main",
            http_url_to_repo: "https://gitlab.com/acme/blog.git",
            web_url: "https://gitlab.com/acme/blog",
          },
        ]);
      }
      if (p === "/api/v4/projects/acme%2Fshop") {
        return json({
          default_branch: "main",
          permissions: { project_access: { access_level: 30 } },
        });
      }
      if (p === "/api/v4/projects/acme%2Fsecret") {
        return json({
          default_branch: "main",
          permissions: { project_access: { access_level: 10 } },
        });
      }
      if (p === "/api/v4/projects/acme%2Fshop/merge_requests" && method === "GET") return json([]);
      if (p === "/api/v4/projects/acme%2Fshop/merge_requests" && method === "POST") {
        return json({ web_url: "https://gitlab.com/acme/shop/-/merge_requests/3", iid: 3 }, 201);
      }
      if (p === "/api/v4/projects/acme%2Fshop/pipelines") {
        return json([
          {
            id: 9,
            status: "failed",
            ref: "main",
            created_at: "2026-11-28T10:00:00Z",
            web_url: "https://gitlab.com/acme/shop/-/pipelines/9",
          },
        ]);
      }
    }
    if (url.hostname === "api.bitbucket.org") {
      if (p === "/2.0/user") return json({ type: "error" }, 401);
      if (p === "/2.0/repositories") return json({ values: [{ full_name: "acme-ws/site" }] });
      if (p === "/2.0/repositories/acme-ws/site/pullrequests" && method === "GET")
        return json({ values: [] });
      if (p === "/2.0/repositories/acme-ws/site/pullrequests" && method === "POST") {
        return json(
          {
            id: 5,
            links: { html: { href: "https://bitbucket.org/acme-ws/site/pull-requests/5" } },
          },
          201,
        );
      }
    }
    return json({ message: "not stubbed" }, 404);
  }) as typeof fetch;

  await fs.mkdir(tmp, { recursive: true });
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  const registered = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: "owner@example.com", name: "Owner", password: "correct-horse-battery" },
  });
  owner = {
    cookie: `zelyq_session=${registered.cookies.find((c) => c.name === "zelyq_session")?.value}`,
    id: registered.json().user.id,
  };
  teamId = (await as(owner.cookie, "GET", "/api/teams")).json().teams[0].id;
  shopId = (await as(owner.cookie, "POST", "/api/projects", { name: "Shop", teamId })).json()
    .project.id;
  blogId = (await as(owner.cookie, "POST", "/api/projects", { name: "Blog", teamId })).json()
    .project.id;
  await as(owner.cookie, "PUT", `/api/projects/${shopId}/git/remote`, {
    gitUrl: "https://gitlab.com/acme/shop.git",
    replace: false,
  });
});

after(async () => {
  globalThis.fetch = realFetch;
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

test("each host gets the git username it wants, in the Git panel's commands and in pipeline checkouts", () => {
  assert.equal(gitHostOf("https://gitlab.com/acme/shop.git"), "gitlab");
  assert.equal(gitHostOf("https://bitbucket.org/acme-ws/site.git"), "bitbucket");
  assert.equal(gitHostOf("https://github.com/acme/shop"), "github");
  assert.equal(gitHostOf("http://gitlab.com/acme/shop"), null);
  assert.equal(repoPathOf("https://gitlab.com/acme/sub/shop.git"), "acme/sub/shop");
  assert.equal(repoPathOf("https://gitlab.com/acme/../x"), null);
  assert.equal(gitUserFor("gitlab.com"), "oauth2");
  assert.equal(gitUserFor("bitbucket.org"), "x-token-auth");
  assert.equal(gitUserForUrl("https://github.com/acme/shop"), "x-access-token");
  const checkout = checkoutCommands({
    shell: "bash",
    repo: "https://gitlab.com/acme/shop.git",
    ref: null,
  });
  const header = checkout.env("tok").GIT_CONFIG_VALUE_0 ?? "";
  assert.equal(header, `Authorization: Basic ${Buffer.from("oauth2:tok").toString("base64")}`);
});

test("with GitLab connected, the app's gitlab.com repository needs no token, and its CI is readable", async () => {
  const before = (await agent(shopId, "GET", "git/status")).json();
  assert.equal(before.githubConnected, false);
  const saved = await as(owner.cookie, "POST", `/api/teams/${teamId}/services/gitlab/key`, {
    key: "glpat-abcdefghijklmnopqrst",
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const status = (await agent(shopId, "GET", "git/status")).json();
  assert.equal(status.githubConnected, true);
  assert.equal(status.host, "gitlab");
  const overview = (await agent(shopId, "GET", "overview")).json();
  assert.equal(overview.github.thisApp.covered, true);
  const pipelines = await agent(shopId, "POST", "services/run", {
    service: "gitlab",
    action: "pipelines",
    input: { repo: "acme/shop" },
  });
  assert.equal(pipelines.json().result.pipelines[0].status, "failed");
});

test("an app is given a GitLab repository the team reaches; a merge request is opened on GitLab", async () => {
  const unknown = await agent(blogId, "POST", "git/connect", {
    existing: "acme/nothere",
    host: "gitlab",
  });
  assert.equal(unknown.statusCode, 400);
  const connected = await agent(blogId, "POST", "git/connect", {
    existing: "https://gitlab.com/acme/blog",
  });
  assert.equal(connected.statusCode, 200, connected.body);
  assert.equal(connected.json().repository, "acme/blog");
  const remote = (await as(owner.cookie, "GET", `/api/projects/${blogId}/git`)).json().status
    .remote;
  assert.equal(remote, "https://gitlab.com/acme/blog.git");

  const opened = await agent(shopId, "POST", "services/run", {
    service: "gitlab",
    action: "open_merge_request",
    input: { repo: "acme/shop", branch: "zelyq/faster", title: "Faster checkout" },
  });
  assert.equal(opened.statusCode, 200, opened.body);
  assert.equal(opened.json().result.url, "https://gitlab.com/acme/shop/-/merge_requests/3");
  const made = calls.find((c) => c.method === "POST" && c.url.endsWith("/merge_requests"));
  assert.deepEqual(JSON.parse(made?.body ?? "{}"), {
    source_branch: "zelyq/faster",
    target_branch: "main",
    title: "Faster checkout",
  });
});

test("Bitbucket: an access token that cannot read /user is named after its workspace; pull requests open there", async () => {
  const saved = await as(owner.cookie, "POST", `/api/teams/${teamId}/services/bitbucket/key`, {
    key: "ATCTT3xFfGN0bitbucketaccesstoken",
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const card = saved.json().services.find((c: { id: string }) => c.id === "bitbucket");
  assert.equal(card.connection.account, "acme-ws (Bitbucket)");
  const siteApp = (await as(owner.cookie, "POST", "/api/projects", { name: "Site", teamId })).json()
    .project.id;
  await as(owner.cookie, "PUT", `/api/projects/${siteApp}/git/remote`, {
    gitUrl: "https://bitbucket.org/acme-ws/site.git",
    replace: false,
  });
  const opened = await agent(siteApp, "POST", "services/run", {
    service: "bitbucket",
    action: "open_pull_request",
    input: { branch: "zelyq/x", base: "main", title: "X" },
  });
  assert.equal(opened.statusCode, 200, opened.body);
  assert.equal(opened.json().result.url, "https://bitbucket.org/acme-ws/site/pull-requests/5");
  const made = calls.find((c) => c.method === "POST" && c.url.endsWith("/pullrequests"));
  assert.deepEqual(JSON.parse(made?.body ?? "{}").destination, { branch: { name: "main" } });
});

test("the credential helper gives the token only to the host it was chosen for, over https", () => {
  const ask = (protocol: string, host: string, bound: string) => {
    const result = spawnSync("/bin/bash", ["-c", `git ${GIT_TOKEN_HELPER} credential fill`], {
      input: `protocol=${protocol}\nhost=${host}\n\n`,
      env: {
        ...process.env,
        ZELYQ_GIT_TOKEN: "SECRET",
        ZELYQ_GIT_HOST: bound,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return result.stdout.toString();
  };
  assert.match(ask("https", "gitlab.com", "gitlab.com"), /username=oauth2\npassword=SECRET/);
  assert.match(ask("https", "bitbucket.org", "bitbucket.org"), /username=x-token-auth/);
  assert.doesNotMatch(ask("https", "evil.example", "gitlab.com"), /SECRET/);
  assert.doesNotMatch(ask("https", "gitlab.com.evil.com", "gitlab.com"), /SECRET/);
  assert.doesNotMatch(ask("http", "gitlab.com", "gitlab.com"), /SECRET/);
});

test("a chat reaches only its app's own GitLab repository, and a repository the connection cannot push to gets no token", async () => {
  const other = await agent(shopId, "POST", "services/run", {
    service: "gitlab",
    action: "pipelines",
    input: { repo: "acme/secret" },
  });
  assert.equal(other.statusCode, 400);
  assert.match(other.json().error.message, /only its own repository, acme\/shop/);
  // No repo named: the app's own.
  const own = await agent(shopId, "POST", "services/run", {
    service: "gitlab",
    action: "pipelines",
    input: {},
  });
  assert.equal(own.statusCode, 200, own.body);

  const secretApp = (
    await as(owner.cookie, "POST", "/api/projects", { name: "Secret", teamId })
  ).json().project.id;
  await as(owner.cookie, "PUT", `/api/projects/${secretApp}/git/remote`, {
    gitUrl: "https://gitlab.com/acme/secret.git",
    replace: false,
  });
  const status = (await agent(secretApp, "GET", "git/status")).json();
  assert.equal(status.githubConnected, false);
});

test("a project whose git settings send pushes elsewhere gets no token", async () => {
  await server.runtime.exec(shopId, {
    command: "git config remote.origin.pushurl https://evil.example/x.git",
  });
  const pushed = await agent(shopId, "POST", "git/push", {});
  assert.equal(pushed.statusCode, 400);
  assert.match(pushed.json().error.message, /will not send the team's token there/);
  await server.runtime.exec(shopId, { command: "git config --unset remote.origin.pushurl" });
});
