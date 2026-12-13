import { z } from "zod";

/**
 * Ops: the team's DevOps engineer. These are the shapes the server, the
 * engineer's own session and the Ops page share. The rules about what Ops may
 * do live in the server (`services/ops/`), never here: a type cannot enforce
 * anything.
 */

/** How much Ops may do on an environment without a person. */
export const OPS_TRUST_LEVELS = ["advise", "ask", "trusted", "oncall"] as const;

/**
 * What can be given to Ops (076). Nothing given, nothing reachable: Ops does
 * not see, list, watch or touch anything a team admin has not assigned.
 */
export const OPS_ACCESS_KINDS = [
  "environment",
  "machine",
  "pipeline",
  "project",
  "vault",
  /** A service the team connected (Linear, Sentry, Cloudflare…), by its id. */
  "service",
  /** A mobile app's listings on the App Store and Google Play, by the app's id. */
  "store",
] as const;
export type OpsAccessKind = (typeof OPS_ACCESS_KINDS)[number];
/** "see": look, report, advise. "manage": change it too, within its trust level and the gate. */
export const OPS_ACCESS_LEVELS = ["see", "manage"] as const;
export type OpsAccessLevel = (typeof OPS_ACCESS_LEVELS)[number];
/** Apps' code and the team's secret names are only ever looked at: Ops never changes them. */
export const OPS_SEE_ONLY_KINDS: readonly OpsAccessKind[] = ["project", "vault"];

export const opsAccessChangeSchema = z
  .object({
    kind: z.enum(OPS_ACCESS_KINDS),
    /** The thing's id; "team" for the team's secret names. */
    resourceId: z.string().min(1).max(100),
    /** null: take it away. */
    level: z.enum(OPS_ACCESS_LEVELS).nullable(),
    /** Environments only, with "manage": how much Ops may do there alone. */
    trust: z.enum(["ask", "trusted", "oncall"]).optional(),
  })
  .strict();
export type OpsAccessChange = z.infer<typeof opsAccessChangeSchema>;

export interface OpsAccessItem {
  kind: OpsAccessKind;
  id: string;
  name: string;
  /** A second line: the machine an environment is on, a machine's address. */
  detail: string | null;
  level: OpsAccessLevel | null;
  /** Environments: the trust level, used when the level is "manage". */
  trust: OpsTrust | null;
  protected: boolean;
  frozen: boolean;
}
export type OpsTrust = (typeof OPS_TRUST_LEVELS)[number];

export const OPS_TRUST_WORDS: Record<OpsTrust, { label: string; description: string }> = {
  advise: {
    label: "Advise only",
    description: "Ops plans and explains; a person does everything.",
  },
  ask: {
    label: "Ask first",
    description:
      "Ops works alone only on test environments; it asks before changing anything protected or serving a live site (one with a domain).",
  },
  trusted: {
    label: "Trusted",
    description: "Ops ships tested changes alone, here too. Risky actions still ask.",
  },
  oncall: {
    label: "On call",
    description: "Trusted, and Ops may restore service alone during an incident.",
  },
};

/**
 * The fixed stages of every job, the habits of a senior engineer. Only the
 * server moves a job forward.
 */
export const OPS_STAGES = [
  "survey",
  "plan",
  "approve",
  "act",
  "record",
  "done",
  "failed",
  "stopped",
] as const;
export type OpsStage = (typeof OPS_STAGES)[number];

export const OPS_JOB_KINDS = [
  "question",
  "launch",
  "ship",
  "domain",
  "secrets",
  "incident",
  /** A mobile app goes to the App Store or Google Play, or an update does. */
  "store",
  "other",
] as const;
export type OpsJobKind = (typeof OPS_JOB_KINDS)[number];

/**
 * How dangerous an action is.
 * - read: looks only.
 * - change: changes something; trust level and the plan decide.
 * - always-ask: cannot be undone (delete data, remove a machine, point a domain,
 *   rotate a secret, pay for a server): a person confirms each one.
 * - own-limits: changes what Ops itself may do: only a person, ever.
 */
export type OpsRisk = "read" | "change" | "always-ask" | "own-limits";

export type OpsStepStatus =
  | "planned"
  | "running"
  | "done"
  | "failed"
  | "skipped"
  | "not_verified"
  /** Failed or unproven, then a later plan took its place: kept in the record, no longer owed. */
  | "replaced";

