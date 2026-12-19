import {
  customType,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * A yes/no column. The repositories are written once against this schema and
 * also run on PostgreSQL (see client.ts), so it must hand each driver a real
 * boolean: Drizzle's own `integer({ mode: "boolean" })` sends 1 and 0, and
 * PostgreSQL stores a 1 sent to a boolean column as **false** — on production
 * every "on" (a runner, a trigger, a protected environment…) was saved as off.
 * libsql turns the boolean into 1/0 itself; reading takes either form.
 */
const flag = customType<{ data: boolean; driverData: boolean | number | bigint | string }>({
  dataType() {
    return "integer";
  },
  toDriver(value) {
    return Boolean(value);
  },
  fromDriver(value) {
    return (
      value === true ||
      value === 1 ||
      value === 1n ||
      value === "1" ||
      value === "t" ||
      value === "true"
    );
  },
});

/**
 * The canonical schema. `pg.ts` mirrors it column for column, and a test
 * asserts the two stay identical — see `test/schema-parity.test.ts`.
 *
 * Two deliberate choices keep the dialects interchangeable:
 *   - timestamps are ISO-8601 strings, not native date types;
 *   - structured values are JSON in a text column.
 * Both cost a little query expressiveness and buy exact parity between a
 * laptop's SQLite file and a production PostgreSQL cluster.
 */

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    /** Stored lowercased; uniqueness must not depend on capitalisation. */
    email: text("email").notNull(),
    name: text("name").notNull(),
    passwordHash: text("password_hash").notNull(),
    /**
     * Instance-wide, distinct from team roles: "admin" may change server
     * settings. The first account to register gets it.
     */
    instanceRole: text("instance_role").notNull().default("member"),
    /** "person", or "service" for a team's Ops engineer: never able to sign in. */
    kind: text("kind").notNull().default("person"),
    /**
     * "active", or "suspended" (by the server's administrator or an account
     * service, through the admin API): a suspended account cannot sign in.
     */
    status: text("status").notNull().default("active"),
    /** Why, in words the person may be shown. */
    statusReason: text("status_reason"),
    /** When the person last signed in or did something (written at most every ten minutes). */
    lastSeenAt: text("last_seen_at"),
    /**
     * Two-factor sign-in with an authenticator app. The secret is encrypted
     * with the server's key; it is set while being set up and only counts once
     * `totpEnabledAt` is set.
     */
    totpSecret: text("totp_secret"),
    totpEnabledAt: text("totp_enabled_at"),
    /** The 30-second step of the last code accepted, so a code works once. */
    totpLastStep: integer("totp_last_step"),
    /** SHA-256 of each unused recovery code, as a JSON array. */
    recoveryCodes: text("recovery_codes"),
    /** The person's language (a BCP 47 tag) and IANA time zone; null: the browser's. */
    locale: text("locale"),
    timeZone: text("time_zone"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    emailIdx: uniqueIndex("users_email_idx").on(table.email),
  }),
);

export const teams = sqliteTable(
  "teams",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    createdAt: text("created_at").notNull(),
    /**
     * "active"; "paused" (unused: the owner resumes it); "read_only" (nothing
     * new can be added or run); "suspended" (nothing at all). Set by the
     * server's administrator or an account service through the admin API.
     */
    status: text("status").notNull().default("active"),
    /** Why, for the record: "unused", "cancelled", "abuse"… */
    statusReason: text("status_reason"),
    /** What the team's members are shown. */
    statusMessage: text("status_message"),
    statusChangedAt: text("status_changed_at"),
    /** When a person last did something in the team (written at most every ten minutes). */
    lastActiveAt: text("last_active_at"),
  },
  (table) => ({
    slugIdx: uniqueIndex("teams_slug_idx").on(table.slug),
  }),
);

/**
 * A team's earlier addresses (its slug before a rename): a link to one still opens the team.
 * An address here is not given to another team while it points somewhere.
 */
export const teamSlugRedirects = sqliteTable(
  "team_slug_redirects",
  {
    slug: text("slug").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    teamIdx: index("team_slug_redirects_team_idx").on(table.teamId),
  }),
);

export const teamMembers = sqliteTable(
  "team_members",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("editor"),
    joinedAt: text("joined_at").notNull(),
  },
  (table) => ({
    membershipIdx: uniqueIndex("team_members_team_user_idx").on(table.teamId, table.userId),
    userIdx: index("team_members_user_id_idx").on(table.userId),
  }),
);

/**
 * Only the SHA-256 of the session token is stored. A leaked database therefore
 * yields no usable sessions.
 */
export const authSessions = sqliteTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: text("expires_at").notNull(),
    createdAt: text("created_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    /** What the person signed in with, shown in their list of signed-in devices. */
    userAgent: text("user_agent"),
    ip: text("ip"),
  },
  (table) => ({
    tokenIdx: uniqueIndex("auth_sessions_token_hash_idx").on(table.tokenHash),
    userIdx: index("auth_sessions_user_id_idx").on(table.userId),
  }),
);

/** A one-time link sent by email: a password reset or a team invitation. */
export const emailLinks = sqliteTable(
  "email_links",
  {
    id: text("id").primaryKey(),
    /** "reset": set a new password. "invite": join a team, creating the account if needed. */
    purpose: text("purpose").notNull(),
    /** Only the hash is kept: a database copy holds no usable link. */
    tokenHash: text("token_hash").notNull(),
    /** Stored lowercased: who the link was sent to. */
    email: text("email").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    teamId: text("team_id").references(() => teams.id, { onDelete: "cascade" }),
    role: text("role"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    tokenIdx: uniqueIndex("email_links_token_hash_idx").on(table.tokenHash),
    emailIdx: index("email_links_email_idx").on(table.email),
    teamIdx: index("email_links_team_id_idx").on(table.teamId),
  }),
);

export const oidcIdentities = sqliteTable(
  "oidc_identities",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    providerSubjectIdx: uniqueIndex("oidc_identities_issuer_subject_idx").on(
      table.issuer,
      table.subject,
    ),
    userIdx: index("oidc_identities_user_id_idx").on(table.userId),
  }),
);

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    /**
     * Empty string means "not yet adopted". Existing databases predate teams,
     * and a NOT NULL column with no default cannot be added to a table that
     * already has rows; the first account to register claims these.
     */
    teamId: text("team_id")
      .notNull()
      .default("")
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description"),
    template: text("template").notNull().default("vite-react"),
    /** Whether this project's agent may generate images. Off until a person
     * turns it on: generating spends real money against the instance's key. */
    imageGenerationEnabled: flag("image_generation_enabled").notNull().default(false),
    /** Whether this project's agent may generate video. Separate from the
     * image permission on purpose: an image costs cents, a clip costs
     * dollars, so one does not imply the other. */
    videoGenerationEnabled: flag("video_generation_enabled").notNull().default(false),
    /** The model this app's chat uses, picked in the chat and kept for
     * everyone on every device. Null means the team default. */
    modelProvider: text("model_provider"),
    model: text("model"),
    /** Who may open its preview: public, or team (signed-in members only). */
    previewAccess: text("preview_access").notNull().default("public"),
    status: text("status").notNull().default("creating"),
    statusMessage: text("status_message"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    slugIdx: index("projects_slug_idx").on(table.slug),
    teamIdx: index("projects_team_id_idx").on(table.teamId),
    updatedIdx: index("projects_updated_at_idx").on(table.updatedAt),
  }),
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("idle"),
    provider: text("provider").notNull().default("anthropic"),
    model: text("model").notNull(),
    effort: text("effort").notNull().default("high"),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    projectIdx: index("sessions_project_id_idx").on(table.projectId),
  }),
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    content: text("content").notNull().default(""),
    thinking: text("thinking"),
    /** JSON-encoded ToolCall[]. */
    toolCalls: text("tool_calls").notNull().default("[]"),
    /** JSON-encoded AttachmentRef[]. */
    attachments: text("attachments").notNull().default("[]"),
    /**
     * JSON `{ skills, agents, plugins }` — what the composer's `/` menu named
     * on this message, for the transcript to show. Null when nothing was named.
     */
    mentions: text("mentions"),
    /**
     * The project as it stood immediately before this turn ran, so the turn can
     * be undone. Null for user messages, and for assistant turns that predate
     * automatic snapshots.
     */
    snapshotId: text("snapshot_id"),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    /**
     * Prompt tokens this turn read from / wrote to the provider's cache. A
     * cache read bills at ~0.1x and a write at ~1.25x, so without these two the
     * stored `tokens_in` cannot be turned into money at all.
     */
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheCreationTokens: integer("cache_creation_tokens").notNull().default(0),
    /**
     * 0 = written before the R1 fix, when `tokens_in` held a session-cumulative
     * running total instead of this turn's usage. Those rows are inflated and
     * must be excluded from any baseline; there is no backfill. 1 = per-turn,
     * trustworthy.
     */
    usageSchema: integer("usage_schema").notNull().default(1),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    sessionIdx: index("messages_session_id_idx").on(table.sessionId),
    createdIdx: index("messages_created_at_idx").on(table.createdAt),
  }),
);

