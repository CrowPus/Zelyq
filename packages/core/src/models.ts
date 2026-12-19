import { z } from "zod";

// ---------------------------------------------------------------------------
// Project
// ---------------------------------------------------------------------------

export const projectStatusSchema = z.enum([
  "creating", // template is being scaffolded
  "ready", // idle, files on disk
  "building", // an agent turn is in flight
  "error", // last operation failed; see statusMessage
  "archived",
]);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

/**
 * Who may open a project's preview. `public`: anyone with its address.
 * `team`: only people signed in to Zelyq who are members of its team; knowing
 * the address is not enough.
 */
export const previewAccessSchema = z.enum(["public", "team"]);
export type PreviewAccess = z.infer<typeof previewAccessSchema>;

export const projectSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  name: z.string().min(1).max(120),
  slug: z.string(),
  description: z.string().max(2000).nullable(),
  template: z.string(),
  status: projectStatusSchema,
  statusMessage: z.string().nullable(),
  /** Whether this project's agent may generate images. Off until someone
   *  turns it on — generating spends money against the instance's image key. */
  imageGenerationEnabled: z.boolean().default(false),
  /** Permission for this project's agent to generate video. Separate from the
   *  image permission: a clip costs far more than a picture. */
  videoGenerationEnabled: z.boolean().default(false),
  /** The model this app's chat uses — picked in the chat, kept for everyone
   *  on every device. Null means the team default. */
  modelProvider: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  /** Who may open its preview; absent means public, as for every app made before. */
  previewAccess: previewAccessSchema.optional(),
  /** When the picture on the app's card was taken; null when there is none
   *  yet. Only the app list carries it. */
  thumbnailAt: z.string().datetime().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Project = z.infer<typeof projectSchema>;

/**
 * `http://` and `https://` only. `ssh://` and `git@` are refused because they
 * need a key on the runtime, and a key that can clone can usually also push.
 * `file://` is refused because the runtime's filesystem holds every other
 * project — a local path is a way to read somebody else's work.
 *
 * `http://` is allowed on purpose: an internal git server on a private network
 * is exactly the deployment this product is for. It is the caller's network to
 * judge.
 *
 * Shared by `createProjectSchema` (clone) and `pushToRemoteSchema` (push) —
 * the same address shape either direction.
 */
const gitUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//.test(value), {
    message: "Only http:// and https:// repository URLs are supported",
  });

/**
 * Used for one operation and never stored — nothing at rest is nothing to
 * leak, nothing to rotate, nothing for another user of a shared instance to
 * borrow. The cost is pasting it again next time. Shared by
 * `createProjectSchema` (clone) and `pushToRemoteSchema` (push).
 */
const gitTokenSchema = z.string().min(1).max(500);

/**
 * The other way to give a git command a token: the name of a secret in the
 * project's team Vault. The server reads it after the same check a project
 * variable gets, so the value never reaches the browser and nobody pastes it
 * twice. Wins over `gitToken` when both are sent.
 */
const gitTokenVaultSchema = z.string().min(1).max(200);

export const createProjectSchema = z.object({
  /** Omitted means the caller's default team. */
  teamId: z.string().optional(),
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  template: z.string().default("vite-react"),
  /** Clone this repository instead of scaffolding a template. */
  gitUrl: gitUrlSchema.optional(),
  gitToken: gitTokenSchema.optional(),
  /** The name of a team Vault secret holding the token: read on the server, never sent back. */
  gitTokenVault: gitTokenVaultSchema.optional(),
  /** Optional first instruction — the project is created, then this is sent to the agent. */
  prompt: z.string().max(20_000).optional(),
});
export type CreateProjectInput = z.infer<typeof createProjectSchema>;

/**
 * `gitUrl` is only needed the first time a project with no remote yet is
 * pushed — `git remote add origin` then push, the other
 * direction of the same job clone already does. Once a remote exists, later
 * pushes need only `gitToken`, if the repository is private.
 */
