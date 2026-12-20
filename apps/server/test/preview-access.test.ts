import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import type { RuntimeDriver } from "@zelyq/runtime";
import {
  guardPrivatePreviews,
  PreviewAccess,
  privatePreviewProblem,
  safePath,
  withoutPass,
} from "../src/services/preview-access.js";

/** Tickets and passes for private previews, with a clock of the test's own. */

const signer = (key: string) => ({
  sign: (purpose: string, data: string) =>
    createHmac("sha256", `${key}:${purpose}`).update(data).digest("base64url").slice(0, 32),
});

function setup(options: { key?: string } = {}) {
  let now = 1_000_000;
  const members = new Set(["ana api"]);
  let asked = 0;
  const access = new PreviewAccess(signer(options.key ?? "k1"), {
    isMember: async (userId, projectId) => {
      asked += 1;
      return members.has(`${userId} ${projectId}`);
    },
    appAddress: async () => "https://zelyq.example",
    now: () => now,
  });
  /** The cookie header a browser would send back after a ticket was traded. */
  const passFor = (userId: string, projectId: string) => {
    const granted = access.redeem(access.ticket(userId, projectId), projectId);
    assert.ok(granted);
    return granted.cookie(true).split(";")[0] as string;
  };
  return {
    access,
    members,
    passFor,
    tick: (ms: number) => {
      now += ms;
    },
    asked: () => asked,
  };
}

test("a ticket is good once, for its own app, for a minute", () => {
  const { access, tick } = setup();
  const ticket = access.ticket("ana", "api");
  assert.equal(access.redeem(ticket, "shop"), null, "another app's address");
  assert.ok(access.redeem(ticket, "api"));
  assert.equal(access.redeem(ticket, "api"), null, "used already");

  const late = access.ticket("ana", "api");
  tick(61_000);
  assert.equal(access.redeem(late, "api"), null, "older than a minute");
});

test("a forged or changed ticket is refused", () => {
  const { access } = setup();
  const ticket = access.ticket("ana", "api");
  const [data, signature] = ticket.split(".") as [string, string];
  const other = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(data, "base64url").toString()), u: "mallory" }),
  ).toString("base64url");
  assert.equal(access.redeem(`${other}.${signature}`, "api"), null);
  assert.equal(access.redeem(`${data}.x${signature.slice(1)}`, "api"), null);
  assert.equal(access.redeem(`${data}`, "api"), null);
  assert.equal(access.redeem("", "api"), null);
  // Signed with another server's key.
  assert.equal(setup({ key: "k2" }).access.redeem(ticket, "api"), null);
});

test("a pass admits its person to its app while they are in the team", async () => {
  const { access, members, passFor, tick, asked } = setup();
  const pass = passFor("ana", "api");
  assert.ok(pass.startsWith("__Host-zelyq_preview="));
  assert.equal(await access.admits(pass, "api"), true);
  assert.equal(await access.admits(pass, "shop"), false, "a pass is for one app");
  assert.equal(await access.admits(undefined, "api"), false);
  assert.equal(await access.admits("session=abc", "api"), false);

  // Membership is not asked on every request of a page, but is asked again soon.
  const before = asked();
  await access.admits(pass, "api");
  assert.equal(asked(), before, "cached");
  members.delete("ana api");
  tick(31_000);
  assert.equal(await access.admits(pass, "api"), false, "taken out of the team");

  // A pass ends after twelve hours.
  members.add("ana api");
  const fresh = passFor("ana", "api");
  tick(12 * 60 * 60_000 + 1);
  assert.equal(await access.admits(fresh, "api"), false);
});

test("a pass is found among cookies a neighbouring preview set to hide it", async () => {
  const { access, passFor } = setup();
  const pass = passFor("ana", "api");
  const value = pass.split("=").slice(1).join("=");
  assert.equal(await access.admits(`zelyq_preview=forged.value; ${pass}; other=1`, "api"), true);
  // The plain name (http previews) is read too.
  assert.equal(await access.admits(`zelyq_preview=${value}`, "api"), true);
});

test("the cookie: host-only, http-only, partitioned on https", () => {
  const { access } = setup();
  const secure = access.redeem(access.ticket("ana", "api"), "api")?.cookie(true) ?? "";
  assert.match(
    secure,
    /^__Host-zelyq_preview=[^;]+; Path=\/; Max-Age=43200; HttpOnly; Secure; SameSite=None; Partitioned$/,
  );
  assert.doesNotMatch(secure, /Domain=/i);
  const plain = access.redeem(access.ticket("ana", "api"), "api")?.cookie(false) ?? "";
  assert.match(plain, /^zelyq_preview=[^;]+; Path=\/; Max-Age=43200; HttpOnly; SameSite=Lax$/);
});