export const snapshots = sqliteTable(
  "snapshots",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    fileCount: integer("file_count").notNull().default(0),
    sizeBytes: integer("size_bytes").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    projectIdx: index("snapshots_project_id_idx").on(table.projectId),
  }),
);

/**
 * Vault: a team's (or the instance's) secrets — one value per name. `value`
 * is `SecretBox` ciphertext, decrypted only for an audited reveal or for the
 * place a reference is resolved, never for a list.
 *
 * `scopeKey` is the team id, or "instance" for Zelyq's own credentials. It
 * exists so one unique index covers both kinds: a nullable `teamId` would
 * not, because SQL treats every NULL as distinct.
 */
export const vaultEntries = sqliteTable(
  "vault_entries",
  {
    id: text("id").primaryKey(),
    scopeKey: text("scope_key").notNull(),
    teamId: text("team_id").references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    value: text("value").notNull(),
    description: text("description"),
    /** Only admins and owners may reveal, change or point anything at it. */
    protected: flag("protected").notNull().default(false),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    /** When Zelyq last read the value to use it (not a person revealing it). */
    lastUsedAt: text("last_used_at"),
  },
  (table) => ({
    nameIdx: uniqueIndex("vault_entries_scope_name_idx").on(table.scopeKey, table.name),
  }),
);

export const vaultEntryVersions = sqliteTable(
  "vault_entry_versions",
  {
    id: text("id").primaryKey(),
    entryId: text("entry_id")
      .notNull()
      .references(() => vaultEntries.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    value: text("value").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    versionIdx: uniqueIndex("vault_entry_versions_entry_version_idx").on(
      table.entryId,
      table.version,
    ),
  }),
);

/**
 * What a coding project's app is given. Each variable is either typed for
 * this project (`source = "direct"`, ciphertext in `value`) or points at an
 * entry in the project's team Vault (`source = "vault"`, by `vaultName`), so
 * a change in Vault reaches every app that uses it.
 */
export const projectVariables = sqliteTable(
  "project_variables",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    source: text("source").notNull(),
    value: text("value"),
    vaultName: text("vault_name"),
    description: text("description"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    nameIdx: uniqueIndex("project_variables_project_name_idx").on(table.projectId, table.name),
    vaultIdx: index("project_variables_vault_name_idx").on(table.vaultName),
  }),
);

/** Every typed value a variable has held. A Vault-sourced variable keeps its
 * history in Vault, so it adds nothing here. */
export const projectVariableVersions = sqliteTable(
  "project_variable_versions",
  {
    id: text("id").primaryKey(),
    variableId: text("variable_id")
      .notNull()
      .references(() => projectVariables.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    value: text("value").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    versionIdx: uniqueIndex("project_variable_versions_variable_version_idx").on(
      table.variableId,
      table.version,
    ),
  }),
);

/**
 * Machine access to a team's Vault from outside Zelyq. The key itself is
 * shown once and never stored — only its SHA-256, which is enough for a
 * 256-bit random token. JSON columns hold string arrays; null means "any".
 */
export const vaultServiceKeys = sqliteTable(
  "vault_service_keys",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    scopes: text("scopes").notNull(),
    namePatterns: text("name_patterns"),
    allowedIps: text("allowed_ips"),
    expiresAt: text("expires_at"),
    revokedAt: text("revoked_at"),
    lastUsedAt: text("last_used_at"),
    lastUsedIp: text("last_used_ip"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    hashIdx: uniqueIndex("vault_service_keys_hash_idx").on(table.keyHash),
    teamIdx: index("vault_service_keys_team_idx").on(table.teamId),
  }),
);

/**
 * Pipelines. A team's SSH key logs into its SSH runners (VMs); pipelines run
 * there or on the local runner. The private key is `SecretBox` ciphertext and
 * is decrypted only to open a connection.
 */
export const teamSshKeys = sqliteTable(
  "team_ssh_keys",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    algorithm: text("algorithm").notNull(),
    publicKey: text("public_key").notNull(),
    privateKey: text("private_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    /** Set on the older key during rotation: it keeps working until then. */
    retiresAt: text("retires_at"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ teamIdx: index("team_ssh_keys_team_idx").on(table.teamId) }),
);

export const runners = sqliteTable(
  "runners",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull().default(22),
    username: text("username").notNull(),
    labels: text("labels").notNull().default("[]"),
    description: text("description"),
    enabled: flag("enabled").notNull().default(true),
    /** Runs at the same time; 0 is automatic, from its processors and memory. */
    maxConcurrent: integer("max_concurrent").notNull().default(1),
    /** What the machine's last test found. */
    cpus: integer("cpus"),
    memoryMb: integer("memory_mb"),
    os: text("os"),
    shells: text("shells").notNull().default("[]"),
    tools: text("tools").notNull().default("[]"),
    /** The machine's host key (base64), pinned when an admin confirms it. */
    hostKey: text("host_key"),
    hostKeyFingerprint: text("host_key_fingerprint"),
    lastTestAt: text("last_test_at"),
    lastTestOk: flag("last_test_ok"),
    lastLatencyMs: integer("last_latency_ms"),
    lastTestMessage: text("last_test_message"),
    acceptedKeyFingerprint: text("accepted_key_fingerprint"),
    /**
     * A runner of kind "agent" connects out to Zelyq itself (nothing open on the machine). Its
     * one-time install code (SHA-256, never the code) until the machine registers its own key,
     * which then sits in hostKey / hostKeyFingerprint.
     */
    agentCodeHash: text("agent_code_hash"),
    agentCodeExpiresAt: text("agent_code_expires_at"),
    /** When an agent was last connected, and the version it said it is. */
    lastSeenAt: text("last_seen_at"),
    agentVersion: text("agent_version"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({ nameIdx: uniqueIndex("runners_team_name_idx").on(table.teamId, table.name) }),
);

export const pipelines = sqliteTable(
  "pipelines",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The saved file; for a file kept in the repository, its last copy from the default branch. */
    source: text("source").notNull(),
    /** Where the file lives in the repository, e.g. .zelyq/pipelines/build.yml; null: only here. */
    repoPath: text("repo_path"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({ nameIdx: uniqueIndex("pipelines_team_name_idx").on(table.teamId, table.name) }),
);

export const pipelineRuns = sqliteTable(
  "pipeline_runs",
  {
    id: text("id").primaryKey(),
    pipelineId: text("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    teamId: text("team_id").notNull(),
    number: integer("number").notNull(),
    status: text("status").notNull(),
    trigger: text("trigger").notNull(),
    triggeredBy: text("triggered_by").references(() => users.id, { onDelete: "set null" }),
    runnerId: text("runner_id").references(() => runners.id, { onDelete: "set null" }),
    runnerName: text("runner_name"),
    /** The pipeline file exactly as it was when the run was created. */
    source: text("source").notNull(),
    /** A git ref to check out instead of the default (a pushed commit). */
    ref: text("ref"),
    /** The branch the run is for (a push's branch), which a cache belongs to. */
    branch: text("branch"),
    /** The pushed commit's message, first line, when the push said it. */
    commitMessage: text("commit_message"),
    /** JSON {number, title, url, base}: the pull/merge request a run is for. */
    pullRequest: text("pull_request"),
    /** JSON: the input values it was started with. */
    inputs: text("inputs").notNull().default("{}"),
    /** The run that started it (another pipeline), if any. */
    upstreamRunId: text("upstream_run_id"),
    /** Re-run from this stage: earlier stages are skipped. */
    fromStage: integer("from_stage"),
    error: text("error"),
    logBytes: integer("log_bytes").notNull().default(0),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (table) => ({
    numberIdx: uniqueIndex("pipeline_runs_pipeline_number_idx").on(table.pipelineId, table.number),
    teamIdx: index("pipeline_runs_team_idx").on(table.teamId, table.createdAt),
    statusIdx: index("pipeline_runs_status_idx").on(table.status),
  }),
);

export const pipelineSteps = sqliteTable(
  "pipeline_steps",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "cascade" }),
    stageIndex: integer("stage_index").notNull(),
    stepIndex: integer("step_index").notNull(),
    stage: text("stage").notNull(),
    name: text("name").notNull(),
    /** run, checkout, setup, cache, docker or approval. */
    kind: text("kind").notNull().default("run"),
    /** Which attempt (above 1 after a retry). */
    attempt: integer("attempt").notNull().default(1),
    /** For a `pipeline` step: the run it started. */
    childRunId: text("child_run_id"),
    /** JSON: values the step wrote to $ZELYQ_OUTPUT. */
    outputs: text("outputs").notNull().default("{}"),
    /** JSON: its test report summary, when it has `tests:`. */
    tests: text("tests"),
    status: text("status").notNull(),
    exitCode: integer("exit_code"),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (table) => ({ runIdx: index("pipeline_steps_run_idx").on(table.runId) }),
);

export const pipelineLogs = sqliteTable(
  "pipeline_logs",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    stepId: text("step_id"),
    stream: text("stream").notNull(),
    text: text("text").notNull(),
    at: text("at").notNull(),
  },
  (table) => ({ seqIdx: uniqueIndex("pipeline_logs_run_seq_idx").on(table.runId, table.seq) }),
);

export const pipelineArtifacts = sqliteTable(
  "pipeline_artifacts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    storagePath: text("storage_path").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ runIdx: index("pipeline_artifacts_run_idx").on(table.runId) }),
);

/**
 * An app a run built for a store (Google Play), and whether it was sent: by the
 * pipeline itself, or later by a person from the run's page (Submit).
 */
export const pipelineStoreBuilds = sqliteTable(
  "pipeline_store_builds",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "cascade" }),
    /** The step that built it (a pipeline_steps row). */
    stepId: text("step_id"),
    /** googleplay. */
    store: text("store").notNull(),
    /** The built file's name, as it is in the run's artifacts. */
    file: text("file").notNull(),
    /** The Android package (or iOS bundle id). */
    appId: text("app_id").notNull(),
    version: text("version").notNull(),
    buildNumber: text("build_number").notNull(),
    /** Where it goes, as the step and eas.json's submit profile said (JSON). */
    plan: text("plan").notNull(),
    /** The Vault name of the store's key the step named; null: none named. */
    keyName: text("key_name"),
    sentAt: text("sent_at"),
    /** Who sent it; null with sentAt: the pipeline itself. */
    sentBy: text("sent_by"),
    /** Where it went (track), the version code the store read, and whether as a draft (JSON). */
    sent: text("sent"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ runIdx: index("pipeline_store_builds_run_idx").on(table.runId) }),
);