export const pushToRemoteSchema = z.object({
  gitUrl: gitUrlSchema.optional(),
  gitToken: gitTokenSchema.optional(),
  gitTokenVault: gitTokenVaultSchema.optional(),
});
export type PushToRemoteInput = z.infer<typeof pushToRemoteSchema>;

/**
 * What a project's git actually looks like right now — the whole state one
 * screen needs, so the UI never has to infer it from whether an action failed.
 *
 * Read with no network access at all: every field comes from the repository on
 * disk. `ahead`/`behind` are therefore only as current as the last fetch, and
 * `fetchedAt` is included precisely so that can be said out loud rather than
 * presented as live truth.
 */
export const gitStatusSchema = z.object({
  /** False for a project that has never had a turn or a push. */
  repository: z.boolean(),
  /** Null on a detached HEAD, which `detached` then explains. */
  branch: z.string().nullable(),
  detached: z.boolean(),
  /** Commits on the current branch. 0 means a repository with no history yet. */
  commits: z.number().int().nonnegative(),
  /**
   * Zelyq manages exactly one remote and always calls it `origin` — see
   * `setGitRemoteSchema`. Credentials are stripped before this leaves the
   * server.
   */
  remote: z.string().nullable(),
  /** e.g. `origin/main`. Null until the branch has been pushed once. */
  upstream: z.string().nullable(),
  /** Commits the local branch has that the upstream does not, and vice versa. */
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  /** When `origin` was last fetched. Null if never. */
  fetchedAt: z.string().datetime().nullable(),
  /** Uncommitted changes in the working tree. */
  dirty: z.boolean(),
  /** Paths git considers unmerged. Non-empty means a pull needs finishing. */
  conflicts: z.array(z.string()),
  /** A merge, rebase or cherry-pick that was started and not finished. */
  inProgress: z.enum(["merge", "rebase", "cherry-pick"]).nullable(),
});
export type GitStatus = z.infer<typeof gitStatusSchema>;

/**
 * Setting where a project pushes to.
 *
 * `replace` exists because silently repointing a project at a different
 * repository is how work goes missing: someone pastes a new address, the push
 * succeeds, and it went somewhere they were not looking. Without it, an
 * attempt to change an existing remote is refused and the current one is
 * reported back, so the caller can ask first.
 */
export const setGitRemoteSchema = z.object({
  gitUrl: gitUrlSchema,
  replace: z.boolean().default(false),
});
export type SetGitRemoteInput = z.infer<typeof setGitRemoteSchema>;

export const gitFetchSchema = z.object({
  gitToken: gitTokenSchema.optional(),
  gitTokenVault: gitTokenVaultSchema.optional(),
});
export type GitFetchInput = z.infer<typeof gitFetchSchema>;

/**
 * Bringing a collaborator's commits in.
 *
 * `ff-only` is the default because it is the one strategy that cannot invent a
 * merge nobody asked for: it either applies cleanly on top or refuses. The
 * other two are only reachable by asking for them, which is the point — a
 * diverged history is a decision, not something to paper over.
 *
 * `onConflict` defaults to `abort`: a half-merged working tree is the worst
 * possible state to hand back to an agent that is about to edit files in it.
 * `keep` is for someone who intends to resolve it themselves.
 */
export const gitPullSchema = z.object({
  gitToken: gitTokenSchema.optional(),
  gitTokenVault: gitTokenVaultSchema.optional(),
  strategy: z.enum(["ff-only", "rebase", "merge"]).default("ff-only"),
  onConflict: z.enum(["abort", "keep"]).default("abort"),
});
export type GitPullInput = z.infer<typeof gitPullSchema>;

export const gitBranchSchema = z.object({
  /** Refused if it is not a name git will accept. */
  name: z.string().min(1).max(200),
  /** Create it if it does not exist yet. */
  create: z.boolean().default(true),
});
export type GitBranchInput = z.infer<typeof gitBranchSchema>;

/**
 * Opening a pull request, for the collaboration case where pushing straight to
 * the shared branch is the wrong move.
 *
 * GitHub only, and deliberately explicit about that rather than pretending:
 * every host has its own API, and a wrong guess would fail after the branch
 * had already been pushed. For anything else the branch is still pushed and
 * the caller is told to open it themselves.
 */
