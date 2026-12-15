import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { OpsRisk, User } from "@zelyq/core";
import { runMigrations, type Store } from "@zelyq/db";
import { z } from "zod";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { AccessControl } from "../src/services/access.js";
import { ActionList, environmentByName, type OpsAction } from "../src/services/ops/actions.js";
import { decide, type GateFacts } from "../src/services/ops/gate.js";
import { OpsService } from "../src/services/ops/service.js";
import { giveOpsEverything } from "./ops-access-helper.js";

/**
 * Ops, step 1: the engineer's account, its jobs, the gate and proof — the
 * rules every later part of Ops stands on, tested with no model attached.
 */

const tmp = path.join(os.tmpdir(), `zelyq-ops-foundations-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "ops.db")}`,
  agentUrl: "http://127.0.0.1:59992",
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
    previewPortRange: [4964, 4967],
    previewHost: "127.0.0.1",
  },
};

let server: ZelyqServer;
let store: Store;
let ownerCookie: string;
let editorCookie: string;
let owner: User;
let editor: User;
let teamId: string;

async function register(email: string, name: string): Promise<string> {
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, name, password: "correct-horse-battery" },
  });
  return `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
}

const as = (
  cookie: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: unknown,
) =>
  server.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function environment(
  name: string,
  extra: { protected?: boolean; frozen?: boolean; opsTrust?: string; domain?: string } = {},
) {
  const now = new Date().toISOString();
  await store.deploy.environments.create({
    id: `env_${name}_${Date.now()}`,
    teamId,
    name,
    runnerId: null,
    address: null,
    domain: extra.domain ?? null,
    https: "auto",
    httpPort: 80,
    httpsPort: 443,
    protected: extra.protected ?? false,
    frozen: extra.frozen ?? false,
    frozenReason: extra.frozen ? "release week" : null,
    opsTrust: extra.opsTrust ?? "ask",
    variables: "{}",
    createdBy: null,
    updatedBy: null,
    createdAt: now,
    updatedAt: now,
  } as never);
}

// Stand-in actions, so every gate rule can be driven without a machine.
const done: string[] = [];
const envInput = z.object({ environment: z.string(), tag: z.string().default("a") }).strict();
function fake(
  name: string,
  risk: OpsRisk,
  options: { env?: boolean; prove?: boolean | null; freeUse?: boolean } = {},
): OpsAction {
  return {
    name,
    description: name,
    input: envInput as unknown as z.ZodType<Record<string, unknown>>,
    risk,
    freeUse: options.freeUse ?? false,
    ...(options.env === false
      ? {}
      : { environment: (ctx, inputs) => environmentByName(ctx, inputs.environment) }),
    words: (inputs) => `${name} on ${String(inputs.environment)} (${String(inputs.tag)})`,
    run: async (_ctx, inputs) => {
      done.push(`${name}:${String(inputs.environment)}:${String(inputs.tag)}`);
      return { ok: true, summary: `${name} done` };
    },
    ...(options.prove === null
      ? {}
      : {
          prove: async (_ctx, inputs) => ({
            kind: "fake",
            target: String(inputs.environment),
            ok: options.prove !== false,
            detail: null,
          }),
        }),
  };
}

/** What `depends` depends on outside its inputs, as a person would change it (a password in Vault). */
let outside = "password v1";

let ops: OpsService;

before(async () => {
  await fs.mkdir(tmp, { recursive: true });
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  store = server.store;
  ownerCookie = await register("owner@example.com", "Owner");
  editorCookie = await register("editor@example.com", "Editor");
  teamId = (await as(ownerCookie, "GET", "/api/teams")).json().teams[0].id;
  await as(ownerCookie, "POST", `/api/teams/${teamId}/members`, {
    email: "editor@example.com",
    role: "editor",
  });
  owner = (await store.users.findByEmail("owner@example.com")) as unknown as User;
  editor = (await store.users.findByEmail("editor@example.com")) as unknown as User;
  await environment("staging");
  await environment("production", { protected: true });
  await environment("frozen", { frozen: true });
  await environment("advice", { opsTrust: "advise" });
  await environment("trusted", { protected: true, opsTrust: "trusted" });
  await environment("livesite", { domain: "shop.example.com" });
  ops = new OpsService(
    store,
    new AccessControl(store),
    new ActionList([
      fake("look", "read"),
      fake("change", "change"),
      fake("unproven", "change", { prove: null }),
      fake("broken", "change", { prove: false }),
      fake("note", "change", { env: false, freeUse: true }),
      fake("structural", "change", { env: false }),
      fake("delete_data", "always-ask"),
      fake("raise_trust", "own-limits"),
      { ...fake("depends", "change", { prove: false }), dependsOn: async () => outside },
    ]),
    {} as never,
  );
});

// These tests are about how Ops works once it has what it needs (076: nothing is given at first).
beforeEach(async () => {
  if (store && teamId) await giveOpsEverything(store, teamId);
});

after(async () => {
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

// ------------------------------------------------------------------ the gate

const base: GateFacts = {
  actor: "ops",
  paused: false,
  risk: "change",
  environment: null,
  alreadyTried: false,
  inApprovedPlan: false,
  confirmed: false,
  freeUse: false,
};
const env = (extra: Partial<NonNullable<GateFacts["environment"]>> = {}) => ({
  id: "env",
  name: "production",
  frozen: false,
  frozenReason: null,
  protected: false,
  trust: "ask" as const,
  ...extra,
});

test("the gate: each rule, in order", () => {
  assert.equal(decide({ ...base, paused: true, risk: "read" }).verdict, "refuse");
  assert.equal(decide({ ...base, risk: "own-limits", inApprovedPlan: true }).verdict, "refuse");
  assert.equal(decide({ ...base, risk: "always-ask", inApprovedPlan: true }).verdict, "ask");
  assert.equal(
    decide({ ...base, risk: "always-ask", inApprovedPlan: true, confirmed: true }).verdict,
    "run",
  );
  assert.equal(
    decide({ ...base, environment: env({ frozen: true }), inApprovedPlan: true }).verdict,
    "refuse",
  );
  assert.equal(
    decide({ ...base, risk: "read", environment: env({ frozen: true }) }).verdict,
    "run",
  );
  assert.equal(decide({ ...base, inApprovedPlan: true, alreadyTried: true }).verdict, "refuse");
  // Outside agents are capped at "ask first", whatever the trust level.
  assert.equal(
    decide({ ...base, actor: "agent", environment: env({ trust: "oncall" }) }).verdict,
    "ask",
  );
  assert.equal(decide({ ...base, actor: "agent", risk: "read" }).verdict, "run");
  assert.equal(
    decide({ ...base, environment: env({ trust: "advise" }), inApprovedPlan: true }).verdict,
    "refuse",
  );
  assert.equal(
    decide({ ...base, environment: env({ protected: true }), inApprovedPlan: true }).verdict,
    "run",
  );
  assert.equal(decide({ ...base }).verdict, "ask");
  assert.equal(decide({ ...base, freeUse: true }).verdict, "run");
  assert.equal(decide({ ...base, environment: env() }).verdict, "run");
  assert.equal(decide({ ...base, environment: env({ protected: true }) }).verdict, "ask");
  assert.equal(
    decide({ ...base, environment: env({ protected: true, trust: "trusted" }) }).verdict,
    "run",
  );
});

// ------------------------------------------------------- the engineer's account

test("Ops is a team member nobody can sign in as, and no person can manage it as a member", async () => {
  const setUp = await as(ownerCookie, "POST", `/api/teams/${teamId}/ops`);
  assert.equal(setUp.statusCode, 201, setUp.body);
  assert.equal(setUp.json().engineer.name, "Ops");
  // An editor cannot set it up or change its limits.
  assert.equal(
    (await as(editorCookie, "PATCH", `/api/teams/${teamId}/ops`, { paused: true })).statusCode,
    403,
  );

  const engineer = (await store.ops.engineers.findByTeam(teamId))!;
  const account = (await store.users.findById(engineer.serviceUserId))!;
  assert.match(account.email, /@service\.invalid$/);

  for (const password of ["x", "service-account:no-sign-in", "correct-horse-battery"]) {
    const login = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: account.email, password },
    });
    assert.equal(login.statusCode, 401, `login with "${password}"`);
  }
  const members = (await as(ownerCookie, "GET", `/api/teams/${teamId}/members`)).json().members;
  assert.ok(!members.some((member: { userId: string }) => member.userId === account.id));
  assert.equal(
    (
      await as(ownerCookie, "PATCH", `/api/teams/${teamId}/members/${account.id}`, {
        role: "viewer",
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (await as(ownerCookie, "DELETE", `/api/teams/${teamId}/members/${account.id}`)).statusCode,
    404,
  );
  // Another team cannot add it by its email.
  const other = await register("other@example.com", "Other");
  const otherTeam = (await as(other, "GET", "/api/teams")).json().teams[0].id;
  const invite = await as(other, "POST", `/api/teams/${otherTeam}/members`, {
    email: account.email,
    role: "viewer",
  });
  assert.equal(invite.statusCode, 404);
  // Its own account cannot approve or ask for work.
  await assert.rejects(
    ops.startJob(account, teamId, { request: "anything" }),
    /cannot approve or ask/,
  );
});

// ------------------------------------------------------------------ the flow

test("look, plan, approve, act, prove: a change happens only once the plan stands", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Ship it", kind: "ship" });
  assert.equal(job.stage, "survey");

  // Looking is always fine; changing before a plan is not.
  assert.equal(
    (await ops.perform(job.id, "look", { environment: "production" })).verdict.verdict,
    "run",
  );
  const early = await ops.perform(job.id, "change", { environment: "staging" });
  assert.equal(early.verdict.verdict, "refuse");
  assert.match(early.verdict.verdict === "refuse" ? early.verdict.reason : "", /plan first/i);

  // A plan touching production waits for an admin.
  const plan = await ops.proposePlan(job.id, {
    steps: [
      { action: "change", inputs: { environment: "staging" } },
      { action: "change", inputs: { environment: "production" } },
    ],
  });
  assert.ok(plan.ok, JSON.stringify(plan.issues));
  assert.equal(plan.job?.stage, "approve");
  assert.deepEqual(
    plan.job?.steps.map((step) => [step.words, step.needsApproval]),
    [
      ["change on staging (a)", false],
      ["change on production (a)", true],
    ],
  );
  const planHash = plan.job?.planHash as string;
  // Nothing runs while it waits.
  assert.equal(
    (await ops.perform(job.id, "change", { environment: "staging" })).verdict.verdict,
    "refuse",
  );
  // An editor may not approve production; a stale plan is refused; then the owner approves.
  await assert.rejects(
    ops.decidePlan(editor, teamId, job.id, { decision: "approve", planHash }),
    /admin|owner|role/i,
  );
  await assert.rejects(
    ops.decidePlan(owner, teamId, job.id, { decision: "approve", planHash: "not-it" }),
    /changed after you opened it/,
  );
  const approved = await ops.decidePlan(owner, teamId, job.id, { decision: "approve", planHash });
  assert.equal(approved.stage, "act");
  assert.equal(approved.planApprovedBy, "Owner");

  // Exactly the approved step runs, and is proven.
  const production = await ops.perform(job.id, "change", { environment: "production" });
  assert.equal(production.verdict.verdict, "run");
  assert.equal(production.step?.status, "done");
  assert.equal(production.proof?.ok, true);
  // Not twice the same way.
  const again = await ops.perform(job.id, "change", { environment: "production" });
  assert.equal(again.verdict.verdict, "refuse");
  assert.equal(again.verdict.rule, 6);
  // A production change that is not in the plan waits for a person.
  const offPlan = await ops.perform(job.id, "change", { environment: "production", tag: "b" });
  assert.equal(offPlan.verdict.verdict, "ask");
  // Staging, "ask first" and unprotected: Ops may act alone.
  assert.equal(
    (await ops.perform(job.id, "change", { environment: "staging" })).verdict.verdict,
    "run",
  );

  const detail = await ops.getJob(owner, teamId, job.id);
  assert.equal(detail.stage, "record");
  assert.ok(detail.steps.every((step) => step.status === "done"));
  const finished = await ops.finish(job.id, { outcome: "Shipped to staging and production." });
  assert.equal(finished.stage, "done");
  await assert.rejects(ops.perform(job.id, "look", { environment: "staging" }), /done/);
});

test("something that worked runs again once a person approves a plan with it again, never on its own", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Push the listing again" });
  const inputs = { environment: "production", tag: "listing" };
  // A second step keeps the job acting after the first is done.
  const first = await ops.proposePlan(job.id, {
    steps: [
      { action: "change", inputs },
      { action: "change", inputs: { environment: "staging", tag: "later" } },
    ],
  });
  await ops.decidePlan(owner, teamId, job.id, {
    decision: "approve",
    planHash: first.job?.planHash as string,
  });
  assert.equal((await ops.perform(job.id, "change", inputs)).step?.status, "done");

  // Asked again without a new approval: refused, saying how, with no session to restart.
  const alone = await ops.perform(job.id, "change", inputs);
  assert.equal(alone.verdict.rule, 6);
  const reason = alone.verdict.verdict === "refuse" ? alone.verdict.reason : "";
  assert.match(reason, /already worked.*approve/);
  assert.doesNotMatch(reason, /did not work/);

  // The same step in a new plan waits for a person; once approved, it runs again.
  const second = await ops.proposePlan(job.id, { steps: [{ action: "change", inputs }] });
  assert.equal(second.job?.stage, "approve");
  assert.equal((await ops.perform(job.id, "change", inputs)).verdict.verdict, "refuse");
  await ops.decidePlan(owner, teamId, job.id, {
    decision: "approve",
    planHash: second.job?.planHash as string,
  });
  const again = await ops.perform(job.id, "change", inputs);
  assert.equal(again.verdict.verdict, "run");
  assert.equal(again.step?.status, "done");
  // And not a third time on that approval.
  assert.equal((await ops.perform(job.id, "change", inputs)).verdict.verdict, "refuse");
});

test("frozen, advise-only and own limits are refused; an irreversible step is confirmed by itself", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Tidy up" });
  const refused = await ops.proposePlan(job.id, {
    steps: [
      { action: "change", inputs: { environment: "frozen" } },
      { action: "change", inputs: { environment: "advice" } },
      { action: "raise_trust", inputs: { environment: "staging" } },
    ],
  });
  assert.equal(refused.ok, false);
  assert.deepEqual(
    refused.issues.map((issue) => issue.position),
    [0, 1, 2],
  );

  const plan = await ops.proposePlan(job.id, {
    steps: [{ action: "delete_data", inputs: { environment: "staging" } }],
  });
  assert.ok(plan.ok);
  const approved = await ops.decidePlan(owner, teamId, job.id, {
    decision: "approve",
    planHash: plan.job?.planHash as string,
  });
  // Approving the plan is not enough for this one.
  assert.equal(
    (await ops.perform(job.id, "delete_data", { environment: "staging" })).verdict.verdict,
    "ask",
  );
  await assert.rejects(
    ops.confirmStep(editor, teamId, job.id, approved.steps[0]?.id as string),
    /admin|owner|role/i,
  );
  await ops.confirmStep(owner, teamId, job.id, approved.steps[0]?.id as string);
  assert.equal(
    (await ops.perform(job.id, "delete_data", { environment: "staging" })).verdict.verdict,
    "run",
  );
});

test("no proof, no done: an unproven or failed step keeps the job from being done", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Two things" });
  const plan = await ops.proposePlan(job.id, {
    steps: [
      { action: "unproven", inputs: { environment: "staging" } },
      { action: "broken", inputs: { environment: "staging" } },
    ],
  });
  assert.equal(plan.job?.stage, "act");
  assert.equal(
    (await ops.perform(job.id, "unproven", { environment: "staging" })).step?.status,
    "not_verified",
  );
  assert.equal(
    (await ops.perform(job.id, "broken", { environment: "staging" })).step?.status,
    "failed",
  );
  await assert.rejects(ops.finish(job.id, { outcome: "All good" }), /not proven/);
  const failed = await ops.finish(job.id, {
    outcome: "The second step did not work.",
    failed: true,
  });
  assert.equal(failed.stage, "failed");
});

test("changes outside any environment need a plan unless they are free to use; pause stops everything", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Notes" });
  await ops.proposePlan(job.id, { steps: [{ action: "note", inputs: { environment: "none" } }] });
  assert.equal(
    (await ops.perform(job.id, "structural", { environment: "none" })).verdict.verdict,
    "ask",
  );
  assert.equal((await ops.perform(job.id, "note", { environment: "none" })).verdict.verdict, "run");

  await as(ownerCookie, "PATCH", `/api/teams/${teamId}/ops`, { paused: true });
  const paused = await ops.perform(job.id, "look", { environment: "staging" });
  assert.equal(paused.verdict.verdict, "refuse");
  assert.equal(paused.verdict.rule, 1);
  await assert.rejects(ops.startJob(editor, teamId, { request: "More" }), /paused/);
  await as(ownerCookie, "PATCH", `/api/teams/${teamId}/ops`, { paused: false });
});

test("a run granted by an approved plan is not asked about twice; any other run still is", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Deploy" });
  const plan = await ops.proposePlan(job.id, {
    steps: [{ action: "change", inputs: { environment: "production", tag: "deploy" } }],
  });
  await ops.decidePlan(owner, teamId, job.id, {
    decision: "approve",
    planHash: plan.job?.planHash as string,
  });
  const env = (await store.deploy.environments.findByName(teamId, "production"))!;
  const pipeline = await as(ownerCookie, "POST", `/api/teams/${teamId}/pipelines`, {
    source:
      "name: Grant test\nruns-on: local\nstages:\n  - name: A\n    steps:\n      - run: echo hi\n",
  });
  assert.equal(pipeline.statusCode, 201, pipeline.body);
  const started = await as(
    ownerCookie,
    "POST",
    `/api/teams/${teamId}/pipelines/${pipeline.json().pipeline.id}/runs`,
    {},
  );
  const runRow = (await store.pipelines.runs.findById(started.json().run.id))!;
  assert.equal(await ops.preApproved(runRow, env.id), false);
  await ops.grantRun({
    jobId: job.id,
    stepId: null,
    runId: runRow.id,
    environmentId: env.id,
    approvedBy: owner.id,
  });
  assert.equal(await ops.preApproved(runRow, env.id), true);
  // Only for that environment.
  const staging = (await store.deploy.environments.findByName(teamId, "staging"))!;
  assert.equal(await ops.preApproved(runRow, staging.id), false);
  // Pausing Ops withdraws it at once, even for a run already going; resuming gives it back.
  await as(ownerCookie, "PATCH", `/api/teams/${teamId}/ops`, { paused: true });
  assert.equal(await ops.preApproved(runRow, env.id), false);
  await as(ownerCookie, "PATCH", `/api/teams/${teamId}/ops`, { paused: false });
  assert.equal(await ops.preApproved(runRow, env.id), true);
  // Replacing the plan withdraws it, even once the new plan is approved: that is another plan.
  const next = await ops.proposePlan(job.id, {
    steps: [{ action: "change", inputs: { environment: "production", tag: "other" } }],
  });
  assert.equal(await ops.preApproved(runRow, env.id), false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await ops.decidePlan(owner, teamId, job.id, {
    decision: "approve",
    planHash: next.job?.planHash as string,
  });
  assert.equal(await ops.preApproved(runRow, env.id), false);
  // Stopping the job withdraws it for good.
  await as(editorCookie, "POST", `/api/teams/${teamId}/ops/jobs/${job.id}/stop`);
  assert.equal(await ops.preApproved(runRow, env.id), false);
});

test("the Ops page API: a person starts, reads and stops a job", async () => {
  const started = await as(editorCookie, "POST", `/api/teams/${teamId}/ops/jobs`, {
    request: "Is everything OK?",
    kind: "question",
  });
  assert.equal(started.statusCode, 201, started.body);
  const jobId = started.json().job.id;
  const list = (await as(editorCookie, "GET", `/api/teams/${teamId}/ops/jobs`)).json().jobs;
  assert.ok(list.some((job: { id: string }) => job.id === jobId));
  const read = (await as(editorCookie, "GET", `/api/teams/${teamId}/ops/jobs/${jobId}`)).json().job;
  assert.equal(read.messages[0].text, "Is everything OK?");
  assert.equal(read.messages[0].author, "Editor");
  const stopped = await as(editorCookie, "POST", `/api/teams/${teamId}/ops/jobs/${jobId}/stop`);
  assert.equal(stopped.json().job.stage, "stopped");
  // Approval is a POST from a signed-in person; reading the job approves nothing.
  const anonymous = await server.app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/ops/jobs/${jobId}`,
  });
  assert.equal(anonymous.statusCode, 401);
});

