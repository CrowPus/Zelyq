import { createHash } from "node:crypto";
import {
  newId,
  type OpsJobDetail,
  type OpsJobKind,
  type OpsJobSummary,
  type OpsMessage,
  type OpsPlanStep,
  type OpsRisk,
  type OpsStage,
  type OpsStepStatus,
  type OpsTrailEntry,
  type OpsTrailKind,
  opsJobInputSchema,
  opsPlanDecisionSchema,
  opsPlanInputSchema,
  type Role,
  roleAtLeast,
  type User,
  ZelyqError,
} from "@zelyq/core";
import type { OpsEngineerRow, OpsJobRow, OpsPlanStepRow, PipelineRunRow, Store } from "@zelyq/db";
import type { AccessControl } from "../access.js";
import {
  type AgentReach,
  accessSummary,
  agentScope,
  missingAccess,
  OpsAccess,
  scopedStore,
  visibleSubjects,
} from "./access.js";
import {
  type ActionContext,
  type ActionList,
  type ActionOutcome,
  inputsHash,
  type OpsAction,
  type OpsEnvironmentRef,
  type OpsServices,
  type ProofResult,
  riskOf,
  touchesOf,
} from "./actions.js";
import { approvalStands } from "./catalogue/shared.js";
import { OpsEngineers } from "./engineer.js";
import { refreshFacts } from "./facts.js";
import { decide, type Verdict } from "./gate.js";
import { hidePasswords } from "./hide-passwords.js";
import { OpsMemory } from "./memory.js";
import { copiedFromOutput, inTheirWords, type ReviewOutput, sameMeaning } from "./review.js";

const FINAL: ReadonlySet<OpsStage> = new Set(["done", "failed", "stopped"]);
const STEP_FINAL: ReadonlySet<OpsStepStatus> = new Set([
  "done",
  "failed",
  "skipped",
  "not_verified",
  "replaced",
]);
/** What a finished job owes nothing for: proven, skipped, or replaced by a later plan. */
const SETTLED: ReadonlySet<string> = new Set(["done", "skipped"]);

/**
 * What a step acts on, so a retry can be matched to what it replaced: every
 * field that names a thing (the environment, the pipeline, the app, the
 * process, the variables set), not the details a retry is meant to change.
 */
function targetOf(step: OpsPlanStepRow): string {
  const inputs = JSON.parse(step.inputs) as Record<string, unknown>;
  const parts: string[] = [];
  for (const field of [
    "environment",
    "pipeline",
    "name",
    "app",
    "subject",
    "machine",
    "process",
    "from",
    "to",
    "url",
  ]) {
    if (typeof inputs[field] === "string")
      parts.push(`${field}=${(inputs[field] as string).toLowerCase()}`);
  }
  if (typeof inputs.source === "string") {
    const name = /^name:\s*(.+)$/m.exec(inputs.source)?.[1]?.trim().toLowerCase();
    parts.push(`file=${name ?? "?"}`);
  }
  for (const field of ["set", "remove"]) {
    const value = inputs[field];
    const names = Array.isArray(value)
      ? value
      : value && typeof value === "object"
        ? Object.keys(value)
        : [];
    if (names.length) parts.push(`${field}=${[...names].map(String).sort().join(",")}`);
  }
  return parts.join(";");
}

/**
 * Steps that are not settled: anything unproven, and a failure that was planned
 * around but never made good (the same action on the same target succeeding later).
 */
function unsettled(steps: OpsPlanStepRow[]): OpsPlanStepRow[] {
  return steps.filter((step) => {
    if (SETTLED.has(step.status)) return false;
    if (step.status !== "replaced") return true;
    return !steps.some(
      (later) =>
        later.position > step.position &&
        later.action === step.action &&
        later.status === "done" &&
        targetOf(later) === targetOf(step),
    );
  });
}

export interface PerformResult {
  verdict: Verdict;
  outcome: ActionOutcome | null;
  proof: ProofResult | null;
  /** The plan step this matched, and how it ended. */
  step: { id: string; status: OpsStepStatus } | null;
}

export interface PlanResult {
  ok: boolean;
  /** Steps that can never run as written, and why. */
  issues: { position: number; action: string; reason: string }[];
  job: OpsJobDetail | null;
}

/**
 * Ops's jobs: survey → plan → approve → act → record → done (072 §2.4).
 * Only this service moves a job forward; the engineer asks, the server
 * decides. Every action goes through the gate (`gate.ts`), every change is
 * recorded as an attempt (so it is never tried twice the same way), and a
 * change counts as done only with a proof the server took itself.
 */
/** What an approval is bound to: each planned step's action and exact inputs, in order. */
function planHashOf(steps: { action: string; inputsHash: string }[]): string {
  return createHash("sha256")
    .update(steps.map((step) => `${step.action}:${step.inputsHash}`).join("\n"))
    .digest("hex")
    .slice(0, 32);
}

const TRAIL_KINDS = new Set<OpsTrailKind>(["look", "plan", "change", "finish", "note"]);

/** What Ops looked at and did, as kept: plain lines (older jobs) or entries with when and how. */
function trailOf(stored: string): OpsTrailEntry[] {
  let list: unknown;
  try {
    list = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.map((item): OpsTrailEntry => {
    if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
      const entry = item as Record<string, unknown>;
      return {
        at: typeof entry.at === "string" ? entry.at : null,
        text: entry.text as string,
        kind: TRAIL_KINDS.has(entry.kind as OpsTrailKind) ? (entry.kind as OpsTrailKind) : "look",
        ok: typeof entry.ok === "boolean" ? entry.ok : null,
        ms: typeof entry.ms === "number" ? entry.ms : null,
      };
    }
    return { at: null, text: String(item), kind: "look", ok: null, ms: null };
  });
}

/** Failures of one action in one job before Ops must stop and ask. */
const MAX_FAILURES = 3;

function tooManyFailures(action: string, failed: { count: number; last: string }): string {
  return `${action} has already failed ${failed.count} times in this job (last: ${failed.last.slice(0, 300) || "no detail"}). Do not try it again: finish the job as failed, saying what you found and what the person can do, or ask the person.`;
}

export type OpsEvent =
  | { kind: "plan_waiting"; jobId: string; planHash: string; approver: Role }
  | { kind: "secret_requested"; jobId: string; name: string }
  | { kind: "finished"; jobId: string };

export class OpsService {
  readonly engineers: OpsEngineers;
  readonly memory: OpsMemory;
  /** What Ops has been given (076): a team admin assigns each thing on Ops → Access. */
  readonly accessList: OpsAccess;
  /** What happened that a person away from the page should hear about (the mailer listens). */
  events?: (event: OpsEvent) => void;
  /** Whether the engineer is working on a job now, and what it has been doing; set by the brain. */
  liveState: (jobId: string) => {
    working: boolean;
    activity: string[];
    now?: OpsJobDetail["now"];
  } = () => ({
    working: false,
    activity: [],
  });
  private readonly services: Omit<OpsServices, "store">;