/** A named place a team's apps run (staging, production), on one of its runners. */
export const deployEnvironments = sqliteTable(
  "deploy_environments",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    runnerId: text("runner_id").references(() => runners.id, { onDelete: "set null" }),
    address: text("address"),
    /** Apps here are reached at <app>.<domain>, through the machine's Zelyq proxy; null: by port. */
    domain: text("domain"),
    /** auto (Let's Encrypt), internal (the proxy's own certificate) or off (plain HTTP). */
    https: text("https").notNull().default("auto"),
    /** Where the proxy listens on the machine. */
    httpPort: integer("http_port").notNull().default(80),
    httpsPort: integer("https_port").notNull().default(443),
    protected: flag("protected").notNull().default(false),
    frozen: flag("frozen").notNull().default(false),
    frozenReason: text("frozen_reason"),
    /** How much Ops may do here alone: advise, ask, trusted, oncall. */
    opsTrust: text("ops_trust").notNull().default("ask"),
    /** JSON: name → typed value (SecretBox ciphertext) or vault://NAME */
    variables: text("variables").notNull().default("{}"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    nameIdx: uniqueIndex("deploy_environments_team_name_idx").on(table.teamId, table.name),
  }),
);

/** Every deploy and roll back of an app to an environment. */
export const deployments = sqliteTable(
  "deployments",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id").notNull(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => deployEnvironments.id, { onDelete: "cascade" }),
    app: text("app").notNull(),
    number: integer("number").notNull(),
    /** deploying, live, failed, rolled_back, replaced */
    status: text("status").notNull(),
    /** deploy, rollback or promote */
    kind: text("kind").notNull(),
    /** The image on the machine: zelyq-<app>:<number> */
    image: text("image").notNull(),
    /** For a roll back: the deploy whose image it used. */
    rolledBackTo: integer("rolled_back_to"),
    /** For a promote: the deploy in another environment whose image it shipped. */
    promotedFrom: text("promoted_from"),
    runId: text("run_id").references(() => pipelineRuns.id, { onDelete: "set null" }),
    triggeredBy: text("triggered_by").references(() => users.id, { onDelete: "set null" }),
    url: text("url"),
    port: integer("port").notNull(),
    hostPort: integer("host_port").notNull(),
    healthPath: text("health_path").notNull(),
    /** JSON: kept folders, other processes, database update, memory, database (DeployOptions). */
    options: text("options").notNull().default("{}"),
    /** This version ran a database update: rolling back past it may not be safe. */
    changedDatabase: flag("changed_database").notNull().default(false),
    error: text("error"),
    /** What happened, one JSON line per log line ({"s": stream, "t": text}). */
    log: text("log").notNull().default(""),
    createdAt: text("created_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (table) => ({
    numberIdx: uniqueIndex("deployments_env_app_number_idx").on(
      table.environmentId,
      table.app,
      table.number,
    ),
  }),
);

/** An app's own settings in an environment, such as the exact address people use. */
export const deployApps = sqliteTable(
  "deploy_apps",
  {
    id: text("id").primaryKey(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => deployEnvironments.id, { onDelete: "cascade" }),
    app: text("app").notNull(),
    /** The exact name it is reached at (example.com, shop.example.com); null: the usual one. */
    domain: text("domain"),
    /** The app's own database, encrypted: {"kind":"postgres","password":…}; null when it has none. */
    database: text("database"),
    /** www.<domain> sends people to <domain>. */
    www: flag("www").notNull().default(false),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    appIdx: uniqueIndex("deploy_apps_env_app_idx").on(table.environmentId, table.app),
  }),
);

/** A run waiting for a person, kept in the database so a restart does not lose it. */
export const pipelineApprovals = sqliteTable(
  "pipeline_approvals",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "cascade" }),
    stepId: text("step_id")
      .notNull()
      .references(() => pipelineSteps.id, { onDelete: "cascade" }),
    message: text("message").notNull(),
    /** admins or editors */
    approvers: text("approvers").notNull(),
    allowSelf: flag("allow_self").notNull(),
    deadline: text("deadline").notNull(),
    /** null while waiting; approved or rejected */
    decision: text("decision"),
    decidedBy: text("decided_by").references(() => users.id, { onDelete: "set null" }),
    comment: text("comment"),
    createdAt: text("created_at").notNull(),
    decidedAt: text("decided_at"),
  },
  (table) => ({ stepIdx: uniqueIndex("pipeline_approvals_step_idx").on(table.stepId) }),
);

export const pipelineTriggers = sqliteTable(
  "pipeline_triggers",
  {
    id: text("id").primaryKey(),
    pipelineId: text("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    /** JSON: {"branches": [...]} for push, {"cron": "..."} for schedule. */
    config: text("config").notNull(),
    /** Push only: the webhook secret, `SecretBox` ciphertext (needed to check signatures). */
    secret: text("secret"),
    enabled: flag("enabled").notNull().default(true),
    lastFiredAt: text("last_fired_at"),
    /** Push only, JSON (`PipelineTriggerSkip`): the last push or pull request that started no run, and why. */
    lastSkip: text("last_skip"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ pipelineIdx: index("pipeline_triggers_pipeline_idx").on(table.pipelineId) }),
);

/** A pipeline someone starred: shown first in their Pipelines list. */
export const pipelineFavorites = sqliteTable(
  "pipeline_favorites",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pipelineId: text("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    pairIdx: uniqueIndex("pipeline_favorites_user_pipeline_idx").on(table.userId, table.pipelineId),
  }),
);