test("a failed attempt may go again once something has changed; a failure planned around is not made good by something else", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Try, fix, retry" });
  await ops.proposePlan(job.id, {
    steps: [
      { action: "broken", inputs: { environment: "staging", tag: "x" } },
      { action: "change", inputs: { environment: "staging", tag: "fix" } },
    ],
  });
  // Fails.
  assert.equal(
    (await ops.perform(job.id, "broken", { environment: "staging", tag: "x" })).step?.status,
    "failed",
  );
  // Nothing has changed: the same again is refused.
  const same = await ops.perform(job.id, "broken", { environment: "staging", tag: "x" });
  assert.equal(same.verdict.rule, 6);
  // A note of its own changes nothing out there: still refused.
  await ops.perform(job.id, "note", { tag: "thinking" });
  const afterNote = await ops.perform(job.id, "broken", { environment: "staging", tag: "x" });
  assert.equal(afterNote.verdict.rule, 6);
  // Something succeeds in between: now it may go again.
  assert.equal(
    (await ops.perform(job.id, "change", { environment: "staging", tag: "fix" })).step?.status,
    "done",
  );
  const again = await ops.perform(job.id, "broken", { environment: "staging", tag: "x" });
  assert.equal(again.verdict.verdict, "run");
  // A new plan that does something else instead does not make the failure good: not "done".
  await ops.proposePlan(job.id, {
    steps: [{ action: "change", inputs: { environment: "staging", tag: "other way" } }],
  });
  await ops.perform(job.id, "change", { environment: "staging", tag: "other way" });
  await assert.rejects(
    ops.finish(job.id, { outcome: "Done another way." }),
    /nothing later did it/,
  );
  const finished = await ops.finish(job.id, { outcome: "broken never worked.", failed: true });
  assert.equal(finished.stage, "failed");
  assert.deepEqual(
    finished.steps.map((step) => step.status),
    ["replaced", "done", "done"],
  );
});