export const createPullRequestSchema = z.object({
  title: z.string().min(1).max(250),
  body: z.string().max(20_000).optional(),
  /** Defaults to a generated `zelyq/...` name based on the title. */
  branch: z.string().max(200).optional(),
  /** Defaults to the repository's own default branch. */
  base: z.string().max(200).optional(),
  gitToken: gitTokenSchema,
});
export type CreatePullRequestInput = z.infer<typeof createPullRequestSchema>;

/** What the browser sends to open one: the same, with the token pasted, named
 * from Vault, or neither when the team's GitHub reaches the repository. The
 * route resolves it into `CreatePullRequestInput` and refuses plainly when it
 * finds no token at all. */
export const createPullRequestRequestSchema = createPullRequestSchema.extend({
  gitToken: gitTokenSchema.optional(),
  gitTokenVault: gitTokenVaultSchema.optional(),
});
export type CreatePullRequestRequest = z.infer<typeof createPullRequestRequestSchema>;

/** What opening one produced — a real PR, or the next best thing. */
export const pullRequestResultSchema = z.object({
  /** The branch that was pushed. */
  branch: z.string(),
  base: z.string(),
  /** Null when the host is not GitHub, or the token could not open one. */
  url: z.string().nullable(),
  /** Set when `url` is null: where the caller can open it by hand. */
  compareUrl: z.string().nullable(),
  /** True when the pull request already existed and was reused. */
  existing: z.boolean(),
});
export type PullRequestResult = z.infer<typeof pullRequestResultSchema>;

export const updateProjectSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  /** Permission for this project's agent to generate images. Any member of the
   *  team may set it: they can already spend model tokens and run code through
   *  the agent, so images are the same kind of decision. */
  imageGenerationEnabled: z.boolean().optional(),
  videoGenerationEnabled: z.boolean().optional(),
  /** The app's own model; null for both goes back to the team default. A
   *  provider without a key here is ignored at send time, not refused now. */
  modelProvider: z.string().min(1).max(64).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  previewAccess: previewAccessSchema.optional(),
});
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

export const messageRoleSchema = z.enum(["user", "assistant", "system"]);
export type MessageRole = z.infer<typeof messageRoleSchema>;

/**
 * A picture a step took for the person to see (a screenshot of the preview at some width). On
 * the way from the agent it carries the image (`data`); the server stores it and keeps only its
 * `id`, an attachment of the app, so the chat history stays small.
 */
export const toolShotSchema = z.object({
  /** Stored: the attachment holding the image. */
  id: z.string().optional(),
  /** The screen it was taken at; the chat words it ("Phone · 375 px") in the person's language. */
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** The page, when not the home page ("/cart"). */
  path: z.string().optional(),
  /** Where a check stopped, not how the page looks when all is well. */
  failed: z.boolean().optional(),
  /** In transit only. */
  mimeType: z.string().optional(),
  data: z.string().optional(),
});
export type ToolShot = z.infer<typeof toolShotSchema>;

export const toolCallSchema = z.object({
  id: z.string(),
  name: z.string(),
  // zod 4 requires both key and value types; the one-argument form is gone.
  input: z.record(z.string(), z.unknown()),
  /** Populated once the tool has run. */
  result: z.string().optional(),
  isError: z.boolean().optional(),
  durationMs: z.number().optional(),
  /** When it started (ISO): with `durationMs`, how long a turn worked. */
  startedAt: z.string().optional(),
  /** Pictures it took for the person, shown in the chat. */
  shots: z.array(toolShotSchema).optional(),
});
export type ToolCall = z.infer<typeof toolCallSchema>;