/** A pipeline plugin a team installed: one exact version, kept on this server. */
export const pipelinePlugins = sqliteTable(
  "pipeline_plugins",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    /** publisher/name, as a pipeline names it. */
    pluginId: text("plugin_id").notNull(),
    version: text("version").notNull(),
    /** JSON: the package's zelyq-plugin.yml, checked. */
    manifest: text("manifest").notNull(),
    /** SHA-256 of the package file; installing the same version again must match it. */
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    installedBy: text("installed_by").references(() => users.id, { onDelete: "set null" }),
    installedAt: text("installed_at").notNull(),
  },
  (table) => ({
    versionIdx: uniqueIndex("pipeline_plugins_team_version_idx").on(
      table.teamId,
      table.pluginId,
      table.version,
    ),
  }),
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    /**
     * No foreign key reference on `teamId`, `projectId`, or `userId` —
     * deliberately, and for the same reason on all three: an audit log that
     * erases an entry (or refuses to insert one) the moment the thing it
     * names is deleted defeats its own purpose. This is not hypothetical —
     * a `project.deleted` entry is written *after* the project row is gone,
     * so a real foreign key here would reject that exact insert outright.
     * Null only for an instance-wide action — none exist at this scope yet.
     */
    teamId: text("team_id"),
    /** Null for a team-membership action, which has no single project. */
    projectId: text("project_id"),
    /** `actorName`/`actorEmail` below are what the log actually displays. */
    userId: text("user_id"),
    actorName: text("actor_name").notNull(),
    actorEmail: text("actor_email").notNull(),
    action: text("action").notNull(),
    /** JSON-encoded, never a secret value. */
    detail: text("detail").notNull().default("{}"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    teamIdx: index("audit_log_team_id_idx").on(table.teamId),
    projectIdx: index("audit_log_project_id_idx").on(table.projectId),
    createdIdx: index("audit_log_created_at_idx").on(table.createdAt),
  }),
);

/**
 * An instance-wide connection to an external backend
 * provider (Supabase, for now), managed from Settings alongside the model
 * API keys. The credential lives in `encryptedBlob`, `SecretBox`-encrypted;
 * it is only ever decrypted inside the server's connection service, never
 * handed to the agent, a tool, or a project runtime.
 */
export const providerConnections = sqliteTable(
  "provider_connections",
  {
    id: text("id").primaryKey(),
    /** `"supabase"` or `"figma"`. */
    provider: text("provider").notNull(),
    /** `"oauth"` | `"pat"`. */
    credentialType: text("credential_type").notNull(),
    /**
     * `SecretBox` ciphertext. For a PAT: the raw token. For OAuth: a JSON
     * `{ access_token, refresh_token }`.
     */
    encryptedBlob: text("encrypted_blob").notNull(),
    /** Space-joined OAuth scopes; empty string for a PAT. */
    grantedScopes: text("granted_scopes").notNull().default(""),
    /** ISO-8601; null for a PAT (does not self-expire). */
    expiresAt: text("expires_at"),
    /** `"active"` | `"expired"` | `"revoked"` | `"orphaned"`. */
    status: text("status").notNull().default("active"),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at"),
    /**
     * The team that owns this connection (Team settings → Integrations): only its
     * admins manage it and only its apps use it. Null: the server's own (Server
     * settings), as before teams could connect their own.
     */
    teamId: text("team_id").references(() => teams.id, { onDelete: "cascade" }),
  },
  (table) => ({
    providerIdx: index("provider_connections_provider_idx").on(table.provider),
    createdByIdx: index("provider_connections_created_by_idx").on(table.createdBy),
    teamIdx: index("provider_connections_team_idx").on(table.teamId),
  }),
);

/**
 * A concrete provider project reachable through a connection. `publishableKey`
 * is the public browser key and is stored in the clear — it ships to browsers
 * anyway. A provider *secret* key is never stored here or anywhere.
 */
export const providerResources = sqliteTable(
  "provider_resources",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => providerConnections.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    projectRef: text("project_ref").notNull(),
    projectUrl: text("project_url").notNull(),
    publishableKey: text("publishable_key").notNull(),
    /** `"development"` | `"staging"` | `"production"`. v1 mutates development only. */
    environment: text("environment").notNull().default("development"),
    region: text("region"),
    displayName: text("display_name").notNull(),
    /** 1 when Zelyq provisioned it — governs whether delete calls the provider. */
    provisionedByZelyq: integer("provisioned_by_zelyq").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    connectionRefIdx: uniqueIndex("provider_resources_connection_ref_idx").on(
      table.connectionId,
      table.projectRef,
    ),
  }),
);