test("a failed attempt may go again once a person changed what it depends on (a password in Vault)", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Draw the screenshots" });
  await ops.proposePlan(job.id, {
    steps: [{ action: "depends", inputs: { environment: "staging", tag: "shots" } }],
  });
  const inputs = { environment: "staging", tag: "shots" };
  assert.equal((await ops.perform(job.id, "depends", inputs)).step?.status, "failed");
  assert.equal((await ops.perform(job.id, "depends", inputs)).verdict.rule, 6, "nothing changed");
  outside = "password v2";
  assert.equal(
    (await ops.perform(job.id, "depends", inputs)).verdict.verdict,
    "run",
    "the password was fixed: it may go again",
  );
  assert.equal(
    (await ops.perform(job.id, "depends", inputs)).verdict.rule,
    6,
    "and not again after that",
  );
});

test("only the same action on the same target makes a failure good: another action on that environment does not", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Retry the right way" });
  await ops.proposePlan(job.id, {
    steps: [{ action: "broken", inputs: { environment: "staging", tag: "first" } }],
  });
  await ops.perform(job.id, "broken", { environment: "staging", tag: "first" });
  await ops.proposePlan(job.id, {
    steps: [{ action: "change", inputs: { environment: "staging", tag: "second" } }],
  });
  await ops.perform(job.id, "change", { environment: "staging", tag: "second" });
  await assert.rejects(ops.finish(job.id, { outcome: "ok" }), /nothing later did it/);
});