/**
 * Tool-input fields that carry whole-file contents. Persisted verbatim in a
 * message's `toolCalls`, `write_file` + `edit_file` inputs are ~68% of every
 * tool-call byte in the database, and each one duplicates what is
 * on disk and re-readable with `read_file`. `stripHeavyToolInputs` replaces
 * them with a marker before a message is stored, so a session rebuilt from
 * history — after a server restart, or for a subagent — does not recarry them.
 *
 * The transcript UI never renders these (it shows `input.path` and `result`),
 * so nothing user-facing is lost. Small values are kept as-is: a one-line edit
 * is still worth seeing inline, and the saving is all in the large ones.
 */
const HEAVY_TOOL_INPUT_FIELDS: Record<string, readonly string[]> = {
  write_file: ["content"],
  edit_file: ["old_text", "new_text"],
};

/**
 * The text older Zelyq versions put in place of a stripped field. Weak models
 * copied it back as the new value: on one instance, 86 `write_file` calls
 * replaced real files with this single line (Sept–Oct 2026). It is no longer
 * written; it stays exported so the file tools can refuse it and so history
 * stored before the change is still recognised.
 */
export const OMITTED_TOOL_INPUT_MARKER = "[omitted from history — on disk, use read_file]";

/** True when `text` contains the legacy placeholder (any version of its wording). */
export function containsOmittedMarker(text: string): boolean {
  return text.includes("[omitted from history");
}

/** A heavy field longer than this is replaced; shorter ones stay inline. */
const HEAVY_TOOL_INPUT_KEEP = 200;

/**
 * The note left beside a stripped field. The field itself is removed, so a
 * model that imitates the stripped call produces one with the field missing
 * — which the tool's schema rejects — instead of one whose value is a
 * placeholder that would be written to disk as the file's contents.
 */
export const OMITTED_NOTE_SUFFIX = "_omitted";

export function stripHeavyToolInputs(calls: ToolCall[]): ToolCall[] {
  return calls.map((call) => {
    const heavy = HEAVY_TOOL_INPUT_FIELDS[call.name];
    if (!heavy) return call;
    let changed = false;
    const input: Record<string, unknown> = { ...call.input };
    for (const field of heavy) {
      const value = input[field];
      if (typeof value === "string" && value.length > HEAVY_TOOL_INPUT_KEEP) {
        delete input[field];
        input[`${field}${OMITTED_NOTE_SUFFIX}`] =
          `${value.length} characters, not kept in history. The file on disk is current; read_file to see it.`;
        changed = true;
      }
    }
    return changed ? { ...call, input } : call;
  });
}

/**
 * What a message's attachment refers to — never the bytes themselves. The
 * browser fetches those separately when it actually needs to render one;
 * a transcript that always carried them inline would make every history
 * load pay for every image ever attached, whether shown or not.
 */
export const attachmentRefSchema = z.object({
  id: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
});
export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

export const messageSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  role: messageRoleSchema,
  content: z.string(),
  /** Summarised reasoning, when the model returns it. */
  thinking: z.string().nullable().optional(),
  toolCalls: z.array(toolCallSchema).default([]),
  attachments: z.array(attachmentRefSchema).default([]),
  /**
   * What the composer's `/` menu named on this message — skills, specialists,
   * plugin tools. Display only: it records what was pointed at, the `content`
   * field still holds exactly what was typed. `null` when nothing was named.
   */
  mentions: z
    .object({
      skills: z.array(z.string()).default([]),
      agents: z.array(z.string()).default([]),
      plugins: z.array(z.string()).default([]),
    })
    .nullable()
    .optional(),
  /**
   * The project as it stood immediately before this turn, so it can be undone.
   * Null on user messages and on turns taken before snapshots were automatic.
   */
  snapshotId: z.string().nullable().optional(),
  /**
   * Usage for THIS turn — not a session running total. Before the R1 fix these
   * held a cumulative figure, which is why `usageSchema: 0` rows must be
   * excluded from any baseline.
   */
  tokensIn: z.number().int().nonnegative().default(0),
  tokensOut: z.number().int().nonnegative().default(0),
  /**
   * Prompt tokens served from / written to the provider's cache this turn
   * (~0.1x and ~1.25x of the input price). Optional rather than defaulted: a
   * message built client-side, or one from a provider that reports no cache
   * figures, genuinely has no value here, and a `0` would be a claim.
   */
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheCreationTokens: z.number().int().nonnegative().optional(),
  /** 0 = pre-R1 cumulative figures, unusable. 1 = per-turn, trustworthy. */
  usageSchema: z.number().int().nonnegative().optional(),
  createdAt: z.string().datetime(),
});
export type Message = z.infer<typeof messageSchema>;

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/**
 * Model vendors Zelyq can drive. The agent's registry is the source of truth.
 *
 * `custom` is not a vendor: it is any endpoint speaking the OpenAI dialect at a
 * base URL the operator supplies — Ollama, vLLM, LM Studio, an in-house
 * gateway. It is the option that lets a team keep its code on its own network.
 */