/** One provider resource linked to one Zelyq project (for now: at most one). */
export const projectProviderLinks = sqliteTable(
  "project_provider_links",
  {
    zelyqProjectId: text("zelyq_project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    providerResourceId: text("provider_resource_id")
      .notNull()
      .references(() => providerResources.id, { onDelete: "cascade" }),
    linkedBy: text("linked_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    linkedAt: text("linked_at").notNull(),
  },
  (table) => ({
    resourceIdx: index("project_provider_links_resource_idx").on(table.providerResourceId),
  }),
);

/**
 * An auditable provider action. Like `auditLog`, it carries no foreign keys —
 * a `delete` entry is written after the connection row is gone. `detail` is
 * JSON metadata only: never a token, never SQL with values, never rows.
 */
export const providerOperations = sqliteTable(
  "provider_operations",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id"),
    zelyqProjectId: text("zelyq_project_id"),
    /** `connect` | `provision` | `configure-auth` | `delete` | `link` | `unlink`. */
    action: text("action").notNull(),
    /** `"ok"` | `"error"`. */
    outcome: text("outcome").notNull(),
    detail: text("detail").notNull().default("{}"),
    actorUserId: text("actor_user_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    connectionIdx: index("provider_operations_connection_id_idx").on(table.connectionId),
    createdIdx: index("provider_operations_created_at_idx").on(table.createdAt),
  }),
);

export const imageGenerations = sqliteTable(
  "image_generations",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The team it was made in: Studio shows it only there. Null: made before teams had Studios. */
    teamId: text("team_id").references(() => teams.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    prompt: text("prompt").notNull(),
    provider: text("provider").notNull().default("openai"),
    model: text("model").notNull(),
    size: text("size").notNull(),
    quality: text("quality").notNull(),
    referenceCount: integer("reference_count").notNull().default(0),
    referenceDigest: text("reference_digest").notNull().default(""),
    /** "studio" when a person asked, "agent" when the build agent did. */
    source: text("source").notNull().default("studio"),
    /**
     * Where an agent generation came from. Deliberately NOT a foreign key, and
     * `projectName` is a snapshot rather than a join: a user's library is their
     * own and outlives any project, so deleting a project must not delete their
     * images or erase where they came from.
     */
    projectId: text("project_id").notNull().default(""),
    projectName: text("project_name").notNull().default(""),
    sessionId: text("session_id").notNull().default(""),
    /** JSON {"teamId","name"}: the Vault secret this job's provider key comes
     * from (an outside agent's), instead of the instance's settings. */
    keyRef: text("key_ref"),
    status: text("status").notNull().default("queued"),
    // One outstanding request per user; NULL releases the slot.
    activeOwner: text("active_owner"),
    // Two instance-wide worker slots, protected by a unique index.
    workerSlot: integer("worker_slot"),
    leaseUntil: text("lease_until"),
    createdAt: text("created_at").notNull(),
    completedAt: text("completed_at"),
    deletedAt: text("deleted_at"),
    error: text("error"),
    providerRequestId: text("provider_request_id"),
    usage: text("usage"),
    width: integer("width"),
    height: integer("height"),
    sizeBytes: integer("size_bytes"),
  },
  (table) => ({
    requestIdx: uniqueIndex("image_generations_request_idx").on(
      table.ownerId,
      table.idempotencyKey,
    ),
    activeIdx: uniqueIndex("image_generations_active_idx").on(table.activeOwner),
    slotIdx: uniqueIndex("image_generations_slot_idx").on(table.workerSlot),
    historyIdx: index("image_generations_history_idx").on(table.ownerId, table.createdAt),
  }),
);

export const videoAccounts = sqliteTable("video_accounts", {
  ownerId: text("owner_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  lock: text("lock").notNull(),
});
export const videoReferences = sqliteTable("video_references", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  digest: text("digest").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
});
export const videoFrameSets = sqliteTable("video_frame_sets", {
  /** One set per video, so the generation IS the key. Re-extracting replaces
   *  it rather than accumulating sets nobody deletes. */
  generationId: text("generation_id")
    .primaryKey()
    .references(() => videoGenerations.id, { onDelete: "cascade" }),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  format: text("format").notNull(),
  count: integer("count").notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  fps: text("fps").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  createdAt: text("created_at").notNull(),
});

export const videoGenerations = sqliteTable(
  "video_generations",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The team it was made in: Studio shows it only there. Null: made before teams had Studios. */
    teamId: text("team_id").references(() => teams.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    input: text("input").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    credentialDigest: text("credential_digest").notNull(),
    referenceId: text("reference_id"),
    status: text("status").notNull().default("queued"),
    activeOwner: text("active_owner"),
    workerSlot: integer("worker_slot"),
    leaseToken: text("lease_token"),
    leaseUntil: text("lease_until"),
    nextPollAt: text("next_poll_at").notNull(),
    operation: text("operation"),
    /** Who asked: a person in Video Studio, or the build agent in a project.
     *  `projectName` is a snapshot and there is no foreign key — a user's
     *  library outlives any project, exactly as it does for images. */
    source: text("source").notNull().default("studio"),
    projectId: text("project_id").notNull().default(""),
    projectName: text("project_name").notNull().default(""),
    sessionId: text("session_id").notNull().default(""),
    /** JSON {"teamId","name"}: the Vault secret this job's provider key comes
     * from (an outside agent's), instead of the instance's settings. */
    keyRef: text("key_ref"),
    createdAt: text("created_at").notNull(),
    completedAt: text("completed_at"),
    deletedAt: text("deleted_at"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    storageBytes: integer("storage_bytes").notNull(),
    metadata: text("metadata"),
  },
  (table) => ({
    requestIdx: uniqueIndex("video_generations_request_idx").on(
      table.ownerId,
      table.idempotencyKey,
    ),
    activeIdx: uniqueIndex("video_generations_active_idx").on(table.activeOwner),
    slotIdx: uniqueIndex("video_generations_slot_idx").on(table.workerSlot),
    historyIdx: index("video_generations_history_idx").on(table.ownerId, table.createdAt),
  }),
);

/**
 * Outside AI agents (Claude Code, Codex, any MCP client) working on a team's
 * apps through `/agent-gateway/mcp`. The key is shown once and stored only as
 * a SHA-256 hash, like a Vault service key. `projectIds` is a JSON array, or
 * null for every app in the team; `permissions` is a JSON object of
 * permission group to "off" | "allow" | "approve".
 */
export const agents = sqliteTable(
  "agents",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    job: text("job").notNull().default(""),
    projectIds: text("project_ids"),
    /** JSON arrays like `projectIds`: the pipelines and the deploy environments it
     * may see and use; null for every one in the team. */
    pipelineIds: text("pipeline_ids"),
    environmentIds: text("environment_ids"),
    /** JSON: which provider and which Vault secret pay for this agent's
     * images and video, e.g. {"image":{"provider":"openai","secret":"OPENAI_API_KEY"}}.
     * Null: none — never the instance's own keys. */
    media: text("media"),
    permissions: text("permissions").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    revokedAt: text("revoked_at"),
    lastUsedAt: text("last_used_at"),
    lastUsedIp: text("last_used_ip"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    hashIdx: uniqueIndex("agents_key_hash_idx").on(table.keyHash),
    teamIdx: index("agents_team_idx").on(table.teamId),
  }),
);

/**
 * What an agent asked a person to approve: a push, a pipeline run. Nothing
 * happens until someone with the right role approves it; it is then carried
 * out as that person, with their permissions.
 */
export const agentProposals = sqliteTable(
  "agent_proposals",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    projectId: text("project_id"),
    actionType: text("action_type").notNull(),
    title: text("title").notNull(),
    reason: text("reason"),
    payload: text("payload").notNull(),
    status: text("status").notNull().default("pending"),
    result: text("result"),
    decidedBy: text("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: text("decided_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    teamStatusIdx: index("agent_proposals_team_status_idx").on(table.teamId, table.status),
  }),
);

/**
 * Every saved version of a pipeline's file, so what changed can be seen as a
 * diff and an earlier version put back. Written by the pipeline repository on
 * every save — by a person, an agent, or a sync from the repository — so no
 * path can skip it. `note` says how it came about ("Restored version 3",
 * "By Claude Code (agent)").
 */
export const pipelineVersions = sqliteTable(
  "pipeline_versions",
  {
    id: text("id").primaryKey(),
    pipelineId: text("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    teamId: text("team_id").notNull(),
    version: integer("version").notNull(),
    name: text("name").notNull(),
    source: text("source").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    note: text("note"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    versionIdx: uniqueIndex("pipeline_versions_pipeline_version_idx").on(
      table.pipelineId,
      table.version,
    ),
  }),
);

/**
 * Images an outside agent was given to work from in Studio — a person's
 * portrait, a logo — imported by link, by file or from one of its apps. Used
 * as references for its images and as starting frames for its videos. The
 * file itself is in the data folder; deleting the agent deletes these.
 */
export const agentReferences = sqliteTable(
  "agent_references",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    teamId: text("team_id").notNull(),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    agentIdx: index("agent_references_agent_idx").on(table.agentId),
  }),
);

/**
 * Connectors (Claude.ai, ChatGPT) that registered themselves to sign an
 * agent in with OAuth 2.1 — they cannot send an agent's key in a header.
 * Registration is open by the standard, so the count is capped.
 */
export const agentOauthClients = sqliteTable("agent_oauth_clients", {
  clientId: text("client_id").primaryKey(),
  name: text("name").notNull(),
  /** JSON array of the exact addresses a sign-in may return to. */
  redirectUris: text("redirect_uris").notNull(),
  createdAt: text("created_at").notNull(),
});

/**
 * One step of a connector's sign-in as an agent: the one-time code, then
 * access and refresh tokens. Only SHA-256 fingerprints are stored. `keyHash`
 * is the agent's key when someone signed in with it: replacing or revoking
 * the key ends every connection made with it.
 */
export const agentOauthGrants = sqliteTable(
  "agent_oauth_grants",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    kind: text("kind").notNull(),
    tokenHash: text("token_hash").notNull(),
    keyHash: text("key_hash").notNull(),
    redirectUri: text("redirect_uri"),
    codeChallenge: text("code_challenge"),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    tokenIdx: uniqueIndex("agent_oauth_grants_token_idx").on(table.tokenHash),
    agentIdx: index("agent_oauth_grants_agent_idx").on(table.agentId),
  }),
);

// ---------------------------------------------------------------------------
// OAuth apps: outside tools a person lets act on a team (docs/oauth-apps.md)
// ---------------------------------------------------------------------------

/**
 * An outside tool registered by a team's admin. It reaches only its own team
 * until its website is proven (a DNS record) and it is made public. Secrets
 * are kept as SHA-256 fingerprints; the events signing secret is encrypted,
 * since Zelyq signs with it.
 */
export const oauthApps = sqliteTable(
  "oauth_apps",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    website: text("website").notNull(),
    logoUrl: text("logo_url"),
    /** JSON array of the exact addresses a sign-in may return to. */
    redirectUris: text("redirect_uris").notNull().default("[]"),
    /** JSON array of the scopes the app may ask for. */
    scopes: text("scopes").notNull().default("[]"),
    /** Null: a public client (a phone or desktop app), which must use PKCE. */
    secretHash: text("secret_hash"),
    secretHint: text("secret_hint"),
    /** "private" (its own team only) or "public" (anyone, once verified). */
    visibility: text("visibility").notNull().default("private"),
    verifyToken: text("verify_token").notNull(),
    verifiedHost: text("verified_host"),
    verifiedAt: text("verified_at"),
    eventsUrl: text("events_url"),
    /** JSON array of the event types sent to `eventsUrl`. */
    events: text("events").notNull().default("[]"),
    eventsSecret: text("events_secret"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    clientIdx: uniqueIndex("oauth_apps_client_idx").on(table.clientId),
    teamIdx: index("oauth_apps_team_idx").on(table.teamId),
  }),
);