test("three failures stop an action for good in the job, counting retries of one attempt", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Keep failing" });
  const inputs = { environment: "staging", tag: "again" };
  await ops.proposePlan(job.id, { steps: [{ action: "broken", inputs }] });
  for (let round = 0; round < 3; round += 1) {
    const result = await ops.perform(job.id, "broken", inputs);
    assert.equal(
      result.step?.status ?? result.outcome?.ok,
      "failed",
      JSON.stringify(result.verdict),
    );
    // A real change in between lets the same attempt go again (the reviewer's bypass used a note).
    await ops.perform(job.id, "change", { environment: "staging", tag: `between ${round}` });
    await ops.proposePlan(job.id, { steps: [{ action: "broken", inputs }] }).catch(() => undefined);
  }
  const fourth = await ops.perform(job.id, "broken", inputs);
  assert.equal(fourth.verdict.verdict, "refuse");
  assert.match(fourth.verdict.reason, /already failed 3 times/);
  const plan = await ops.proposePlan(job.id, { steps: [{ action: "broken", inputs }] });
  assert.equal(plan.ok, false);
});

test("after three failures, the person's answer lets Ops try again in the same chat", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Fail, then ask" });
  const inputs = { environment: "staging", tag: "asked" };
  await ops.proposePlan(job.id, { steps: [{ action: "broken", inputs }] });
  for (let round = 0; round < 3; round += 1) {
    await ops.perform(job.id, "broken", inputs);
    await ops.perform(job.id, "change", { environment: "staging", tag: `asked ${round}` });
    await ops.proposePlan(job.id, { steps: [{ action: "broken", inputs }] }).catch(() => undefined);
  }
  assert.equal((await ops.perform(job.id, "broken", inputs)).verdict.verdict, "refuse");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await ops.addPersonMessage(editor, teamId, job.id, "I fixed it on the machine, try again");
  const plan = await ops.proposePlan(job.id, { steps: [{ action: "broken", inputs }] });
  assert.equal(plan.ok, true, JSON.stringify(plan.issues));
  const again = await ops.perform(job.id, "broken", inputs);
  assert.equal(again.verdict.verdict, "run", JSON.stringify(again.verdict));
});