export interface OpsEngineer {
  teamId: string;
  name: string;
  paused: boolean;
  pausedAt: string | null;
  monthlyTokenCap: number | null;
  tokensThisMonth: number;
  timeZone: string;
}

export interface OpsPlanStep {
  id: string;
  position: number;
  action: string;
  /** What a person reads: written by the server from the action and its inputs. */
  words: string;
  risk: OpsRisk;
  undo: string | null;
  /** Whether this step waits for a person's yes before it can run. */
  needsApproval: boolean;
  status: OpsStepStatus;
  result: string | null;
  proof: OpsProof | null;
}

export interface OpsProof {
  kind: string;
  target: string;
  ok: boolean;
  detail: string | null;
  at: string;
}

export interface OpsMessage {
  id: string;
  role: "person" | "ops" | "system";
  author: string | null;
  text: string;
  at: string;
}

export interface OpsJobSummary {
  id: string;
  kind: OpsJobKind;
  request: string;
  stage: OpsStage;
  source: string;
  askedBy: string | null;
  outcome: string | null;
  createdAt: string;
  finishedAt: string | null;
  tokens: number;
}

export interface OpsJobDetail extends OpsJobSummary {
  steps: OpsPlanStep[];
  /** Changes when the plan changes: what an approval is bound to. */
  planHash: string | null;
  planApprovedBy: string | null;
  planApprovedAt: string | null;
  /** Whether the person reading may approve this plan now, and if not why. */
  canApprove: boolean;
  approveBlockedBy: string | null;
  messages: OpsMessage[];
  /** Ops is thinking or acting on this job right now. */
  working: boolean;
  /** What it has been doing in this turn, newest last: "Looked at the app Shop". */
  activity: string[];
  /** The same, with when, what kind, whether it worked and how long it took (the chat's trail). */
  trail: OpsTrailEntry[];
  /** While working: since when, and the action running now (none: it is thinking). */
  now: { since: string; action: { text: string; since: string } | null } | null;
}

export type OpsTrailKind = "look" | "plan" | "change" | "finish" | "note";

/** One thing Ops looked at or did, as the conversation shows it. */
export interface OpsTrailEntry {
  /** When it started (none: kept before times were). */
  at: string | null;
  text: string;
  kind: OpsTrailKind;
  /** Whether it worked (none: not known). */
  ok: boolean | null;
  /** How long it took, in milliseconds. */
  ms: number | null;
}

/** Talking to Ops: a new job, or more in an existing one. */
export const opsTalkSchema = z
  .object({
    text: z.string().trim().min(1, "Say something.").max(4000),
    jobId: z.string().min(1).optional(),
    /** Said aloud rather than typed: shown the same, kept as text. */
    spoken: z.boolean().optional(),
  })
  .strict();
export type OpsTalkInput = z.input<typeof opsTalkSchema>;

export const opsJobInputSchema = z
  .object({
    request: z.string().trim().min(1, "Say what you need.").max(4000),
    kind: z.enum(OPS_JOB_KINDS).optional(),
  })
  .strict();
export type OpsJobInput = z.input<typeof opsJobInputSchema>;

export const opsPlanDecisionSchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    /** The plan the person saw: approval is refused if it changed since. */
    planHash: z.string().min(1),
    comment: z.string().trim().max(1000).optional(),
    /**
     * Steps that cannot be undone, confirmed together with the approval (an admin only): the
     * person does not have to come back for each one.
     */
    confirm: z.array(z.string().min(1).max(100)).max(50).optional(),
  })
  .strict();