/** A person's yes: this app may act as them on this team, within these scopes. */
export const oauthAppAuthorizations = sqliteTable(
  "oauth_app_authorizations",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => oauthApps.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    scopes: text("scopes").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at"),
  },
  (table) => ({
    uniqueIdx: uniqueIndex("oauth_app_authorizations_unique_idx").on(
      table.appId,
      table.userId,
      table.teamId,
    ),
    userIdx: index("oauth_app_authorizations_user_idx").on(table.userId),
    teamIdx: index("oauth_app_authorizations_team_idx").on(table.teamId),
  }),
);

/**
 * The one-time code, then access and refresh tokens, of an authorization.
 * Only fingerprints are stored. A refresh token is used once; using one
 * twice ends its whole family (it was stolen, or the app has a bug).
 */
export const oauthAppTokens = sqliteTable(
  "oauth_app_tokens",
  {
    id: text("id").primaryKey(),
    authorizationId: text("authorization_id")
      .notNull()
      .references(() => oauthAppAuthorizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    tokenHash: text("token_hash").notNull(),
    familyId: text("family_id").notNull(),
    scopes: text("scopes").notNull().default("[]"),
    redirectUri: text("redirect_uri"),
    codeChallenge: text("code_challenge"),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    tokenIdx: uniqueIndex("oauth_app_tokens_token_idx").on(table.tokenHash),
    authorizationIdx: index("oauth_app_tokens_authorization_idx").on(table.authorizationId),
    familyIdx: index("oauth_app_tokens_family_idx").on(table.familyId),
  }),
);

/** Events for an app's events address: written first, then sent, retried for a day. */
export const oauthAppDeliveries = sqliteTable(
  "oauth_app_deliveries",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => oauthApps.id, { onDelete: "cascade" }),
    teamId: text("team_id").notNull(),
    type: text("type").notNull(),
    data: text("data").notNull().default("{}"),
    /** "pending", "delivered" or "failed". */
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at").notNull(),
    deliveredAt: text("delivered_at"),
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    appIdx: index("oauth_app_deliveries_app_idx").on(table.appId, table.createdAt),
    dueIdx: index("oauth_app_deliveries_due_idx").on(table.status, table.nextAttemptAt),
  }),
);

// ---------------------------------------------------------------------------
// Ops: the team's DevOps engineer (docs: co-founders 072/073)
// ---------------------------------------------------------------------------

/** One per team: the engineer, its service user, and the limits a person sets. */
export const opsEngineers = sqliteTable(
  "ops_engineers",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    /** The users row Ops acts as: kind "service", never able to sign in. */
    serviceUserId: text("service_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    paused: flag("paused").notNull().default(false),
    pausedBy: text("paused_by"),
    pausedAt: text("paused_at"),
    /** Tokens a month; null: no cap. */
    monthlyTokenCap: integer("monthly_token_cap"),
    timeZone: text("time_zone").notNull().default("UTC"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    teamIdx: uniqueIndex("ops_engineers_team_idx").on(table.teamId),
  }),
);

/** A piece of work: a request, its plan, its steps, its proofs. */
export const opsJobs = sqliteTable(
  "ops_jobs",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    request: text("request").notNull(),
    /** survey, plan, approve, act, prove, record, done, failed, stopped */
    stage: text("stage").notNull().default("survey"),
    /** Where it came from: page, mcp, alert, channel. */
    source: text("source").notNull().default("page"),
    askedBy: text("asked_by").references(() => users.id, { onDelete: "set null" }),
    outcome: text("outcome"),
    planHash: text("plan_hash"),
    planApprovedBy: text("plan_approved_by").references(() => users.id, { onDelete: "set null" }),
    planApprovedAt: text("plan_approved_at"),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    /** What Ops looked at and did in this job, in order (JSON list of short lines). */
    activity: text("activity").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (table) => ({
    teamIdx: index("ops_jobs_team_idx").on(table.teamId, table.createdAt),
  }),
);

/** One step of a job's plan: the exact action and inputs a person approves. */
export const opsPlanSteps = sqliteTable(
  "ops_plan_steps",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => opsJobs.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    action: text("action").notNull(),
    /** JSON, exactly as it will run. */
    inputs: text("inputs").notNull(),
    inputsHash: text("inputs_hash").notNull(),
    /** What a person reads, rendered by the server from action + inputs. */
    words: text("words").notNull(),
    risk: text("risk").notNull(),
    undo: text("undo"),
    /** For an always-ask step: the person who confirmed this one step, beyond the plan. */
    confirmedBy: text("confirmed_by").references(() => users.id, { onDelete: "set null" }),
    confirmedAt: text("confirmed_at"),
    /** planned, running, done, failed, skipped, not_verified */
    status: text("status").notNull().default("planned"),
    result: text("result"),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (table) => ({
    jobIdx: index("ops_plan_steps_job_idx").on(table.jobId, table.position),
  }),
);

/** What the server itself checked to show a step worked. */
export const opsProofs = sqliteTable(
  "ops_proofs",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => opsJobs.id, { onDelete: "cascade" }),
    stepId: text("step_id").references(() => opsPlanSteps.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    target: text("target").notNull(),
    ok: flag("ok").notNull(),
    detail: text("detail"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    jobIdx: index("ops_proofs_job_idx").on(table.jobId),
  }),
);

/** Every action tried in a job: the same one with the same inputs is not tried twice. */
export const opsAttempts = sqliteTable(
  "ops_attempts",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => opsJobs.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    inputsHash: text("inputs_hash").notNull(),
    ok: flag("ok"),
    /** How many times this attempt failed: a retry reuses the row, the count keeps going. */
    failures: integer("failures").notNull().default(0),
    detail: text("detail"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    triedIdx: uniqueIndex("ops_attempts_tried_idx").on(table.jobId, table.action, table.inputsHash),
  }),
);

/** The conversation of a job. */
export const opsMessages = sqliteTable(
  "ops_messages",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => opsJobs.id, { onDelete: "cascade" }),
    /** person, ops, system */
    role: text("role").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    text: text("text").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    jobIdx: index("ops_messages_job_idx").on(table.jobId, table.createdAt),
  }),
);

/** A pipeline run started under an approved plan step: its protected deploy is not asked twice. */
export const opsRunGrants = sqliteTable("ops_run_grants", {
  runId: text("run_id")
    .primaryKey()
    .references(() => pipelineRuns.id, { onDelete: "cascade" }),
  jobId: text("job_id")
    .notNull()
    .references(() => opsJobs.id, { onDelete: "cascade" }),
  stepId: text("step_id"),
  environmentId: text("environment_id").notNull(),
  approvedBy: text("approved_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull(),
});

/** What Ops knows about one thing — an app, an environment, a machine — kept true by it. */
export const opsSheets = sqliteTable(
  "ops_sheets",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    /** "app:shop", "environment:production", "machine:box" */
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    version: integer("version").notNull().default(1),
    /** "ops", or the person who last edited it. */
    updatedBy: text("updated_by").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    subjectIdx: uniqueIndex("ops_sheets_subject_idx").on(table.teamId, table.subject),
  }),
);

export const opsSheetVersions = sqliteTable(
  "ops_sheet_versions",
  {
    id: text("id").primaryKey(),
    sheetId: text("sheet_id")
      .notNull()
      .references(() => opsSheets.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    body: text("body").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    sheetIdx: index("ops_sheet_versions_sheet_idx").on(table.sheetId, table.version),
  }),
);

/** What the team told Ops about how they want things done. A person's word beats Ops's own. */
export const opsPreferences = sqliteTable(
  "ops_preferences",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    /** "team", "app:shop", "environment:production" */
    scope: text("scope").notNull().default("team"),
    /** person (added on the Memory tab), correction (a rejected plan, a message in a job) */
    source: text("source").notNull(),
    jobId: text("job_id"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    active: flag("active").notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    teamIdx: index("ops_preferences_team_idx").on(table.teamId),
  }),
);