test("the plan a person approved, proposed again unchanged, stays approved; a changed one waits again", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Delete once" });
  const steps = [{ action: "delete_data", inputs: { environment: "staging" } }];
  const plan = await ops.proposePlan(job.id, { steps });
  await ops.decidePlan(owner, teamId, job.id, {
    decision: "approve",
    planHash: plan.job?.planHash as string,
  });
  const same = await ops.proposePlan(job.id, { steps });
  assert.equal(same.ok, true);
  const kept = await ops.getJob(owner, teamId, job.id);
  assert.equal(kept.stage, "act");
  assert.ok(kept.planApprovedBy);
  const changed = await ops.proposePlan(job.id, {
    steps: [...steps, { action: "delete_data", inputs: { environment: "advice" } }],
  });
  assert.equal(changed.job?.stage === "act" && changed.job?.planApprovedBy, false);
});

test("steps that cannot be undone are confirmed together with the approval, by an admin, and only this plan's", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Delete with one yes" });
  const plan = await ops.proposePlan(job.id, {
    steps: [{ action: "delete_data", inputs: { environment: "staging" } }],
  });
  const planHash = plan.job?.planHash as string;
  const stepId = plan.job?.steps.find((step) => step.status === "planned")?.id as string;
  await assert.rejects(
    ops.decidePlan(owner, teamId, job.id, { decision: "approve", planHash, confirm: ["nope"] }),
    /cannot be undone/,
  );
  await ops.decidePlan(owner, teamId, job.id, { decision: "approve", planHash, confirm: [stepId] });
  assert.equal(
    (await ops.perform(job.id, "delete_data", { environment: "staging" })).verdict.verdict,
    "run",
  );
});