  constructor(
    private readonly store: Store,
    private readonly access: AccessControl,
    private readonly actions: ActionList,
    services: Omit<OpsServices, "store" | "memory">,
  ) {
    this.engineers = new OpsEngineers(store, access);
    this.accessList = new OpsAccess(store, access);
    this.memory = new OpsMemory(store, access);
    this.memory.printedFor = (jobId) => this.printed.get(jobId) ?? [];
    this.services = { ...services, memory: this.memory };
  }

  // ---------------------------------------------------------------- people

  /** A person asks Ops for something: a new job. */
  async startJob(
    user: User,
    teamId: string,
    raw: unknown,
    source: "page" | "mcp" | "channel" = "page",
    /** False when the person's words arrive later (talking live): the request is not a message yet. */
    recordRequest = true,
  ): Promise<OpsJobDetail> {
    await this.access.requireTeamRole(user, teamId, "editor");
    await this.requirePerson(user);
    const input = opsJobInputSchema.parse(raw);
    const engineer = await this.engineers.find(teamId);
    if (!engineer) {
      throw new ZelyqError(
        "forbidden",
        "Ops is not set up in this team yet. An admin opens Ops once to set it up.",
      );
    }
    if (engineer.paused)
      throw ZelyqError.badRequest("Ops is paused. Resume it on the Ops page first.");
    const now = new Date().toISOString();
    const job: OpsJobRow = {
      id: newId("opsJob"),
      teamId,
      kind: input.kind ?? "other",
      request: hidePasswords(input.request).text,
      stage: "survey",
      source,
      askedBy: user.id,
      outcome: null,
      planHash: null,
      planApprovedBy: null,
      planApprovedAt: null,
      tokensIn: 0,
      tokensOut: 0,
      activity: "[]",
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    await this.store.ops.jobs.create(job);
    // Ops starts every job knowing the team's setup as Zelyq records it.
    await refreshFacts(this.store, this.memory, teamId).catch(() => 0);
    if (recordRequest) await this.message(job.id, "person", user.id, input.request);
    await this.access.recordChange(user, {
      teamId,
      action: "ops.job_started",
      detail: { jobId: job.id, kind: job.kind },
    });
    return this.detail(user, job);
  }

  async listJobs(user: User, teamId: string): Promise<OpsJobSummary[]> {
    await this.access.requireTeamRole(user, teamId, "viewer");
    const rows = await this.store.ops.jobs.listForTeam(teamId);
    return rows.map((row) => this.summary(row));
  }

  /**
   * What Ops waits on a person for: a plan to approve, or a step that cannot be
   * undone to confirm on its own. With whether this person may answer: the bell.
   */
  async waiting(user: User, teamId: string) {
    const role = await this.access.requireTeamRole(user, teamId, "viewer");
    const out: Array<{
      jobId: string;
      kind: "plan" | "step";
      request: string;
      words: string;
      createdAt: string;
      canDecide: boolean;
      why: string | null;
    }> = [];
    for (const job of await this.store.ops.jobs.listForTeam(teamId, 200)) {
      if (job.stage !== "approve" && job.stage !== "act") continue;
      const planned = (await this.store.ops.steps.listForJob(job.id)).filter(
        (step) => step.status === "planned",
      );
      if (job.stage === "approve") {
        const needed = await this.approverRole(job, planned);
        const may = roleAtLeast(role, needed);
        out.push({
          jobId: job.id,
          kind: "plan",
          request: job.request,
          words: `A plan of ${planned.length} step${planned.length === 1 ? "" : "s"}`,
          createdAt: job.updatedAt,
          canDecide: may,
          why: may ? null : `Only a team ${needed} approves this plan.`,
        });
        continue;
      }
      for (const step of planned) {
        if (step.risk !== "always-ask" || step.confirmedAt) continue;
        const may = roleAtLeast(role, "admin");
        out.push({
          jobId: job.id,
          kind: "step",
          request: job.request,
          words: step.words,
          createdAt: job.updatedAt,
          canDecide: may,
          why: may ? null : "Only a team admin confirms a step that cannot be undone.",
        });
      }
    }
    return out;
  }

  async getJob(user: User, teamId: string, jobId: string): Promise<OpsJobDetail> {
    await this.access.requireTeamRole(user, teamId, "viewer");
    return this.detail(user, await this.jobOf(teamId, jobId));
  }

  /** A person approves or rejects the plan they were shown, and only that plan. */
  async decidePlan(user: User, teamId: string, jobId: string, raw: unknown): Promise<OpsJobDetail> {
    await this.requirePerson(user);
    // Who may decide at all comes first: nothing about the job is told to anyone else.
    await this.access.requireTeamRole(user, teamId, "editor");
    const input = opsPlanDecisionSchema.parse(raw);
    const job = await this.jobOf(teamId, jobId);
    if (job.stage !== "approve") {
      throw ZelyqError.badRequest("There is no plan waiting for approval in this job.");
    }
    if (input.planHash !== job.planHash) {
      throw ZelyqError.badRequest(
        "The plan changed after you opened it, so this is not the plan you read. Look at it again.",
      );
    }
    const steps = await this.store.ops.steps.listForJob(job.id);
    await this.access.requireTeamRole(user, teamId, await this.approverRole(job, steps));
    // The steps on record are the plan the person read, not only its hash at the start.
    const planned = steps.filter((step) => step.status === "planned");
    const changed = () =>
      ZelyqError.badRequest(
        "The plan changed after you opened it, so this is not the plan you read. Look at it again.",
      );
    if (planHashOf(planned) !== input.planHash) throw changed();
    const now = new Date().toISOString();
    const expected = { stage: "approve", planHash: input.planHash };
    // Steps that cannot be undone, confirmed with the approval: each must be one of this plan's.
    const confirming =
      input.decision === "approve" && input.confirm?.length
        ? input.confirm.map((id) => {
            const step = planned.find((candidate) => candidate.id === id);
            if (step?.risk !== "always-ask") {
              throw ZelyqError.badRequest(
                "Only this plan's steps that cannot be undone are confirmed.",
              );
            }
            return step;
          })
        : [];
    if (confirming.length) await this.access.requireTeamRole(user, teamId, "admin");
    if (input.decision === "approve") {
      const approved = await this.store.ops.jobs.updateIf(job.id, expected, {
        stage: "act",
        planApprovedBy: user.id,
        planApprovedAt: now,
        updatedAt: now,
      });
      if (!approved) throw changed();
      await this.message(job.id, "system", user.id, `${user.name} approved the plan.`);
      for (const step of confirming) {
        await this.store.ops.steps.update(step.id, { confirmedBy: user.id, confirmedAt: now });
        await this.message(job.id, "system", user.id, `${user.name} confirmed: ${step.words}`);
        await this.access.recordChange(user, {
          teamId,
          action: "ops.step_confirmed",
          detail: { jobId: job.id, stepId: step.id, action: step.action },
        });
      }
    } else {
      if (
        !(await this.store.ops.jobs.updateIf(job.id, expected, { stage: "plan", updatedAt: now }))
      )
        throw changed();
      await this.message(
        job.id,
        "person",
        user.id,
        `Plan rejected${input.comment ? `: ${input.comment}` : "."}`,
      );
      // A person's correction is the strongest signal there is: kept from now on, not only here.
      if (input.comment) {
        await this.memory.addWish(job.teamId, {
          text: input.comment,
          source: "correction",
          jobId: job.id,
          createdBy: user.id,
        });
      }
    }
    await this.access.recordChange(user, {
      teamId,
      action: input.decision === "approve" ? "ops.plan_approved" : "ops.plan_rejected",
      detail: { jobId: job.id, planHash: job.planHash },
    });
    return this.detail(user, (await this.store.ops.jobs.findById(job.id)) as OpsJobRow);
  }

  /** One step that cannot be undone, confirmed by itself after sign-in (072 §2.6, the always-ask list). */
  async confirmStep(
    user: User,
    teamId: string,
    jobId: string,
    stepId: string,
  ): Promise<OpsJobDetail> {
    await this.requirePerson(user);
    await this.access.requireTeamRole(user, teamId, "admin");
    const job = await this.jobOf(teamId, jobId);
    if (FINAL.has(job.stage as OpsStage)) throw ZelyqError.badRequest("This job is over.");
    const step = await this.store.ops.steps.findById(stepId);
    if (!step || step.jobId !== job.id) throw ZelyqError.notFound("Step", stepId);
    if (step.risk !== "always-ask")
      throw ZelyqError.badRequest("This step does not need its own confirmation.");
    if (step.status !== "planned") throw ZelyqError.badRequest("This step has already run.");
    const now = new Date().toISOString();
    await this.store.ops.steps.update(step.id, { confirmedBy: user.id, confirmedAt: now });
    await this.message(job.id, "system", user.id, `${user.name} confirmed: ${step.words}`);
    await this.access.recordChange(user, {
      teamId,
      action: "ops.step_confirmed",
      detail: { jobId: job.id, stepId: step.id, action: step.action },
    });
    return this.detail(user, job);
  }

  /** A person stops a job; nothing more of it runs. */
  async stopJob(user: User, teamId: string, jobId: string): Promise<OpsJobDetail> {
    await this.access.requireTeamRole(user, teamId, "editor");
    await this.requirePerson(user);
    const job = await this.jobOf(teamId, jobId);
    if (!FINAL.has(job.stage as OpsStage)) {
      const now = new Date().toISOString();
      await this.store.ops.jobs.update(job.id, {
        stage: "stopped",
        finishedAt: now,
        updatedAt: now,
      });
      await this.message(job.id, "system", user.id, `${user.name} stopped this job.`);
      await this.access.recordChange(user, {
        teamId,
        action: "ops.job_stopped",
        detail: { jobId: job.id },
      });
    }
    return this.detail(user, (await this.store.ops.jobs.findById(job.id)) as OpsJobRow);
  }

  // ------------------------------------------------------- the engineer's side

  /** The engineer proposes a plan: exact actions and inputs, checked before anyone reads it. */
  async proposePlan(jobId: string, raw: unknown): Promise<PlanResult> {
    const job = await this.liveJob(jobId);
    const engineer = await this.engineerOf(job.teamId);
    const input = opsPlanInputSchema.parse(raw);
    const ctx = await this.context(engineer, job.id);
    const issues: PlanResult["issues"] = [];
    const rows: OpsPlanStepRow[] = [];
    let needsApproval = false;
    // Steps that already ran stay, with their proofs; the new steps come after them.
    const kept = (await this.store.ops.steps.listForJob(job.id)).filter(
      (step) => step.status !== "planned",
    );
    const first = kept.reduce((next, step) => Math.max(next, step.position + 1), 0);
    // Three failures of one kind of change in a job is a pattern, not bad luck: stop and ask.
    const failures = await this.failuresIn(job.id);
    for (const [index, step] of input.steps.entries()) {
      const position = first + index;
      const action = this.actions.get(step.action);
      if (!action) {
        issues.push({ position, action: step.action, reason: "There is no such action." });
        continue;
      }
      const failed = failures.get(step.action);
      if (failed && failed.count >= MAX_FAILURES) {
        issues.push({
          position,
          action: step.action,
          reason: tooManyFailures(step.action, failed),
        });
        continue;
      }
      const parsed = action.input.safeParse(step.inputs);
      if (!parsed.success) {
        issues.push({
          position,
          action: step.action,
          reason: `Inputs: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(inputs)"} ${issue.message}`).join("; ")}`,
        });
        continue;
      }
      const inputs = parsed.data as Record<string, unknown>;
      const risk = riskOf(action, inputs);
      const environment = action.environment ? await action.environment(ctx, inputs) : null;
      const verdict = decide({
        actor: "ops",
        paused: engineer.paused,
        risk,
        environment,
        alreadyTried: false,
        inApprovedPlan: false,
        confirmed: false,
        freeUse: action.freeUse === true,
        noAccess: await this.noAccess(ctx, action, inputs, risk),
      });
      // A step only an approved plan can make possible is fine: that is what the plan is for.
      if (verdict.verdict === "refuse") {
        issues.push({ position, action: step.action, reason: verdict.reason });
        continue;
      }
      if (verdict.verdict === "ask") needsApproval = true;
      rows.push({
        id: newId("opsStep"),
        jobId: job.id,
        position,
        action: action.name,
        inputs: JSON.stringify(inputs),
        inputsHash: inputsHash(action.name, inputs),
        words: action.words(inputs),
        risk,
        undo: action.undo?.(inputs) ?? null,
        confirmedBy: null,
        confirmedAt: null,
        status: "planned",
        result: null,
        startedAt: null,
        finishedAt: null,
      });
    }
    if (issues.length > 0) return { ok: false, issues, job: null };
    // The plan a person already approved, proposed again unchanged, stays approved: asking them
    // to approve the same steps twice tells them nothing new.
    if (job.stage === "act" && job.planApprovedBy) {
      const still = (await this.store.ops.steps.listForJob(job.id)).filter(
        (step) => step.status === "planned",
      );
      const same =
        still.length === rows.length &&
        rows.every(
          (row, index) =>
            still[index]?.action === row.action && still[index]?.inputsHash === row.inputsHash,
        );
      if (same) {
        return { ok: true, issues: [], job: await this.detail(null, job) };
      }
    }
    // Any approval is withdrawn before a single step changes: nothing can run, or be
    // approved, on the strength of the plan this one replaces.
    await this.store.ops.jobs.update(job.id, {
      stage: "plan",
      planHash: null,
      planApprovedBy: null,
      planApprovedAt: null,
      updatedAt: new Date().toISOString(),
    });
    await this.store.ops.steps.markReplaced(job.id);
    await this.store.ops.steps.replacePlanned(job.id, rows);
    const planHash = planHashOf(rows);
    const now = new Date().toISOString();
    await this.store.ops.jobs.update(job.id, {
      stage: needsApproval ? "approve" : "act",
      planHash,
      planApprovedBy: null,
      planApprovedAt: null,
      updatedAt: now,
    });
    const waiting = needsApproval ? " It waits for your approval." : "";
    await this.message(
      job.id,
      "system",
      null,
      `Plan proposed: ${rows.length} step${rows.length === 1 ? "" : "s"}.${waiting}`,
    );
    const updated = (await this.store.ops.jobs.findById(job.id)) as OpsJobRow;
    if (needsApproval) {
      this.events?.({
        kind: "plan_waiting",
        jobId: job.id,
        planHash,
        approver: await this.approverRole(updated, rows),
      });
    }
    return { ok: true, issues: [], job: await this.detail(null, updated) };
  }

  /** The engineer does one thing. The gate decides; the server proves. */
  async perform(jobId: string, name: string, rawInputs: unknown): Promise<PerformResult> {
    const job = await this.liveJob(jobId);
    const engineer = await this.engineerOf(job.teamId);
    const action = this.actions.get(name);
    if (!action) {
      return refused(0, `There is no action called ${name}.`);
    }
    const parsed = action.input.safeParse(rawInputs ?? {});
    if (!parsed.success) {
      return refused(
        0,
        `Inputs: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(inputs)"} ${issue.message}`).join("; ")}`,
      );
    }
    const inputs = parsed.data as Record<string, unknown>;
    let ctx = await this.context(engineer, job.id);
    const risk = riskOf(action, inputs);
    // The habits: look first, plan, then act. Changes happen only once the plan stands.
    // Ops's own notes (sheets, wishes, lessons) touch nothing outside it: written at any stage,
    // above all while recording what happened.
    if (risk !== "read" && job.stage !== "act" && !action.freeUse) {
      return refused(
        0,
        job.stage === "approve"
          ? "The plan is waiting for a person's approval; nothing changes until then."
          : "Propose a plan first. Changes happen once it stands.",
      );
    }
    const hash = inputsHash(action.name, inputs);
    const steps = await this.store.ops.steps.listForJob(job.id);
    const step =
      steps.find(
        (candidate) =>
          candidate.action === action.name &&
          candidate.inputsHash === hash &&
          candidate.status === "planned",
      ) ?? null;
    const environment = action.environment ? await action.environment(ctx, inputs) : null;
    // The same attempt again is refused, unless it failed and something else in this job has
    // succeeded since: then the world it failed in has changed, and trying again is reasonable.
    // An attempt is these inputs in this state of what the action depends on: once a person fixed
    // what it failed on (a password in Vault, the store kit), trying again is a new attempt.
    const state = action.dependsOn ? await action.dependsOn(ctx, inputs).catch(() => "") : "";
    const attemptHash = state ? inputsHash(action.name, { inputs, dependsOn: state }) : hash;
    const previous =
      risk === "read" ? null : await this.store.ops.attempts.find(job.id, action.name, attemptHash);
    let alreadyTried = false;
    // A person who wrote after a failure ("try again") asks for another go: it starts counting anew.
    const askedAgain =
      previous?.ok === false && (await this.personSpokeAt(job.id)) > previous.createdAt;
    if (previous) {
      // Ops's own notes (sheets, wishes, lessons) change nothing out there: they do not count.
      const changedSince = (await this.store.ops.attempts.listForJob(job.id)).some(
        (attempt) =>
          attempt.id !== previous.id &&
          attempt.ok === true &&
          attempt.createdAt > previous.createdAt &&
          this.actions.get(attempt.action)?.freeUse !== true,
      );
      // Something that worked runs again only as a step of a plan a person approved with it in
      // it again (a step runs once, so a planned one is that new approval), never on its own.
      const approvedAgain = step !== null && job.planApprovedAt !== null;
      alreadyTried =
        previous.ok === true
          ? !approvedAgain
          : previous.ok !== false || !(changedSince || askedAgain);
    }
    if (risk !== "read" && action.freeUse !== true) {
      const failed = (await this.failuresIn(job.id)).get(action.name);
      if (failed && failed.count >= MAX_FAILURES) {
        return refused(6, tooManyFailures(action.name, failed));
      }
    }
    const verdict = decide({
      actor: "ops",
      paused: engineer.paused,
      risk,
      environment,
      alreadyTried,
      inApprovedPlan: step !== null && job.planApprovedAt !== null,
      confirmed: step?.confirmedAt !== null && step?.confirmedAt !== undefined,
      freeUse: action.freeUse === true,
      noAccess: await this.noAccess(ctx, action, inputs, risk),
    });
    if (verdict.verdict === "refuse" && verdict.rule === 6 && previous?.ok === true) {
      // It worked: there is nothing to find out, only a person's yes to do it again.
      return refused(
        6,
        "This already worked in this job. To do it again, propose a plan with it and wait for a person to approve it: then it runs again. There is no session or job to restart for that; never tell the person to.",
      );
    }
    if (verdict.verdict !== "run") {
      return { verdict, outcome: null, proof: null, step: null };
    }
    // What lessons switched on runs now, before the step starts, whether Ops remembers them or not.
    if (risk !== "read") {
      const check = await this.memory.preCheck(ctx, action, inputs, environment);
      if (!check.ok) {
        const reason = `A check from what Ops learned stopped this step: ${check.reasons.join(" ")}`;
        return {
          verdict:
            check.verdict === "ask"
              ? { verdict: "ask", rule: 12, reason }
              : { verdict: "refuse", rule: 12, reason },
          outcome: null,
          proof: null,
          step: null,
        };
      }
    }
    // Run as the approved step: what it starts carries the approval with it (and only then).
    if (step && job.planApprovedAt !== null) {
      ctx = await this.context(engineer, job.id, {
        stepId: step.id,
        approvedBy: job.planApprovedBy,
      });
    }

    if (step) {
      // The step is taken in one write, then the approval it runs under is read again: a step
      // of a newer plan can never run on the approval of the plan it replaced.
      const claimed = await this.store.ops.steps.claim(step.id, new Date().toISOString());
      const current = claimed ? await this.store.ops.jobs.findById(job.id) : null;
      const sameApproval =
        current !== null &&
        current.stage === "act" &&
        current.planHash === job.planHash &&
        current.planApprovedAt === job.planApprovedAt;
      if (!claimed || !sameApproval) {
        if (claimed)
          await this.store.ops.steps.update(step.id, { status: "planned", startedAt: null });
        return refused(9, "The plan changed while this step was starting. Read the job again.");
      }
    } else if (risk !== "read" && !action.freeUse) {
      // A change outside the plan's steps also runs only while the plan still stands as read.
      const current = await this.store.ops.jobs.findById(job.id);
      if (!current || current.stage !== "act" || current.planHash !== job.planHash) {
        return refused(9, "The plan changed while this was starting. Read the job again.");
      }
    }

    const now = () => new Date().toISOString();
    let attemptId: string | null = null;
    if (risk !== "read" && previous) {
      attemptId = previous.id;
      await this.store.ops.attempts.retry(previous.id, now(), askedAgain);
    } else if (risk !== "read") {
      attemptId = newId("opsAttempt");
      const first = await this.store.ops.attempts.record({
        id: attemptId,
        jobId: job.id,
        action: action.name,
        inputsHash: attemptHash,
        ok: null,
        failures: 0,
        detail: null,
        createdAt: now(),
      });
      if (!first) {
        if (step)
          await this.store.ops.steps.update(step.id, { status: "planned", startedAt: null });
        return refused(6, "Exactly this was already tried in this job.");
      }
    }

    let outcome: ActionOutcome;
    try {
      outcome = await action.run(ctx, inputs);
    } catch (error) {
      outcome = { ok: false, summary: (error as Error).message };
    }
    this.remember(job.id, outcome);
    let proof: ProofResult | null = null;
    if (risk !== "read" && outcome.ok && action.prove) {
      try {
        proof = await action.prove(ctx, inputs, outcome);
      } catch (error) {
        proof = { kind: "error", target: action.name, ok: false, detail: (error as Error).message };
      }
      await this.store.ops.proofs.create({
        id: newId("opsProof"),
        jobId: job.id,
        stepId: step?.id ?? null,
        kind: proof.kind,
        target: proof.target,
        ok: proof.ok,
        detail: proof.detail,
        createdAt: now(),
      });
    }
    const status: OpsStepStatus =
      risk === "read"
        ? outcome.ok
          ? "done"
          : "failed"
        : !outcome.ok
          ? "failed"
          : proof === null
            ? "not_verified"
            : proof.ok
              ? "done"
              : "failed";
    if (attemptId) {
      await this.store.ops.attempts.settle(
        attemptId,
        status === "done",
        outcome.summary.slice(0, 2000),
      );
    }
    if (step) {
      await this.store.ops.steps.update(step.id, {
        status,
        result: outcome.summary.slice(0, 2000),
        finishedAt: now(),
      });
    }
    if (risk !== "read") {
      await this.access.recordChange(ctx.user, {
        teamId: job.teamId,
        action: "ops.acted",
        detail: {
          jobId: job.id,
          action: action.name,
          status,
          summary: outcome.summary.slice(0, 300),
        },
      });
    }
    // Every planned step over and proven: the job moves on to writing it down.
    const after = await this.store.ops.steps.listForJob(job.id);
    if (
      after.length > 0 &&
      after.every((row) => STEP_FINAL.has(row.status as OpsStepStatus)) &&
      unsettled(after).length === 0
    ) {
      await this.store.ops.jobs.update(job.id, { stage: "record", updatedAt: now() });
    }
    if (name === "request_secret" && outcome.ok) {
      this.events?.({
        kind: "secret_requested",
        jobId: job.id,
        name: String((inputs as { name?: unknown }).name ?? ""),
      });
    }
    return { verdict, outcome, proof, step: step ? { id: step.id, status } : null };
  }

  /** The engineer finishes. "Done" needs every step proven; anything else is reported as it is. */
  async finish(
    jobId: string,
    input: { outcome: string; failed?: boolean },
    /** Post the outcome as Ops's message; the brain says it in its own reply instead. */
    options: { announce?: boolean; noLessonBecause?: string } = {},
  ): Promise<OpsJobDetail> {
    const job = await this.liveJob(jobId);
    const steps = await this.store.ops.steps.listForJob(job.id);
    const now = new Date().toISOString();
    if (!input.failed) {
      const unproven = unsettled(steps);
      if (unproven.length > 0) {
        throw ZelyqError.badRequest(
          `Not done: these steps are not proven yet — ${unproven.map((step) => `${step.position + 1}. ${step.words} (${step.status === "replaced" ? "failed, and nothing later did it" : step.status})`).join("; ")}. Finish them, or finish as failed and say what is left.`,
        );
      }
    }
    await this.store.ops.jobs.update(job.id, {
      stage: input.failed ? "failed" : "done",
      outcome: input.outcome.slice(0, 4000),
      finishedAt: now,
      updatedAt: now,
    });
    if (options.announce !== false) await this.message(job.id, "ops", null, input.outcome);
    const engineer = await this.engineerOf(job.teamId);
    await this.access.recordChange(await this.engineers.account(engineer), {
      teamId: job.teamId,
      action: "ops.job_finished",
      detail: {
        jobId: job.id,
        failed: input.failed === true,
        ...(options.noLessonBecause
          ? { noLessonBecause: options.noLessonBecause.slice(0, 500) }
          : {}),
      },
    });
    this.events?.({ kind: "finished", jobId: job.id });
    return this.detail(null, (await this.store.ops.jobs.findById(job.id)) as OpsJobRow);
  }

  /** How many lessons were learned from this job. */
  async lessonsFromJob(jobId: string): Promise<number> {
    const job = await this.store.ops.jobs.findById(jobId);
    if (!job) return 0;
    return (await this.store.ops.lessons.listForTeam(job.teamId)).filter(
      (lesson) => lesson.evidenceJobId === jobId,
    ).length;
  }

  /** What actions showed in each live job, kept so none of it can be turned into a lesson. */
  private readonly printed = new Map<string, string[]>();

  private remember(jobId: string, outcome: ActionOutcome): void {
    const seen = this.printed.get(jobId) ?? [];
    const text = `${outcome.summary}\n${outcome.data === undefined ? "" : JSON.stringify(outcome.data)}`;
    seen.push(text.slice(0, 50_000));
    // The latest 200 outputs of a job; jobs past the latest 200 are forgotten.
    this.printed.set(jobId, seen.slice(-200));
    if (this.printed.size > 200) this.printed.delete(this.printed.keys().next().value as string);
  }

  /**
   * How often each action has failed in a job since the person last spoke, counting every retry.
   * A person who answers after failures ("try again", "I fixed the Mac") lets Ops try again in
   * the same chat: they do not have to start a new one.
   */
  private async failuresIn(jobId: string): Promise<Map<string, { count: number; last: string }>> {
    const failures = new Map<string, { count: number; last: string }>();
    const spoke = await this.personSpokeAt(jobId);
    for (const attempt of await this.store.ops.attempts.listForJob(jobId)) {
      if (attempt.failures === 0 || attempt.createdAt <= spoke) continue;
      const seen = failures.get(attempt.action);
      failures.set(attempt.action, {
        count: (seen?.count ?? 0) + attempt.failures,
        last: attempt.ok === false ? (attempt.detail ?? "") : (seen?.last ?? attempt.detail ?? ""),
      });
    }
    return failures;
  }

  /** When the person last wrote in a job ("" if never). */
  private async personSpokeAt(jobId: string): Promise<string> {
    let last = "";
    for (const message of await this.store.ops.messages.listForJob(jobId)) {
      if (message.role === "person" && message.createdAt > last) last = message.createdAt;
    }
    return last;
  }

  /** What the team already knows: the after-job review does not say it twice. */
  async knownMemory(teamId: string): Promise<{ lessons: string[]; wishes: string[] }> {
    const lessons = await this.store.ops.lessons.listForTeam(teamId);
    const wishes = await this.store.ops.preferences.listForTeam(teamId);
    return {
      lessons: lessons.filter((row) => row.status === "active").map((row) => row.rule),
      wishes: wishes.filter((row) => row.active).map((row) => row.text),
    };
  }

  /**
   * Saves what the after-job review found, after the same checks as ever:
   * evidence the server recorded, nothing the team already knows, nothing
   * copied from what machines printed. Says what was kept and what was not.
   */
  async applyReview(
    jobId: string,
    output: ReviewOutput,
  ): Promise<{ lessons: string[]; wishes: string[]; dropped: string[] }> {
    const job = await this.store.ops.jobs.findById(jobId);
    if (!job) throw ZelyqError.notFound("Job", jobId);
    const view = await this.engineerView(jobId);
    const known = await this.knownMemory(job.teamId);
    const messages = await this.store.ops.messages.listForJob(jobId);
    const kept = { lessons: [] as string[], wishes: [] as string[], dropped: [] as string[] };
    for (const lesson of output.lessons) {
      if ([...known.lessons, ...kept.lessons].some((rule) => sameMeaning(rule, lesson.rule))) {
        kept.dropped.push(`already known: ${lesson.rule}`);
        continue;
      }
      if (copiedFromOutput(lesson.rule, view)) {
        kept.dropped.push(`copied from a machine's output: ${lesson.rule}`);
        continue;
      }
      try {
        await this.memory.learn(jobId, {
          what: lesson.what,
          why: lesson.why,
          rule: lesson.rule,
          ...(lesson.scope ? { scope: lesson.scope } : {}),
          evidence: lesson.messageId ? { messageId: lesson.messageId } : { step: lesson.step },
        });
        kept.lessons.push(lesson.rule);
      } catch (error) {
        kept.dropped.push(`${(error as Error).message} (${lesson.rule})`);
      }
    }
    for (const wish of output.wishes) {
      const message = messages.find((row) => row.id === wish.messageId);
      if (!message || message.role !== "person") {
        kept.dropped.push(`not from a person in this job: ${wish.text}`);
        continue;
      }
      if (!inTheirWords(wish.text, message.text)) {
        kept.dropped.push(`not in the person's words: ${wish.text}`);
        continue;
      }
      if ([...known.wishes, ...kept.wishes].some((text) => sameMeaning(text, wish.text))) {
        kept.dropped.push(`already known: ${wish.text}`);
        continue;
      }
      await this.memory.addWish(job.teamId, {
        text: wish.text,
        source: "correction",
        jobId,
        createdBy: message.userId,
      });
      kept.wishes.push(wish.text);
    }
    if (kept.lessons.length || kept.wishes.length) {
      await this.systemNote(
        jobId,
        [
          "Looked back at this job.",
          ...kept.lessons.map((rule) => `Learned: ${rule}`),
          ...kept.wishes.map((text) => `Will remember: ${text}`),
          "You can change or remove these on the Memory tab.",
        ].join("\n"),
      );
    }
    return kept;
  }

  /** A planned step's exact inputs, as approved: what run_step carries out. */
  async stepInputs(stepId: string): Promise<Record<string, unknown>> {
    const step = await this.store.ops.steps.findById(stepId);
    if (!step) throw ZelyqError.notFound("Step", stepId);
    return JSON.parse(step.inputs) as Record<string, unknown>;
  }

  /** The team a job belongs to. */
  async teamOf(jobId: string): Promise<string | null> {
    return (await this.store.ops.jobs.findById(jobId))?.teamId ?? null;
  }

  /** The job as the engineer sees it (no viewer): its plan, steps, proofs and conversation. */
  async engineerView(jobId: string): Promise<OpsJobDetail> {
    const job = await this.store.ops.jobs.findById(jobId);
    if (!job) throw ZelyqError.notFound("Job", jobId);
    return this.detail(null, job);
  }

  /** One line of what Ops looked at or did, kept with the job, in order, none lost. */
  recordActivity(
    jobId: string,
    line: string | (Omit<OpsTrailEntry, "text"> & { text: string }),
  ): Promise<void> {
    // One write at a time per job: two at once would each read the list and drop a line.
    const previous = this.activityWrites.get(jobId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.store.ops.jobs.appendActivity(jobId, line));
    this.activityWrites.set(jobId, next);
    void next.finally(() => {
      if (this.activityWrites.get(jobId) === next) this.activityWrites.delete(jobId);
    });
    return next;
  }
  private readonly activityWrites = new Map<string, Promise<void>>();

  /** A job a live conversation started but never used (it could not connect): closed, not left open. */
  async abandonIfEmpty(jobId: string): Promise<void> {
    const job = await this.store.ops.jobs.findById(jobId);
    if (!job || FINAL.has(job.stage as OpsStage)) return;
    const messages = await this.store.ops.messages.listForJob(jobId);
    const steps = await this.store.ops.steps.listForJob(jobId);
    if (messages.length || steps.length) return;
    const now = new Date().toISOString();
    await this.store.ops.jobs.update(jobId, {
      stage: "stopped",
      outcome: "Talking could not start.",
      finishedAt: now,
      updatedAt: now,
    });
  }

  /** Whether an account is a team's Ops engineer rather than a person. */
  isServiceUser(userId: string): Promise<boolean> {
    return this.store.users.isService(userId);
  }

  /** An alert of this team, or null. */
  async alertOf(teamId: string, alertId: string) {
    const alert = await this.store.ops.alerts.findById(alertId);
    return alert && alert.teamId === teamId ? alert : null;
  }

  /** A job started by talking is named by the person's first words. */
  async renameRequest(jobId: string, request: string): Promise<void> {
    await this.store.ops.jobs.update(jobId, {
      request: request.slice(0, 4000),
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * A person says more in a conversation. One that had ended opens again, in the same place:
   * a follow-up ("now send the same by email") belongs with what it follows. Its old plan
   * is let go, so any new change needs a new plan and a new approval.
   */
  async addPersonMessage(user: User, teamId: string, jobId: string, text: string): Promise<void> {
    await this.access.requireTeamRole(user, teamId, "editor");
    await this.requirePerson(user);
    const job = await this.jobOf(teamId, jobId);
    if (FINAL.has(job.stage as OpsStage)) {
      await this.store.ops.jobs.update(job.id, {
        stage: "survey",
        outcome: null,
        finishedAt: null,
        planHash: null,
        planApprovedBy: null,
        planApprovedAt: null,
        updatedAt: new Date().toISOString(),
      });
    }
    await this.message(job.id, "person", user.id, text.slice(0, 4000));
  }

  /** A note from Zelyq itself in a job: an error, a limit reached. */
  async systemNote(jobId: string, text: string): Promise<void> {
    await this.message(jobId, "system", null, text.slice(0, 4000));
  }

  /** What the engineer says to the person in the job. */
  async say(jobId: string, text: string): Promise<void> {
    const job = await this.store.ops.jobs.findById(jobId);
    if (!job) throw ZelyqError.notFound("Job", jobId);
    await this.message(job.id, "ops", null, text.slice(0, 8000));
  }

  async addTokens(jobId: string, tokensIn: number, tokensOut: number): Promise<void> {
    const job = await this.store.ops.jobs.findById(jobId);
    if (!job) return;
    await this.store.ops.jobs.update(job.id, {
      tokensIn: job.tokensIn + tokensIn,
      tokensOut: job.tokensOut + tokensOut,
    });
  }

  // ------------------------------------------------------- outside agents

  /** The list, for the gateway: outside agents get the same hands (072 §2.1). */
  get actionList(): ActionList {
    return this.actions;
  }

  /**
   * One action for someone who is not Ops: an outside agent looking (`user` is
   * the person it works for), or a person carrying out an agent's request they
   * approved. Never anything that changes Ops's own limits; never on a frozen
   * environment. A change is proven the same way as Ops's own.
   */
  async performFor(
    user: User,
    teamId: string,
    name: string,
    rawInputs: unknown,
    options: {
      changesAllowed: boolean;
      /** An outside agent: what it was given on the Agents page decides its reach, not Ops → Access. */
      agent?: AgentReach;
    },
  ): Promise<{ outcome: ActionOutcome; proof: ProofResult | null }> {
    const action = this.actions.get(name);
    if (!action) throw ZelyqError.badRequest(`There is no action called ${name}.`);
    const parsed = action.input.safeParse(rawInputs ?? {});
    if (!parsed.success) {
      throw ZelyqError.badRequest(
        `Inputs: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(inputs)"} ${issue.message}`).join("; ")}`,
      );
    }
    const inputs = parsed.data as Record<string, unknown>;
    const risk = riskOf(action, inputs);
    if (risk === "own-limits") {
      throw new ZelyqError("forbidden", "Only a person changes Ops's own limits, on the Ops page.");
    }
    if (risk !== "read" && !options.changesAllowed && action.onlyTellsTheAsker !== true) {
      throw new ZelyqError(
        "forbidden",
        "This changes something: it waits for a person's approval.",
      );
    }
    // An outside agent reaches what it was given on the Agents page; anyone else here, what Ops was.
    const scope = options.agent
      ? await agentScope(this.store, teamId, options.agent)
      : await this.accessList.scopeFor(teamId);
    const ctx: ActionContext = {
      teamId,
      user,
      jobId: null,
      person: (await this.store.users.isService(user.id)) ? null : user.id,
      services: { store: scopedStore(this.store, scope), ...this.services },
      scope,
      seesSubject: () => visibleSubjects(this.store, scope, teamId),
      created: async (kind, id) => {
        scope.add(kind, id, "manage");
        // What an agent makes is not thereby given to Ops.
        if (!options.agent) await this.accessList.grantCreated(teamId, kind, id, user.id);
      },
      approval: null,
      grantRun: async () => undefined,
      say: async () => undefined,
    };
    const blocked = await this.noAccess(ctx, action, inputs, risk);
    if (blocked) throw new ZelyqError("forbidden", blocked);
    const environment = action.environment ? await action.environment(ctx, inputs) : null;
    if (environment?.frozen && risk !== "read") {
      throw ZelyqError.badRequest(`${environment.name} is frozen; nothing changes there now.`);
    }
    // The checks lessons switched on hold for every engineer, Zelyq's or an outside one. A
    // person approved this change, which answers a check that asks; a block still stops it.
    if (risk !== "read") {
      const check = await this.memory.preCheck(ctx, action, inputs, environment);
      if (!check.ok && check.verdict !== "ask") {
        throw ZelyqError.badRequest(
          `A check from what Ops learned stopped this: ${check.reasons.join(" ")}`,
        );
      }
    }
    const outcome = await action.run(ctx, inputs);
    let proof: ProofResult | null = null;
    if (risk !== "read" && outcome.ok && action.prove) {
      proof = await action.prove(ctx, inputs, outcome).catch((error: Error) => ({
        kind: "error",
        target: name,
        ok: false,
        detail: error.message,
      }));
    }
    if (risk !== "read") {
      await this.access.recordChange(user, {
        teamId,
        action: "ops.acted",
        detail: {
          action: name,
          by: action.onlyTellsTheAsker
            ? "an outside agent, telling the person it works for"
            : "an outside agent's approved request",
          summary: outcome.summary.slice(0, 300),
        },
      });
    }
    return { outcome, proof };
  }

  // --------------------------------------------------------------- pipelines

  /** A run started for an approved plan step: its protected deploy is not asked a second time. */
  async grantRun(input: {
    jobId: string;
    stepId: string | null;
    runId: string;
    environmentId: string;
    approvedBy: string | null;
  }): Promise<void> {
    await this.store.ops.grants.create({ ...input, createdAt: new Date().toISOString() });
  }

  /** The engine's question before asking an admin about a protected deploy. */
  async preApproved(run: PipelineRunRow, environmentId: string): Promise<boolean> {
    const grant = await this.store.ops.grants.findByRun(run.id);
    if (grant === null || grant.environmentId !== environmentId) return false;
    return approvalStands(this.store, grant.jobId, grant.createdAt);
  }

  // ----------------------------------------------------------------- helpers

  private async requirePerson(user: User): Promise<void> {
    if (await this.store.users.isService(user.id)) {
      throw new ZelyqError("forbidden", "Ops cannot approve or ask for its own work.");
    }
  }

  private async jobOf(teamId: string, jobId: string): Promise<OpsJobRow> {
    const job = await this.store.ops.jobs.findById(jobId);
    if (!job || job.teamId !== teamId) throw ZelyqError.notFound("Job", jobId);
    return job;
  }

  /** A job the engineer may still work on. */
  private async liveJob(jobId: string): Promise<OpsJobRow> {
    const job = await this.store.ops.jobs.findById(jobId);
    if (!job) throw ZelyqError.notFound("Job", jobId);
    if (FINAL.has(job.stage as OpsStage)) {
      throw ZelyqError.badRequest(`This job is ${job.stage}; start a new one for more work.`);
    }
    return job;
  }

  private async engineerOf(teamId: string): Promise<OpsEngineerRow> {
    const engineer = await this.engineers.find(teamId);
    if (!engineer) throw new ZelyqError("forbidden", "Ops is not set up in this team.");
    return engineer;
  }

  /** What Ops reads first about its own reach (076), and which of its notes it may read. */
  async reachOf(
    teamId: string,
  ): Promise<{ summary: string; seesSubject: (subject: string) => boolean }> {
    const scope = await this.accessList.scopeFor(teamId);
    const store = scopedStore(this.store, scope);
    return {
      summary: await accessSummary(store, scope, teamId),
      seesSubject: await visibleSubjects(this.store, scope, teamId),
    };
  }

  /** What this would reach that Ops was not given, in words; null when it has all of it. */
  private async noAccess(
    ctx: ActionContext,
    action: OpsAction,
    inputs: Record<string, unknown>,
    risk: OpsRisk,
  ): Promise<string | null> {
    const missing = await missingAccess(
      this.store,
      ctx.scope,
      await touchesOf(ctx, action, inputs, risk),
    );
    return missing
      ? `${missing} Tell the person exactly that, and stop there: do not look for a way around it.`
      : null;
  }

  private async context(
    engineer: OpsEngineerRow,
    jobId: string | null,
    approval: ActionContext["approval"] = null,
  ): Promise<ActionContext> {
    const scope = await this.accessList.scopeFor(engineer.teamId);
    return {
      teamId: engineer.teamId,
      user: await this.engineers.account(engineer),
      jobId,
      // Ops sees the team only through what it was given: by construction, not by remembering.
      services: { store: scopedStore(this.store, scope), ...this.services },
      scope,
      person: null,
      seesSubject: () => visibleSubjects(this.store, scope, engineer.teamId),
      created: async (kind, id) => {
        scope.add(kind, id, "manage");
        await this.accessList.grantCreated(engineer.teamId, kind, id, approval?.approvedBy ?? null);
      },
      approval,
      grantRun: async (runId, environmentId) => {
        if (!jobId || !approval) return;
        await this.grantRun({
          jobId,
          stepId: approval.stepId,
          runId,
          environmentId,
          approvedBy: approval.approvedBy,
        });
      },
      say: async (text) => {
        if (jobId) await this.message(jobId, "ops", null, text);
      },
    };
  }

  /** Admin when any step touches a protected environment or cannot be undone; else editor. */
  private async approverRole(job: OpsJobRow, steps: OpsPlanStepRow[]): Promise<Role> {
    const engineer = await this.engineerOf(job.teamId);
    const ctx = await this.context(engineer, job.id);
    for (const step of steps) {
      if (step.risk === "always-ask") return "admin";
      const action = this.actions.get(step.action);
      const environment = action?.environment
        ? await action.environment(ctx, JSON.parse(step.inputs) as Record<string, unknown>)
        : null;
      // A live site is approved by an admin, like a protected environment.
      if (environment?.protected || environment?.public) return "admin";
    }
    return "editor";
  }

  private async message(
    jobId: string,
    role: OpsMessage["role"],
    userId: string | null,
    text: string,
  ): Promise<void> {
    await this.store.ops.messages.create({
      id: newId("opsMessage"),
      jobId,
      role,
      userId,
      // A password typed in the chat is never kept, and Ops never sees it.
      text: role === "person" ? hidePasswords(text).text : text,
      createdAt: new Date().toISOString(),
    });
  }

  private summary(row: OpsJobRow): OpsJobSummary {
    return {
      id: row.id,
      kind: row.kind as OpsJobKind,
      request: row.request,
      stage: row.stage as OpsStage,
      source: row.source,
      askedBy: row.askedBy,
      outcome: row.outcome,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
      tokens: row.tokensIn + row.tokensOut,
    };
  }

  /** The job as a person reads it. `viewer` null: as the engineer sees it. */
  private async detail(viewer: User | null, row: OpsJobRow): Promise<OpsJobDetail> {
    const [steps, proofs, messages] = await Promise.all([
      this.store.ops.steps.listForJob(row.id),
      this.store.ops.proofs.listForJob(row.id),
      this.store.ops.messages.listForJob(row.id),
    ]);
    const engineer = await this.engineers.find(row.teamId);
    const ctx = engineer ? await this.context(engineer, row.id) : null;
    const names = new Map<string, string>();
    for (const id of new Set(
      messages.map((message) => message.userId).filter(Boolean) as string[],
    )) {
      const person = await this.store.users.findById(id);
      if (person) names.set(id, person.name);
    }
    const presented: OpsPlanStep[] = [];
    for (const step of steps) {
      const proof = [...proofs].reverse().find((candidate) => candidate.stepId === step.id) ?? null;
      let needsApproval = false;
      if (step.status === "planned" && ctx && engineer) {
        const action = this.actions.get(step.action);
        const inputs = JSON.parse(step.inputs) as Record<string, unknown>;
        const environment: OpsEnvironmentRef | null = action?.environment
          ? await action.environment(ctx, inputs)
          : null;
        needsApproval =
          decide({
            actor: "ops",
            paused: false,
            risk: step.risk as OpsRisk,
            environment,
            alreadyTried: false,
            inApprovedPlan: row.planApprovedAt !== null,
            confirmed: step.confirmedAt !== null,
            freeUse: action?.freeUse === true,
            // Only whether a person still has to say yes: a step Ops cannot reach shows when it is tried.
            noAccess: null,
          }).verdict === "ask";
      }
      presented.push({
        id: step.id,
        position: step.position,
        action: step.action,
        words: step.words,
        risk: step.risk as OpsRisk,
        undo: step.undo,
        needsApproval,
        status: step.status as OpsStepStatus,
        result: step.result,
        proof: proof
          ? {
              kind: proof.kind,
              target: proof.target,
              ok: proof.ok,
              detail: proof.detail,
              at: proof.createdAt,
            }
          : null,
      });
    }
    let canApprove = false;
    let approveBlockedBy: string | null = null;
    if (viewer && row.stage === "approve") {
      const needed = await this.approverRole(row, steps);
      const role = await this.store.teams.roleOf(row.teamId, viewer.id);
      canApprove = role !== null && roleAtLeast(role, needed);
      if (!canApprove) {
        approveBlockedBy =
          needed === "admin"
            ? "This plan touches a protected environment or cannot be undone: a team admin approves it."
            : "An editor or admin approves this plan.";
      }
    }
    const live = this.liveState(row.id);
    const trail = trailOf(row.activity);
    return {
      ...this.summary(row),
      steps: presented,
      planHash: row.planHash,
      planApprovedBy: row.planApprovedBy
        ? (names.get(row.planApprovedBy) ??
          (await this.store.users.findById(row.planApprovedBy))?.name ??
          null)
        : null,
      planApprovedAt: row.planApprovedAt,
      canApprove,
      approveBlockedBy,
      working: live.working,
      // What Ops looked at and did, kept with the job: any answer can be traced to what it saw.
      activity: trail.map((entry) => entry.text),
      trail,
      now: live.working ? (live.now ?? null) : null,
      messages: messages.map((message) => ({
        id: message.id,
        role: message.role as OpsMessage["role"],
        author:
          message.role === "ops"
            ? "Ops"
            : message.userId
              ? (names.get(message.userId) ?? null)
              : null,
        text: message.text,
        at: message.createdAt,
      })),
    };
  }
}

function refused(rule: number, reason: string): PerformResult {
  return { verdict: { verdict: "refuse", rule, reason }, outcome: null, proof: null, step: null };
}