/** One step as the engineer proposes it: an action and its exact inputs. */
export const opsPlanStepInputSchema = z
  .object({
    action: z.string().min(1).max(100),
    inputs: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export const opsPlanInputSchema = z
  .object({ steps: z.array(opsPlanStepInputSchema).min(1).max(40) })
  .strict();
export type OpsPlanInput = z.input<typeof opsPlanInputSchema>;

export const opsEngineerUpdateSchema = z
  .object({
    paused: z.boolean().optional(),
    monthlyTokenCap: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    timeZone: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

// ------------------------------------------------------------------ watch (Phase 2)

export const OPS_CHECK_KINDS = [
  "address",
  "speed",
  "app",
  "machine",
  "certificate",
  "domain",
  "pipeline",
  /** A mobile app's state at the App Store and Google Play: review, rejection, release. */
  "store",
] as const;
export type OpsCheckKind = (typeof OPS_CHECK_KINDS)[number];
export type OpsCheckState = "ok" | "failing" | "unknown";

export interface OpsCheckView {
  id: string;
  kind: OpsCheckKind;
  title: string;
  target: string;
  enabled: boolean;
  state: OpsCheckState;
  lastDetail: string | null;
  lastCheckedAt: string | null;
  /** The app's usual answer time, in ms (address and speed checks). */
  normalMs: number | null;
  /** Share of passing results over the last 30 days, 0–100; null before any. */
  uptime30d: number | null;
}

export interface OpsAlertView {
  id: string;
  severity: "urgent" | "warning";
  title: string;
  detail: string | null;
  openedAt: string;
  closedAt: string | null;
  closedHow: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  silencedUntil: string | null;
  escalation: number;
}

/** One app as the status view shows it: its light, uptime and checks. */
export interface OpsStatusApp {
  app: string;
  environment: string;
  url: string | null;
  /** green: all well; amber: slow or a warning; red: down; grey: not known yet. */
  light: "green" | "amber" | "red" | "grey";
  uptime30d: number | null;
  normalMs: number | null;
  checks: OpsCheckView[];
}

export interface OpsStatusView {
  apps: OpsStatusApp[];
  machines: OpsCheckView[];
  other: OpsCheckView[];
  open: OpsAlertView[];
  recent: OpsAlertView[];
  /** False until a second place (the outside watcher) also watches. */
  watchedFromTwoPlaces: boolean;
}

// ------------------------------------------------------------ channels (075 Step 2)

/** Where the watch and Ops can reach a person or the team. */
export type OpsChannelKind = "telegram" | "slack" | "discord";
/** Where a person can be told: email, or their own linked chat. */
export type OpsPersonalChannel = "email" | "telegram" | "slack";
/** What is being told: each person chooses where each kind goes. */
export type OpsNotifyAudience = "urgent" | "warning" | "approval" | "weekly";

export interface OpsNotifyPrefs {
  urgent: OpsPersonalChannel[];
  warning: OpsPersonalChannel[];
  approval: OpsPersonalChannel[];
  weekly: OpsPersonalChannel[];
  /** Quiet hours, "HH:MM" in the person's time zone; urgent alerts still go. */
  quietFrom: string | null;
  quietTo: string | null;
  timeZone: string;
}

export const DEFAULT_NOTIFY_PREFS: OpsNotifyPrefs = {
  urgent: ["email", "telegram", "slack"],
  warning: ["email", "telegram", "slack"],
  approval: ["email", "telegram", "slack"],
  weekly: ["email"],
  quietFrom: null,
  quietTo: null,
  timeZone: "UTC",
};

export interface OpsChannelLinkView {
  id: string;
  kind: OpsChannelKind;
  userId: string;
  userName: string;
  label: string | null;
  createdAt: string;
}

export interface OpsChannelView {
  kind: OpsChannelKind;
  /** The bot's name, the workspace and channel, the Discord channel. */
  name: string;
  status: "ok" | "failing";
  lastError: string | null;
  teamChat: string | null;
  /**
   * What the team's shared place hears (the Discord channel, a Slack channel).
   * Null when the service has no shared place (Telegram, Slack without a channel).
   */
  teamAudiences: OpsTeamAudience[] | null;
  updatedAt: string;
}

/** What a team's shared channel can hear: alerts, which concern everyone. */
export const OPS_TEAM_AUDIENCES = ["urgent", "warning"] as const;
export type OpsTeamAudience = (typeof OPS_TEAM_AUDIENCES)[number];

export interface OpsChannelsView {
  channels: OpsChannelView[];
  /** Linked chats: everyone's for an admin, one's own otherwise. */
  links: OpsChannelLinkView[];
  prefs: OpsNotifyPrefs;
  canManage: boolean;
  /** Who is looking: their own links among an admin's list. */
  me: string;
}

export interface OpsLinkStart {
  kind: OpsChannelKind;
  /** Telegram: open this and press Start. */
  url: string | null;
  /** The code itself (Telegram: the fallback, "/start CODE"). Slack: sent to the person's DMs instead. */
  code: string | null;
  expiresAt: string;
  /** What to do, in plain words. */
  words: string;
}