test("an approval cannot land on a plan that changed while it was being decided", async () => {
  const job = await ops.startJob(owner, teamId, { request: "A small change" });
  const a = await ops.proposePlan(job.id, {
    steps: [{ action: "change", inputs: { environment: "production", tag: "a" } }],
  });
  const hashA = a.job?.planHash as string;
  // While the approval is being decided, Ops proposes a production change (the reviewer's race).
  const steps = store.ops.steps;
  const original = steps.listForJob.bind(steps);
  let raced = false;
  steps.listForJob = async (jobId: string) => {
    if (!raced && jobId === job.id) {
      raced = true;
      await ops.proposePlan(job.id, {
        steps: [{ action: "change", inputs: { environment: "production", tag: "b" } }],
      });
    }
    return original(jobId);
  };
  try {
    await assert.rejects(
      ops.decidePlan(owner, teamId, job.id, { decision: "approve", planHash: hashA }),
      /not the plan you read/,
    );
  } finally {
    steps.listForJob = original;
  }
  const after = await ops.getJob(owner, teamId, job.id);
  assert.equal(after.stage, "approve");
  assert.equal(after.planApprovedAt ?? null, null);
  const production = await ops.perform(job.id, "change", { environment: "production", tag: "b" });
  assert.notEqual(production.verdict.verdict, "run");
});

