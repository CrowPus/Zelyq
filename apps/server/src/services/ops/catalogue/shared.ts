import type { DeployEnvironmentRow, RunnerRow, Store } from "@zelyq/db";
import { z } from "zod";
import { guardedRequest } from "../../net-guard.js";
import type { ActionContext, ProofResult } from "../actions.js";

export const nameField = (what: string) => z.string().trim().min(1, `Name the ${what}.`).max(100);

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A team's machine (SSH runner) by name. */
export async function machineByName(ctx: ActionContext, name: string): Promise<RunnerRow> {
  const row = await ctx.services.store.pipelines.runners.findByName(ctx.teamId, name);
  if (!row)
    throw new Error(`There is no machine called ${name}. list_machines shows the team's machines.`);
  return row;
}

/** A team's environment by name, or a plain error the engineer can act on. */
export async function environmentRow(
  ctx: ActionContext,
  name: string,
): Promise<DeployEnvironmentRow> {
  const row = await ctx.services.store.deploy.environments.findByName(ctx.teamId, name);
  if (!row) {
    throw new Error(`There is no environment called ${name}. list_environments shows them.`);
  }
  return row;
}

/** The app's live deployment in an environment, or null. */
export async function liveDeployment(
  ctx: ActionContext,
  environment: DeployEnvironmentRow,
  app: string,
) {
  return (
    (await ctx.services.store.deploy.deployments.live([environment.id])).find(
      (row) => row.app === app,
    ) ?? null
  );
}

/**
 * The server's own proof that an app is up: its live deployment, its
 * container running, and its address answering its health path. The target
 * comes from the deployment itself, never from the engineer. Only the status
 * is kept, never what the page said.
 */
export async function proveDeployment(
  ctx: ActionContext,
  environmentName: string,
  app: string,
  /** On a new domain, how long to wait for its certificate: TLS errors until then are not a failure. */
  certificateWaitMs = 0,
): Promise<ProofResult> {
  const target = `${app} on ${environmentName}`;
  const environment = await ctx.services.store.deploy.environments.findByName(
    ctx.teamId,
    environmentName,
  );
  if (!environment)
    return { kind: "app_answers", target, ok: false, detail: "No such environment." };
  const live = await liveDeployment(ctx, environment, app);
  if (!live) return { kind: "app_answers", target, ok: false, detail: "Nothing is live there." };
  const status = await ctx.services.deploys
    .appStatus(ctx.user, ctx.teamId, environment.id, app, null)
    .catch(() => null);
  if (status && status.state !== "running") {
    return { kind: "app_answers", target, ok: false, detail: `The app is ${status.state}.` };
  }
  if (!live.url) {
    return {
      kind: "app_running",
      target,
      ok: status?.state === "running",
      detail: `#${live.number} is running (no address to open).`,
    };
  }
  const address = new URL(live.healthPath || "/", live.url).toString();
  const until = Date.now() + certificateWaitMs;
  try {
    const ask = () =>
      guardedRequest(address, { level: "deployment", timeoutMs: 15_000, maxBytes: 0 });
    let answer: Awaited<ReturnType<typeof ask>>;
    for (;;) {
      try {
        answer = await ask();
        break;
      } catch (error) {
        // The proxy gets a certificate for a new domain on its first visits: that takes a minute.
        const tls = /EPROTO|SSL|TLS|certificate|ECONNRESET|alert/i.test((error as Error).message);
        if (!tls || Date.now() >= until) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
    }
    const ok = answer.status >= 200 && answer.status < 400;
    return {
      kind: "app_answers",
      target: address,
      ok,
      detail: `#${live.number} answered ${answer.status} in ${answer.ms} ms.`,
    };
  } catch (error) {
    return { kind: "app_answers", target: address, ok: false, detail: (error as Error).message };
  }
}

/** Waits until a check says done, or time runs out. */
export async function waitUntil<T>(
  check: () => Promise<T | null>,
  timeoutMs: number,
  everyMs = 2000,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > deadline) return null;
    await sleep(everyMs);
  }
}

/**
 * Whether an approval Ops carries still stands: the job is still acting on
 * the plan it was given under, and Ops is not paused. Pausing Ops, stopping
 * the job or replacing its plan withdraws it at once, even for a run already
 * started.
 */
export async function approvalStands(
  store: Store,
  jobId: string | null,
  /** When the approval was put to use (the run started): a plan approved later is another plan. */
  usedAt: string,
): Promise<boolean> {
  if (!jobId) return false;
  const job = await store.ops.jobs.findById(jobId);
  // The plan it came from is still the approved one: replacing the plan withdraws it.
  if (!job || job.stage !== "act" || !job.planApprovedAt || job.planApprovedAt > usedAt) {
    return false;
  }
  const engineer = await store.ops.engineers.findByTeam(job.teamId);
  return Boolean(engineer && !engineer.paused);
}