export const providerIdSchema = z.enum([
  "anthropic",
  "google",
  "openai",
  "xai",
  "deepseek",
  "mistral",
  "groq",
  "openrouter",
  "custom",
]);
export type ProviderId = z.infer<typeof providerIdSchema>;

export const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof effortSchema>;

/**
 * One entry in a provider's model picker. Shared by every curated catalog —
 * `openai-models.ts` and `anthropic-models.ts` both build on it — so the
 * chat picker and Settings render any provider's list the same way.
 */
export const modelOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
  group: z.enum(["recommended", "previous", "legacy"]).optional(),
  tier: z.enum(["strong", "standard", "cheap"]).optional(),
});
export type ModelOption = z.infer<typeof modelOptionSchema>;

/**
 * The real model ID for what a person typed in a model field. People type the
 * name they see ("GPT-6 Astra", "gpt-6 astra") rather than the ID
 * ("gpt-6-astra"), and the provider refuses anything but the ID, so every
 * message on that setting failed. A known ID, alias or label, matched without
 * regard to case or to spaces versus dashes, becomes its ID; anything else is
 * returned trimmed and unchanged, since a custom or brand-new model must
 * still be usable.
 */
export function canonicalModelId(
  typed: string,
  models: ReadonlyArray<{ value: string; label?: string; aliases?: readonly string[] }>,
): string {
  const trimmed = typed.trim();
  if (!trimmed) return trimmed;
  const key = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-");
  const wanted = key(trimmed);
  // An exact ID or dated alias is already what the provider takes: unchanged.
  for (const model of models) {
    if (model.value === trimmed || model.aliases?.includes(trimmed)) return trimmed;
  }
  for (const model of models) {
    const names = [model.value, ...(model.aliases ?? []), ...(model.label ? [model.label] : [])];
    if (names.some((name) => key(name) === wanted)) return model.value;
  }
  return trimmed;
}

export const sessionStatusSchema = z.enum(["idle", "running", "closed", "error"]);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const sessionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  status: sessionStatusSchema,
  provider: providerIdSchema,
  model: z.string(),
  effort: effortSchema,
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Session = z.infer<typeof sessionSchema>;

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export const fileEntrySchema = z.object({
  path: z.string(),
  name: z.string(),
  type: z.enum(["file", "directory"]),
  size: z.number().int().nonnegative().optional(),
  modifiedAt: z.string().datetime().optional(),
});
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const fileTreeSchema = z.object({
  projectId: z.string(),
  entries: z.array(fileEntrySchema),
});
export type FileTree = z.infer<typeof fileTreeSchema>;

export const fileContentSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
  truncated: z.boolean().default(false),
});
export type FileContent = z.infer<typeof fileContentSchema>;

export const writeFileSchema = z.object({
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
});
export type WriteFileInput = z.infer<typeof writeFileSchema>;

/**
 * Largest single file the code view's upload takes. It travels as the request
 * body itself, not as base64 inside JSON, so it is bounded by this rather than
 * by the API's 16 MiB JSON limit — sized to the clips Video Studio makes, so a
 * hero video can be dropped straight into an app.
 */
export const maxProjectUploadBytes = 200 * 1024 * 1024;

/**
 * Copying something from the person's own Studio library into a project — a
 * server-side copy, so nothing travels through the browser and no upload limit
 * applies. Images are stored as PNG and videos as MP4, so the path keeps that
 * extension: a renamed extension would only make the file lie about itself.
 */