test("Ops's account cannot be deleted as a user, and a stranger cannot read a team's Ops", async () => {
  const engineer = (await store.ops.engineers.findByTeam(teamId))!;
  const deleted = await server.app.inject({
    method: "DELETE",
    url: `/api/users/${engineer.serviceUserId}`,
    headers: { cookie: ownerCookie },
  });
  assert.equal(deleted.statusCode, 409, deleted.body);
  assert.ok(await store.teams.findById(teamId), "the team is still there");

  const strangerCookie = await register("stranger@example.com", "Stranger");
  const peeked = await server.app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/ops`,
    headers: { cookie: strangerCookie },
  });
  assert.ok([403, 404].includes(peeked.statusCode), `${peeked.statusCode} ${peeked.body}`);
  assert.doesNotMatch(peeked.body, /monthlyTokenCap|paused/);
});

test("a step of a newer plan never runs on the approval of the plan it replaced", async () => {
  const job = await ops.startJob(owner, teamId, { request: "Two plans" });
  const a = await ops.proposePlan(job.id, {
    steps: [{ action: "change", inputs: { environment: "production", tag: "first" } }],
  });
  await ops.decidePlan(owner, teamId, job.id, {
    decision: "approve",
    planHash: a.job?.planHash as string,
  });
  // While Ops starts a step, a new plan with another production change comes in (probe P5).
  const steps = store.ops.steps;
  const original = steps.listForJob.bind(steps);
  let raced = false;
  steps.listForJob = async (jobId: string) => {
    if (!raced && jobId === job.id) {
      raced = true;
      await ops.proposePlan(job.id, {
        steps: [{ action: "change", inputs: { environment: "production", tag: "second" } }],
      });
    }
    return original(jobId);
  };
  let result: Awaited<ReturnType<typeof ops.perform>>;
  try {
    result = await ops.perform(job.id, "change", { environment: "production", tag: "second" });
  } finally {
    steps.listForJob = original;
  }
  assert.notEqual(result.verdict.verdict, "run");
  const after = await ops.getJob(owner, teamId, job.id);
  assert.equal(after.stage, "approve");
  assert.ok(after.steps.every((step) => step.status !== "done" && step.status !== "running"));
});

test("an environment serving a live site asks first, even when nobody marked it protected", async () => {
  const job = await ops.startJob(editor, teamId, { request: "Change the live site" });
  const plan = await ops.proposePlan(job.id, {
    steps: [{ action: "change", inputs: { environment: "livesite", tag: "x" } }],
  });
  assert.equal(plan.job?.stage, "approve");
  const step = plan.job?.steps[0];
  assert.equal(step?.needsApproval, true);
  // Like a protected environment, an admin approves it.
  await assert.rejects(
    ops.decidePlan(editor, teamId, job.id, {
      decision: "approve",
      planHash: plan.job?.planHash as string,
    }),
  );
  // A test environment (no domain, not protected) is still Ops's to change alone.
  const other = await ops.startJob(editor, teamId, { request: "Change staging" });
  const quiet = await ops.proposePlan(other.id, {
    steps: [{ action: "change", inputs: { environment: "staging", tag: "y" } }],
  });
  assert.equal(quiet.job?.stage, "act");
});