/** What went wrong or right, why, and the rule that follows; with the evidence. */
export const opsLessons = sqliteTable(
  "ops_lessons",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    what: text("what").notNull(),
    why: text("why").notNull(),
    rule: text("rule").notNull(),
    scope: text("scope").notNull().default("team"),
    /** reminder, precheck, block */
    strength: text("strength").notNull().default("reminder"),
    /** review, person, repeat */
    source: text("source").notNull(),
    /** The job, and the failed step or the person's message, it was learned from. */
    evidenceJobId: text("evidence_job_id"),
    evidence: text("evidence"),
    /** active, retired */
    status: text("status").notNull().default("active"),
    retiredReason: text("retired_reason"),
    lastMatchedAt: text("last_matched_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    teamIdx: index("ops_lessons_team_idx").on(table.teamId, table.status),
  }),
);

/** A check the server runs before a kind of step, from a fixed catalogue. Only a person switches one off. */
export const opsGuards = sqliteTable(
  "ops_guards",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    lessonId: text("lesson_id").references(() => opsLessons.id, { onDelete: "set null" }),
    /** secrets_present, disk_space, staging_first, allowed_time, block_action */
    kind: text("kind").notNull(),
    /** JSON, checked against the kind. */
    params: text("params").notNull().default("{}"),
    scope: text("scope").notNull().default("team"),
    active: flag("active").notNull().default(true),
    createdBy: text("created_by").notNull(),
    switchedOffBy: text("switched_off_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    teamIdx: index("ops_guards_team_idx").on(table.teamId, table.active),
  }),
);

/**
 * Ops, Phase 2 (Watch): what is checked, on a timer, by the server. Kept in
 * step with Zelyq's records (origin "records") or added by a person.
 */
export const opsChecks = sqliteTable(
  "ops_checks",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    /** address, speed, app, machine, certificate, domain, pipeline */
    kind: text("kind").notNull(),
    /** What it checks, as a stable key ("environment/app", "machine:name", "domain:x", "pipeline:id"). */
    target: text("target").notNull(),
    /** Plain words: "shop on production answers". */
    title: text("title").notNull(),
    /** JSON: the facts the probe needs (address, machine id, environment id, app). */
    params: text("params").notNull().default("{}"),
    everySeconds: integer("every_seconds").notNull(),
    enabled: flag("enabled").notNull().default(true),
    origin: text("origin").notNull().default("records"),
    /** ok, failing, unknown */
    state: text("state").notNull().default("unknown"),
    failures: integer("failures").notNull().default(0),
    /** When the failing began (for "for ten minutes" rules). */
    failingSince: text("failing_since"),
    lastDetail: text("last_detail"),
    lastCheckedAt: text("last_checked_at"),
    /** The app's normal answer time in ms (a slow-moving median). */
    normalMs: integer("normal_ms"),
    switchedOffBy: text("switched_off_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    teamIdx: index("ops_checks_team_idx").on(table.teamId),
    targetIdx: uniqueIndex("ops_checks_target_idx").on(table.teamId, table.kind, table.target),
  }),
);

/** One row per check per hour: uptime is computed from these, and the table stays small. */
export const opsCheckHours = sqliteTable(
  "ops_check_hours",
  {
    checkId: text("check_id")
      .notNull()
      .references(() => opsChecks.id, { onDelete: "cascade" }),
    /** The hour, as ISO text to the hour: 2026-11-14T08 */
    hour: text("hour").notNull(),
    runs: integer("runs").notNull().default(0),
    passed: integer("passed").notNull().default(0),
    totalMs: integer("total_ms").notNull().default(0),
    slowestMs: integer("slowest_ms").notNull().default(0),
  },
  (table) => ({
    hourIdx: uniqueIndex("ops_check_hours_idx").on(table.checkId, table.hour),
  }),
);

/** A problem a check found: opened once, closed when it passes again. */
export const opsAlerts = sqliteTable(
  "ops_alerts",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    checkId: text("check_id").references(() => opsChecks.id, { onDelete: "set null" }),
    /** urgent, warning */
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    detail: text("detail"),
    openedAt: text("opened_at").notNull(),
    closedAt: text("closed_at"),
    /** How it ended: "back by itself", "closed by a person" */
    closedHow: text("closed_how"),
    acknowledgedBy: text("acknowledged_by").references(() => users.id, { onDelete: "set null" }),
    acknowledgedAt: text("acknowledged_at"),
    silencedUntil: text("silenced_until"),
    silencedBy: text("silenced_by").references(() => users.id, { onDelete: "set null" }),
    /** How many people down the list it has gone (0: the first). */
    escalation: integer("escalation").notNull().default(0),
    /** When the people at this level were told. */
    notifiedAt: text("notified_at"),
  },
  (table) => ({
    teamIdx: index("ops_alerts_team_idx").on(table.teamId, table.closedAt),
  }),
);

/** A team's connection to a chat service the watch sends through (075 Step 2). */
export const opsChannels = sqliteTable(
  "ops_channels",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    /** telegram, slack, discord */
    kind: text("kind").notNull(),
    /** What the person sees: the bot's name, the workspace and channel. */
    name: text("name").notNull(),
    /** Who it is at the service (one Telegram bot reads its messages for one team only). */
    account: text("account").notNull(),
    /** Token or webhook, encrypted with the server's key (never in the Vault). */
    secret: text("secret").notNull(),
    /** The team's shared place, when the service has one (a Slack channel). */
    teamChat: text("team_chat"),
    /** What the team's shared place hears (a JSON list): urgent, warning. */
    teamAudiences: text("team_audiences").notNull().default('["urgent","warning"]'),
    /** ok, failing */
    status: text("status").notNull(),
    lastError: text("last_error"),
    /** Telegram: the next update to read. */
    pollOffset: integer("poll_offset").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    teamKindIdx: uniqueIndex("ops_channels_team_kind_idx").on(table.teamId, table.kind),
    accountIdx: index("ops_channels_account_idx").on(table.account),
  }),
);

/**
 * What Ops has been given (076). Ops sees and touches only what is listed
 * here; nothing listed, nothing reachable. "see": it may look. "manage": it
 * may change it, within the environment's trust level and the gate.
 */
export const opsAccess = sqliteTable(
  "ops_access",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    /** environment, machine, pipeline, project, vault. */
    kind: text("kind").notNull(),
    /** The thing's id; "team" for the team's secret names. */
    resourceId: text("resource_id").notNull(),
    level: text("level").notNull(),
    grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    resourceIdx: uniqueIndex("ops_access_resource_idx").on(
      table.teamId,
      table.kind,
      table.resourceId,
    ),
  }),
);

/** A person's own chat on a service, linked by a one-time code. */
export const opsChannelLinks = sqliteTable(
  "ops_channel_links",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    chatId: text("chat_id").notNull(),
    /** How the chat calls itself (a Telegram name, a Slack handle). */
    label: text("label"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    personIdx: uniqueIndex("ops_channel_links_person_idx").on(
      table.teamId,
      table.kind,
      table.userId,
    ),
  }),
);

/** A one-time code a person uses to link a chat; only its hash is kept. */
export const opsLinkCodes = sqliteTable(
  "ops_link_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    /** Slack: the chat the code was sent to, linked when it is typed back. */
    chatId: text("chat_id"),
    label: text("label"),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
  },
  (table) => ({
    personIdx: index("ops_link_codes_person_idx").on(table.teamId, table.userId),
  }),
);

/** What a person wants to hear, where, and when not (JSON). */
export const opsNotifyPrefs = sqliteTable(
  "ops_notify_prefs",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    prefs: text("prefs").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    personIdx: uniqueIndex("ops_notify_prefs_person_idx").on(table.teamId, table.userId),
  }),
);

/**
 * Keys an outside system (an account service, monitoring, analytics) uses on
 * `/api/admin/v1`. Made by the server's administrator; the key is shown once
 * and stored only as a SHA-256 hash. `scopes` is a JSON array of what it may
 * reach (see `adminScopeSchema` in @zelyq/core).
 */