export const placeStudioMediaSchema = z
  .object({
    kind: z.enum(["image", "video"]),
    id: z.string().regex(/^(img|vid)_[a-f0-9]{32}$/),
    path: z.string().min(1).max(500),
  })
  .strict()
  .refine((input) => (input.kind === "image" ? /^img_/ : /^vid_/).test(input.id), {
    message: "That id is not this kind of Studio item.",
    path: ["id"],
  })
  .refine((input) => (input.kind === "image" ? /\.png$/i : /\.mp4$/i).test(input.path), {
    message: "Keep the file's own extension: .png for an image, .mp4 for a video.",
    path: ["path"],
  });
export type PlaceStudioMediaInput = z.infer<typeof placeStudioMediaSchema>;

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

export const previewStatusSchema = z.enum(["stopped", "starting", "running", "crashed"]);
export type PreviewState = z.infer<typeof previewStatusSchema>;

export const previewSchema = z.object({
  projectId: z.string(),
  status: previewStatusSchema,
  url: z.string().nullable(),
  port: z.number().int().nullable(),
  pid: z.number().int().nullable(),
  startedAt: z.string().datetime().nullable(),
  lastError: z.string().nullable(),
  services: z
    .array(
      z.object({ id: z.string(), status: previewStatusSchema, lastError: z.string().nullable() }),
    )
    .optional(),
});
export type Preview = z.infer<typeof previewSchema>;

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export const snapshotSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  label: z.string(),
  fileCount: z.number().int().nonnegative(),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

/**
 * Project- and team-level actions. Instance-wide actions (settings, account
 * deletion) are deliberately not here yet —
 * a separate read surface, scoped to instance admins rather than a team.
 */
