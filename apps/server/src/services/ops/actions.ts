import { createHash } from "node:crypto";
import type { OpsRisk, OpsTrust, User } from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { RuntimeDriver } from "@zelyq/runtime";
import type { z } from "zod";
import type { ConnectedServices } from "../connected-services.js";
import type { DeployService } from "../deploy.js";
import type { MailService } from "../mail.js";
import type { RunnerService } from "../pipelines/runners.js";
import type { PipelineService } from "../pipelines/service.js";
import type { PipelineTriggerService } from "../pipelines/triggers.js";
import type { StoreService } from "../stores/service.js";
import type { VaultService } from "../vault.js";
import type { OpsScope, OpsTouch } from "./access.js";
import type { ChannelService } from "./channels.js";
import type { OpsMemory } from "./memory.js";

/**
 * The one set of hands (072 §2.1). Every thing Ops can do is an action here:
 * a name, an input shape, how risky it is, the plain words a person reads in
 * a plan, and how the server proves it worked. Ops never holds a service
 * directly; it only ever has this list, and every call goes through the gate.
 *
 * What is NOT here is the point: no action reads a secret value, opens a shell
 * on a machine, or changes what Ops itself may do.
 */

/** An environment as the gate sees it. */
export interface OpsEnvironmentRef {
  id: string;
  name: string;
  frozen: boolean;
  frozenReason: string | null;
  protected: boolean;
  /** It serves a real address people use (it has a domain): a live site, whatever its flag says. */
  public: boolean;
  trust: OpsTrust;
}

/** What an action may use. Grows as actions are added; never a raw shell. */
export interface OpsServices {
  store: Store;
  deploys: DeployService;
  pipelines: PipelineService;
  triggers: PipelineTriggerService;
  runners: RunnerService;
  vault: VaultService;
  runtime: RuntimeDriver;
  memory: OpsMemory;
  /** Each person's own chats (Telegram, Slack), for a message they asked for. */
  channels: ChannelService;
  /** Email (Settings → Email), for a message a person asked for there. */
  mail: MailService;
  /** The GitHub and Supabase the team connected with a click (never a token). */
  connected: ConnectedServices;
  /** The App Store and Google Play: each app's store kit and every store step. */
  stores: StoreService;
}

export interface ActionContext {
  teamId: string;
  /** Who it is done as: the team's Ops account, or the person carrying out an approved request. */
  user: User;
  jobId: string | null;
  services: OpsServices;
  /** When this runs as a step of a plan a person approved: that step, and who approved it. */
  approval: { stepId: string; approvedBy: string | null } | null;
  /** Records that a pipeline run belongs to the approved step, so its protected deploy is not asked twice. */
  grantRun(runId: string, environmentId: string): Promise<void>;
  /** Tells the person in this job something (a secret to add, a DNS record to make). */
  say(text: string): Promise<void>;
  /** What Ops has been given (076). `services.store` already shows only this. */
  scope: OpsScope;
  /** The person this work is for when there is no job (an outside agent's): message_me tells them. */
  person: string | null;
  /** Which operations sheets Ops may read (076): none about a thing it was not given. */
  seesSubject(): Promise<(subject: string) => boolean>;
  /** Something Ops just made under an approved plan becomes its own to manage. */
  created(kind: "environment" | "pipeline", id: string): Promise<void>;
}

export interface ActionOutcome {
  ok: boolean;
  /** One line a person can read. */
  summary: string;
  data?: unknown;
}

/** The server's own check that a change worked: never chosen by the model. */
export interface ProofResult {
  kind: string;
  target: string;
  ok: boolean;
  detail: string | null;
}