export const adminKeys = sqliteTable(
  "admin_keys",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    scopes: text("scopes").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at"),
    lastUsedIp: text("last_used_ip"),
    revokedAt: text("revoked_at"),
  },
  (table) => ({
    hashIdx: uniqueIndex("admin_keys_key_hash_idx").on(table.keyHash),
  }),
);

/**
 * A change sent to `/api/admin/v1` with an `Idempotency-Key` header, and the
 * answer it got: the same request sent again (a retry after a timeout) gets
 * the same answer and changes nothing twice. Kept for a day.
 */
export const adminIdempotency = sqliteTable(
  "admin_idempotency",
  {
    keyId: text("key_id")
      .notNull()
      .references(() => adminKeys.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    /** "PUT /api/admin/v1/plans" + a hash of the body: the same key with another request is refused. */
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code").notNull(),
    response: text("response").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    keyIdx: uniqueIndex("admin_idempotency_key_idx").on(table.keyId, table.idempotencyKey),
    createdIdx: index("admin_idempotency_created_idx").on(table.createdAt),
  }),
);

/**
 * Product activity (see `PRODUCT_EVENTS` in @zelyq/core): one row per thing a
 * person did. No foreign keys, like the audit log: the record of what
 * happened outlives what it was about. `detail` holds only short facts,
 * never content.
 */
export const productEvents = sqliteTable(
  "product_events",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    userId: text("user_id"),
    teamId: text("team_id"),
    projectId: text("project_id"),
    detail: text("detail").notNull().default("{}"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    nameIdx: index("product_events_name_created_idx").on(table.name, table.createdAt),
    createdIdx: index("product_events_created_idx").on(table.createdAt),
    teamIdx: index("product_events_team_created_idx").on(table.teamId, table.createdAt),
    userIdx: index("product_events_user_created_idx").on(table.userId, table.createdAt),
  }),
);

/**
 * Daily totals of product activity older than the server keeps one row per
 * event for (`keepProductEventsMonths`): the long view, without the rows.
 */
export const productDaily = sqliteTable(
  "product_daily",
  {
    day: text("day").notNull(),
    name: text("name").notNull(),
    count: integer("count").notNull(),
    people: integer("people").notNull(),
    teams: integer("teams").notNull(),
  },
  (table) => ({
    dayNameIdx: uniqueIndex("product_daily_day_name_idx").on(table.day, table.name),
  }),
);

/**
 * Server errors, grouped: the same kind of failure in the same place is one
 * group, however often it happens. Messages and stacks are stored with
 * anything that looks like a key, token, password or email taken out.
 */
export const errorGroups = sqliteTable(
  "error_groups",
  {
    id: text("id").primaryKey(),
    fingerprint: text("fingerprint").notNull(),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    location: text("location").notNull(),
    route: text("route"),
    count: integer("count").notNull().default(0),
    firstSeen: text("first_seen").notNull(),
    lastSeen: text("last_seen").notNull(),
    /** "open", "resolved" (opens again if it comes back) or "ignored". */
    status: text("status").notNull().default("open"),
    resolvedAt: text("resolved_at"),
    sampleStack: text("sample_stack").notNull().default(""),
  },
  (table) => ({
    fingerprintIdx: uniqueIndex("error_groups_fingerprint_idx").on(table.fingerprint),
    lastSeenIdx: index("error_groups_last_seen_idx").on(table.lastSeen),
  }),
);

/** Each time an error group happened, and to whom: for counts in a range and people hit. */
export const errorHits = sqliteTable(
  "error_hits",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => errorGroups.id, { onDelete: "cascade" }),
    userId: text("user_id"),
    teamId: text("team_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    groupIdx: index("error_hits_group_created_idx").on(table.groupId, table.createdAt),
    createdIdx: index("error_hits_created_idx").on(table.createdAt),
  }),
);

/**
 * Events for an outside system (an account service): written when something
 * happens, then sent to `ZELYQ_EVENTS_URL`, signed, and retried until it is
 * taken. Also read back through the admin API (`GET /events`), so nothing is
 * lost while the receiver is down. Kept 30 days.
 */
export const outboxEvents = sqliteTable(
  "outbox_events",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    data: text("data").notNull().default("{}"),
    createdAt: text("created_at").notNull(),
    /** "pending", "delivered", or "failed" (gave up after three days). */
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at").notNull(),
    deliveredAt: text("delivered_at"),
    lastError: text("last_error"),
  },
  (table) => ({
    createdIdx: index("outbox_events_created_idx").on(table.createdAt, table.id),
    dueIdx: index("outbox_events_due_idx").on(table.status, table.nextAttemptAt),
  }),
);

/**
 * Messages inside Zelyq from the server's operators: a banner across the top,
 * or an item in the bell. To everyone, a plan, a team or one person, between
 * two times.
 */
export const announcements = sqliteTable(
  "announcements",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    /** "info", "warning" or "urgent". */
    level: text("level").notNull().default("info"),
    /** "banner" (across the top) or "inbox" (in the bell). */
    display: text("display").notNull().default("banner"),
    /** "everyone", "plan", "team" or "person". */
    audienceKind: text("audience_kind").notNull().default("everyone"),
    /** The plan, team or person id; null for everyone. */
    audienceValue: text("audience_value"),
    linkUrl: text("link_url"),
    linkLabel: text("link_label"),
    startsAt: text("starts_at").notNull(),
    endsAt: text("ends_at"),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    windowIdx: index("announcements_window_idx").on(table.startsAt, table.endsAt),
  }),
);

/** Who saw, dismissed or followed an announcement: for the counts, and so it stays dismissed. */
export const announcementViews = sqliteTable(
  "announcement_views",
  {
    announcementId: text("announcement_id")
      .notNull()
      .references(() => announcements.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    seenAt: text("seen_at"),
    dismissedAt: text("dismissed_at"),
    clickedAt: text("clicked_at"),
  },
  (table) => ({
    pairIdx: uniqueIndex("announcement_views_pair_idx").on(table.announcementId, table.userId),
  }),
);

/** A message to one person, in their bell: read or not. */
export const userNotifications = sqliteTable(
  "user_notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    level: text("level").notNull().default("info"),
    linkUrl: text("link_url"),
    linkLabel: text("link_label"),
    /** Who sent it: an admin key's name, or "system". */
    source: text("source").notNull(),
    createdAt: text("created_at").notNull(),
    readAt: text("read_at"),
  },
  (table) => ({
    userIdx: index("user_notifications_user_created_idx").on(table.userId, table.createdAt),
  }),
);

export const schema = {
  videoAccounts,
  videoFrameSets,
  videoReferences,
  videoGenerations,
  imageGenerations,
  users,
  teams,
  teamMembers,
  teamSlugRedirects,
  oauthApps,
  oauthAppAuthorizations,
  oauthAppTokens,
  oauthAppDeliveries,
  authSessions,
  emailLinks,
  oidcIdentities,
  projects,
  sessions,
  messages,
  snapshots,
  vaultEntries,
  vaultEntryVersions,
  projectVariables,
  projectVariableVersions,
  vaultServiceKeys,
  teamSshKeys,
  runners,
  pipelines,
  pipelineRuns,
  pipelineSteps,
  pipelineLogs,
  pipelineArtifacts,
  pipelineApprovals,
  pipelineTriggers,
  deployEnvironments,
  deployments,
  deployApps,
  settings,
  auditLog,
  providerConnections,
  providerResources,
  projectProviderLinks,
  providerOperations,
  agents,
  agentProposals,
  pipelineVersions,
  agentReferences,
  agentOauthClients,
  agentOauthGrants,
  opsEngineers,
  opsJobs,
  opsPlanSteps,
  opsProofs,
  opsAttempts,
  opsMessages,
  opsRunGrants,
  opsSheets,
  opsSheetVersions,
  opsPreferences,
  opsLessons,
  opsGuards,
  opsChecks,
  opsCheckHours,
  opsAlerts,
  opsChannels,
  opsChannelLinks,
  opsAccess,
  opsLinkCodes,
  opsNotifyPrefs,
  adminKeys,
  adminIdempotency,
  productEvents,
  productDaily,
  errorGroups,
  errorHits,
  outboxEvents,
  announcements,
  announcementViews,
  userNotifications,
};