export const auditActionSchema = z.enum([
  "project.created",
  "project.updated",
  "project.backend.updated",
  "project.backend.disconnected",
  "vault.secret.created",
  "vault.secret.updated",
  "vault.secret.deleted",
  "vault.secret.revealed",
  "vault.secret.rolled_back",
  "vault.imported",
  "vault.secret.fetched",
  "vault.secret.written_by_key",
  "vault.key.created",
  "vault.key.rotated",
  "vault.key.revoked",
  "store.kit_changed",
  "store.kit_approved",
  "store.apple_key_added",
  "store.play_account_added",
  "store.upload_key_made",
  "store.demo_password_set",
  "project.variable.created",
  "project.variable.updated",
  "project.variable.deleted",
  "project.variable.revealed",
  "project.variable.rolled_back",
  "project.variables_imported",
  "project.variables_migrated",
  "settings.credential_source_changed",
  "settings.github_app_created",
  "settings.github_app_removed",
  "team.github_connected",
  "team.github_disconnected",
  "team.service_connected",
  "team.service_disconnected",
  "service.action_run",
  "team.github_repository_created",
  "pipeline.created",
  "pipeline.updated",
  "pipeline.deleted",
  "pipeline.run_started",
  "pipeline.run_cancelled",
  "pipeline.store_build_sent",
  "pipeline.trigger_added",
  "pipeline.trigger_removed",
  "pipeline.repo_linked",
  "pipeline.repo_pulled",
  "pipeline.repo_unlinked",
  "pipeline.trigger_changed",
  "pipeline.plugin_installed",
  "pipeline.plugin_removed",
  "pipeline.run_approved",
  "pipeline.run_rejected",
  "environment.created",
  "environment.updated",
  "environment.deleted",
  "deploy.rolled_back",
  "deploy.promoted",
  "app.restarted",
  "app.stopped",
  "app.started",
  "app.address_set",
  "app.removed",
  "app.web_server_set_up",
  "runner.added",
  "runner.updated",
  "runner.removed",
  "runner.host_key_confirmed",
  "runner.agent_registered",
  "ssh_key.created",
  "ssh_key.rotated",
  "agent.created",
  "agent.updated",
  "agent.key_rotated",
  "agent.revoked",
  "agent.deleted",
  "agent.files_changed",
  "agent.command_run",
  "agent.committed",
  "agent.pipeline_changed",
  "agent.proposed",
  "agent.connector_signed_in",
  "agent.proposal_approved",
  "agent.proposal_declined",
  "ops.set_up",
  "ops.updated",
  "ops.access_changed",
  "ops.job_started",
  "ops.plan_approved",
  "ops.plan_rejected",
  "ops.step_confirmed",
  "ops.acted",
  "ops.job_finished",
  "ops.job_stopped",
  "project.deleted",
  "project.pushed",
  "project.git_remote_set",
  "project.git_fetched",
  "project.git_pulled",
  "project.git_branch_switched",
  "project.pull_request_opened",
  "file.written",
  "file.deleted",
  "snapshot.created",
  "snapshot.restored",
  "team.member_added",
  "team.member_invited",
  "team.invite_withdrawn",
  "team.member_role_changed",
  "team.member_removed",
  "team.settings_changed",
  "team.plan_changed",
  /** A paused team brought back by its owner. */
  "team.resumed",
  /** A team admin let support look inside the team's apps for a while. */
  "support.access_given",
  "support.access_withdrawn",
  /** Support looked inside an app, with the team's permission. */
  "support.looked",
  "admin_key.created",
  "admin_key.revoked",
  /** A change made through the admin API; `detail.method`, `detail.path`, `detail.key`. */
  "admin_api.call",
  "project.space_freed",
  "provider.connected",
  "provider.disconnected",
  "provider.resource_linked",
  "provider.resource_unlinked",
  "provider.resource_provisioned",
  "provider.resource_deleted",
  "provider.auth_configured",
  "provider.migration_applied",
  "provider.function_deployed",
  /** An outside tool registered with the team, changed, or removed (detail.name). */
  "oauth_app.created",
  "oauth_app.updated",
  "oauth_app.deleted",
  /** Its client secret or events secret was replaced. */
  "oauth_app.secret_reset",
  /** Its website was proven and it was made public, or private again. */
  "oauth_app.visibility_changed",
  /** A person let an outside tool act on the team (detail.app, detail.scopes). */
  "oauth_app.authorized",
  "oauth_app.revoked",
]);
export type AuditAction = z.infer<typeof auditActionSchema>;

export const auditLogEntrySchema = z.object({
  id: z.string(),
  teamId: z.string().nullable(),
  projectId: z.string().nullable(),
  userId: z.string().nullable(),
  /**
   * Snapshotted at write time, not joined from `users` on read — so the log
   * still says who did something after that account no longer exists.
   */
  actorName: z.string(),
  actorEmail: z.string(),
  action: auditActionSchema,
  /** Never a secret value — a path, a role, which fields changed. */
  detail: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
});
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

// ---------------------------------------------------------------------------
// Skill uploads
// ---------------------------------------------------------------------------

export const uploadSkillFileSchema = z.object({
  /** Relative to the skill's own root — "SKILL.md", "references/detail.md". */
  path: z.string().min(1),
  /** Base64. */
  data: z.string(),
});

export const uploadSkillSchema = z.object({
  files: z.array(uploadSkillFileSchema).min(1),
});
export type UploadSkillInput = z.infer<typeof uploadSkillSchema>;

/**
 * An API key as pasted, without the wrapping a copy often brings along:
 * spaces, line breaks, and straight or curly quotes. A curly quote reached
 * OpenAI inside the Authorization header and failed the request with "Cannot
 * convert argument to a ByteString". Keys never start or end with these.
 */
export function cleanApiKey(key: string): string {
  // A loop, not a regex: a trailing-run pattern is slow on a long crafted input.
  const wrapping = (char: string | undefined) =>
    char !== undefined && /[\s"'`\u2018\u2019\u201C\u201D]/.test(char);
  let start = 0;
  let end = key.length;
  while (start < end && wrapping(key[start])) start++;
  while (end > start && wrapping(key[end - 1])) end--;
  return key.slice(start, end);
}