export interface OpsAction<I extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  /** For the engineer and for outside agents. */
  description: string;
  input: z.ZodType<I>;
  risk: OpsRisk | ((inputs: I) => OpsRisk);
  /** The environment it touches, for trust and freeze; null when none. */
  environment?: (ctx: ActionContext, inputs: I) => Promise<OpsEnvironmentRef | null>;
  /**
   * A change that touches no environment (writing a note, a pipeline from
   * building blocks) may run without a plan. Default: it needs an approved plan.
   */
  freeUse?: boolean;
  /**
   * What it reaches beyond the names in its inputs (environment, machine,
   * pipeline are found by themselves; see `touchesOf`). Checked before it
   * runs: anything not given to Ops, and it does not run.
   */
  touches?: (ctx: ActionContext, inputs: I) => Promise<OpsTouch[]>;
  /**
   * It changes nothing anywhere: it only tells the person who asked (message_me).
   * An outside agent may do it without a request waiting for approval.
   */
  onlyTellsTheAsker?: boolean;
  /**
   * What it depends on beyond its inputs (a store kit, a key a person keeps in Vault), as a short
   * fingerprint. A failed attempt may be tried again with the same inputs once this changed: the
   * thing it failed on is different now (a person fixed a password, the kit was corrected).
   */
  dependsOn?: (ctx: ActionContext, inputs: I) => Promise<string>;
  /** What a person reads in a plan, from the exact inputs. */
  words: (inputs: I) => string;
  /** How to undo it, in plain words; null when there is nothing to undo. */
  undo?: (inputs: I) => string | null;
  run: (ctx: ActionContext, inputs: I) => Promise<ActionOutcome>;
  /** Every change should have one; without it a step can only be "not verified". */
  prove?: (ctx: ActionContext, inputs: I, outcome: ActionOutcome) => Promise<ProofResult>;
}

export function riskOf<I extends Record<string, unknown>>(
  action: OpsAction<I>,
  inputs: I,
): OpsRisk {
  return typeof action.risk === "function" ? action.risk(inputs) : action.risk;
}

/**
 * Everything an action reaches, by name: the environment, machine and
 * pipeline named in its inputs, at "see" for a look and "manage" for a
 * change, and whatever else the action says it reaches.
 */
export async function touchesOf(
  ctx: ActionContext,
  action: OpsAction,
  inputs: Record<string, unknown>,
  risk: OpsRisk,
): Promise<OpsTouch[]> {
  const need = risk === "read" ? "see" : "manage";
  const touches: OpsTouch[] = [];
  for (const kind of ["environment", "machine", "pipeline"] as const) {
    const name = inputs[kind];
    if (typeof name === "string" && name.trim()) touches.push({ kind, name, need });
  }
  if (action.touches) touches.push(...(await action.touches(ctx, inputs)));
  return touches;
}

/** The same inputs always give the same hash, whatever order their keys were written in. */
export function inputsHash(action: string, inputs: unknown): string {
  return createHash("sha256")
    .update(`${action}\n${stableJson(inputs)}`)
    .digest("hex")
    .slice(0, 32);
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The environment of a team, by name, as the gate sees it; null when there is none. */
export async function environmentByName(
  ctx: ActionContext,
  name: unknown,
): Promise<OpsEnvironmentRef | null> {
  if (typeof name !== "string" || !name) return null;
  const row = await ctx.services.store.deploy.environments.findByName(ctx.teamId, name);
  return row ? environmentRef(row, await servesLiveSite(ctx.services.store, row)) : null;
}

/**
 * Whether an environment serves a site people use: it has a domain, an app on
 * it has its own domain, or something live there answers at a real name (not
 * a bare address and port, as a test copy does).
 */
export async function servesLiveSite(
  store: ActionContext["services"]["store"],
  row: { id: string; domain?: string | null },
): Promise<boolean> {
  if (row.domain) return true;
  if ((await store.deploy.apps.listFor([row.id])).some((app) => app.domain)) return true;
  return (await store.deploy.deployments.live([row.id])).some((deployment) => {
    if (!deployment.url) return false;
    try {
      const host = new URL(deployment.url).hostname;
      return !/^[\d.]+$/.test(host) && !host.includes(":") && host !== "localhost";
    } catch {
      return false;
    }
  });
}

export function environmentRef(
  row: {
    id: string;
    name: string;
    frozen: boolean;
    frozenReason: string | null;
    protected: boolean;
    opsTrust: string;
    domain?: string | null;
  },
  live = false,
): OpsEnvironmentRef {
  return {
    id: row.id,
    name: row.name,
    frozen: row.frozen,
    frozenReason: row.frozenReason,
    protected: row.protected,
    public: live || Boolean(row.domain),
    trust: (["advise", "ask", "trusted", "oncall"].includes(row.opsTrust)
      ? row.opsTrust
      : "ask") as OpsTrust,
  };
}

/** The list Ops works with, by name. */
export class ActionList {
  private readonly byName = new Map<string, OpsAction>();

  constructor(actions: OpsAction[]) {
    for (const action of actions) {
      if (this.byName.has(action.name))
        throw new Error(`Two Ops actions are called ${action.name}.`);
      this.byName.set(action.name, action);
    }
  }

  get(name: string): OpsAction | null {
    return this.byName.get(name) ?? null;
  }

  all(): OpsAction[] {
    return [...this.byName.values()];
  }
}