test("the app's own code never sees the pass", () => {
  assert.equal(withoutPass("a=1; __Host-zelyq_preview=x.y; b=2"), "a=1; b=2");
  assert.equal(withoutPass("zelyq_preview=x.y"), undefined);
  assert.equal(withoutPass(undefined), undefined);
  assert.equal(withoutPass("a=1"), "a=1");
});

test("a visitor is only ever sent on to a path of the preview itself", async () => {
  assert.equal(safePath("/orders?page=2"), "/orders?page=2");
  for (const bad of [
    "//evil.example/x",
    "/\\evil.example",
    "https://evil.example",
    "",
    undefined,
    "/a\r\nSet-Cookie: x=1",
  ]) {
    assert.equal(safePath(bad), "/", String(bad));
  }
  const { access } = setup();
  assert.equal(
    await access.signInAddress("api", "//evil.example"),
    "https://zelyq.example/api/projects/api/preview/access?to=%2F",
  );
});

test("a private preview does not start where it could be opened around the proxy", async () => {
  const named = "https://{name}.previews.example";
  const loopback = { kind: "container", previewHost: "127.0.0.1" };
  const zelyq = "https://zelyq.example";
  // Served by name through Zelyq, from loopback: the proxy is the one way in.
  assert.equal(privatePreviewProblem(loopback, named, zelyq), null);
  assert.equal(
    privatePreviewProblem({ kind: "local", previewHost: "localhost" }, named, zelyq),
    null,
  );
  // No address for other machines at all: only this machine can open it.
  assert.equal(privatePreviewProblem(loopback, undefined, null), null);

  // Each refusal says what is wrong, the exact setting that fixes it, and what to do meanwhile.
  const said = (problem: string | null, ...parts: RegExp[]) => {
    assert.ok(problem, "refused");
    assert.match(problem, /^This app's preview is private .*so it does not start on this server:/);
    for (const part of parts) assert.match(problem, part);
    assert.match(problem, /a team admin can make the preview public: the app's page, Preview/);
  };
  said(
    privatePreviewProblem({ kind: "container", previewHost: "0.0.0.0" }, named, zelyq),
    /listen on 0\.0\.0\.0/,
    /Server settings, Preview, Preview host to 127\.0\.0\.1 \(ZELYQ_PREVIEW_HOST=127\.0\.0\.1\) and restarts Zelyq/,
  );
  // By port, a web server of the machine's own answers straight from the port.
  said(
    privatePreviewProblem(loopback, "https://p{port}.previews.example", zelyq),
    /opened by port \(https:\/\/p\{port\}\.previews\.example\)/,
    /Server settings, Preview, Preview domain \(ZELYQ_PREVIEW_DOMAIN\)/,
    /deploy\/enable-named-previews\.sh/,
  );
  said(
    privatePreviewProblem({ kind: "remote", previewHost: "127.0.0.1" }, named, zelyq),
    /remote runtime host \(ZELYQ_RUNTIME=remote\)/,
    /ZELYQ_RUNTIME=container/,
  );
  // By name, but nowhere to send a visitor to sign in.
  said(
    privatePreviewProblem(loopback, named, null),
    /Zelyq's own web address is not set/,
    /Server settings, Email, Public web address \(ZELYQ_PUBLIC_URL\)/,
  );

  const started: string[] = [];
  const driver = {
    kind: "fake",
    startPreview: async (projectId: string) => {
      started.push(projectId);
      return { projectId };
    },
    previewStatus: async (projectId: string) => ({ projectId }),
  } as unknown as RuntimeDriver;
  const access = { api: "team", site: "public" } as Record<string, "team" | "public">;
  const project = async (id: string) => ({ previewAccess: access[id] });

  let problem: string | null = "not here";
  const guarded = guardPrivatePreviews(driver, { project, problem: async () => problem });
  await assert.rejects(() => guarded.startPreview("api"), /not here/);
  await guarded.startPreview("site");
  assert.deepEqual(started, ["site"]);
  // Once a preview domain makes it safe, it starts: asked at each start, not once.
  problem = null;
  await guarded.startPreview("api");
  assert.deepEqual(started, ["site", "api"]);
  // Everything else is the driver's own.
  assert.equal((guarded as unknown as { kind: string }).kind, "fake");
  assert.deepEqual(await guarded.previewStatus("api"), { projectId: "api" });
});
