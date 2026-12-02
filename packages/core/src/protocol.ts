import { z } from "zod";
import { appSkillSchema, MAX_APP_SKILLS } from "./app-skills.js";
import {
  effortSchema,
  messageSchema,
  modelOptionSchema,
  previewSchema,
  providerIdSchema,
  toolCallSchema,
} from "./models.js";

/**
 * The wire protocol, defined once and imported by every process.
 *
 * There are two hops and they carry the same event vocabulary:
 *
 *   agent ──SSE──▶ server ──WebSocket──▶ browser
 *
 * Keeping one `agentEventSchema` for both hops means the server relays rather
 * than translates, and a new event type reaches the UI by being added here.
 */

// ---------------------------------------------------------------------------
// Agent events (agent → server → browser)
// ---------------------------------------------------------------------------

export const agentEventSchema = z.discriminatedUnion("type", [
  /** A turn began. `messageId` is the assistant message the deltas belong to. */
  z.object({
    type: z.literal("turn.start"),
    sessionId: z.string(),
    messageId: z.string(),
    at: z.string().datetime(),
  }),

  /** Streamed assistant prose. */
  z.object({
    type: z.literal("text.delta"),
    sessionId: z.string(),
    messageId: z.string(),
    text: z.string(),
  }),

  /**
   * Take back the last `chars` characters of the reply's prose: a step that went off course
   * (thinking aloud in circles, pasted web text) is removed before the AI tries it again.
   */
  z.object({
    type: z.literal("text.retract"),
    sessionId: z.string(),
    messageId: z.string(),
    chars: z.number().int().nonnegative(),
  }),

  /** Streamed reasoning summary, when the model is configured to return one. */
  z.object({
    type: z.literal("thinking.delta"),
    sessionId: z.string(),
    messageId: z.string(),
    text: z.string(),
  }),

  /** A tool is about to run. Emitted before execution so the UI can show it live. */
  z.object({
    type: z.literal("tool.start"),
    sessionId: z.string(),
    messageId: z.string(),
    call: toolCallSchema,
  }),

  /** A tool finished. `call.result` is truncated for display; full output stays server-side. */
  z.object({
    type: z.literal("tool.end"),
    sessionId: z.string(),
    messageId: z.string(),
    call: toolCallSchema,
  }),

  /** Files the turn touched, so the UI can refresh the tree and open editors. */
  z.object({
    type: z.literal("files.changed"),
    sessionId: z.string(),
    paths: z.array(z.string()),
  }),

  /** Token accounting. The `tokens*` fields are SESSION-CUMULATIVE running
   * totals, for the live gauge; the `turn*` fields are this user turn only,
   * and are what gets persisted and summed. Mixing the two is what made
   * `sessions.tokens_in` quadratic before (R1) — a cumulative total was being
   * added to a cumulative total on every turn. `tokensIn` is the UNCACHED
   * prompt remainder on Anthropic/OpenAI; add the two cache fields for true
   * prompt size. */
  z.object({
    type: z.literal("usage"),
    sessionId: z.string(),
    tokensIn: z.number().int().nonnegative(),
    tokensOut: z.number().int().nonnegative(),
    /** Prompt tokens served from the provider's cache this session (~0.1×). */
    cacheReadTokens: z.number().int().nonnegative().optional(),
    /** Prompt tokens written to the provider's cache this session (~1.25×). */
    cacheCreationTokens: z.number().int().nonnegative().optional(),
    /** This turn's uncached prompt tokens. Optional so an older agent talking
     * to a newer server still parses; the server falls back to the cumulative
     * field, which is what it always used. */
    turnTokensIn: z.number().int().nonnegative().optional(),
    /** This turn's output tokens. */
    turnTokensOut: z.number().int().nonnegative().optional(),
    /** This turn's cache reads. */
    turnCacheReadTokens: z.number().int().nonnegative().optional(),
    /** This turn's cache writes. */
    turnCacheCreationTokens: z.number().int().nonnegative().optional(),
  }),

  /**
   * A frame from a browser the agent is driving, so the user can watch a
   * `/clone` or a page inspection happen instead of waiting on a spinner.
   *
   * Relayed to the browser and deliberately never stored: the gateway's switch
   * has no case for it, so it broadcasts and falls through. Frames are ambient,
   * not a record — a dropped one costs nothing and there is nothing to replay.
   * They never reach the model either, so this carries no token cost.
   */
  z.object({
    type: z.literal("browser.frame"),
    sessionId: z.string(),
    /** The tool call driving this browser, so a frame can be tied to its tool. */
    callId: z.string(),
    /** JPEG bytes, base64. */
    data: z.string(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),

  /** A browser opened or closed. Brackets the frames so the UI can show and
   * hide the panel without guessing from a gap in the stream. */
  z.object({
    type: z.literal("browser.open"),
    sessionId: z.string(),
    callId: z.string(),
    /** What the tool is doing, for the panel's label. */
    label: z.string(),
  }),
  z.object({
    type: z.literal("browser.close"),
    sessionId: z.string(),
    callId: z.string(),
  }),

  /** The turn is complete. `message` is the persisted assistant message. */
  z.object({
    type: z.literal("turn.end"),
    sessionId: z.string(),
    messageId: z.string(),
    stopReason: z.string().nullable(),
    message: messageSchema.optional(),
  }),

  /**
   * Something the person said while the agent works, as saved: sent to every open tab (and kept
   * for a tab that reconnects), so each shows it where it was said. Additive: a client that does
   * not know this type ignores it.
   */
  z.object({
    type: z.literal("reply.said"),
    sessionId: z.string(),
    message: messageSchema,
  }),

  /**
   * The agent took in what the person said while it worked (`taken`, ids from `reply.said`). The
   * reply so far is finished here (`message`, absent when it had said nothing yet); the messages
   * it took in come next; the rest of the turn streams as a new reply (`nextMessageId`) under
   * them. So the answer sits below the question, not above it. Additive, like `reply.said`.
   */
  z.object({
    type: z.literal("reply.split"),
    sessionId: z.string(),
    message: messageSchema.optional(),
    nextMessageId: z.string(),
    taken: z.array(z.string()),
  }),

  /** The turn was cancelled by the user. */
  z.object({
    type: z.literal("aborted"),
    sessionId: z.string(),
    messageId: z.string().optional(),
  }),

  /**
   * A named specialist child agent (the Designer, the Cinematic engineer, the
   * verifier, a builder)
   * doing something worth showing the user as a distinct,
   * labelled sub-thread. Forwarded from the child's own run up to the
   * parent's event stream. `messageId` is the parent assistant message the
   * dispatch belongs to; `agent` names which specialist; `phase` is
   * "start" once, "step" many times, "end" once with the outcome in
   * `title`. Additive: a client that does not know this type ignores it.
   */
  z.object({
    type: z.literal("agent.activity"),
    sessionId: z.string(),
    messageId: z.string(),
    agent: z.enum(["designer", "devops", "security", "cinematic", "verifier", "builder"]),
    phase: z.enum(["start", "step", "end"]),
    title: z.string(),
    detail: z.string().optional(),
  }),

  /** The turn failed. The session stays usable unless `fatal` is set. */
  z.object({
    type: z.literal("error"),
    sessionId: z.string(),
    code: z.string(),
    message: z.string(),
    fatal: z.boolean().default(false),
    /** Why, when the page can do better than show the message ("no_key": the AI keys notice). */
    reason: z.string().optional(),
  }),

  /**
   * Something the user should know, that is not a failure. Separate from
   * `error` on purpose: "the remote moved on while you were working" is worth
   * saying at the moment it becomes true, but the turn it follows succeeded,
   * and colouring it like a failure would teach people to ignore both.
   */
  z.object({
    type: z.literal("notice"),
    sessionId: z.string(),
    code: z.string(),
    message: z.string(),
  }),
]);
export type AgentEvent = z.infer<typeof agentEventSchema>;
export type AgentEventType = AgentEvent["type"];

// ---------------------------------------------------------------------------
// Agent HTTP API (server → agent)
// ---------------------------------------------------------------------------

export const createAgentSessionSchema = z.object({
  sessionId: z.string(),
  projectId: z.string(),
  /** The app's own name, shown to the model. Absent ⇒ the project id. */
  projectName: z.string().max(200).optional(),
  /** What the person said the app is for, when they gave one. */
  projectDescription: z.string().max(2000).optional(),
  provider: providerIdSchema.optional(),
  model: z.string().optional(),
  effort: effortSchema.optional(),
  /** App tools on for this chat, with the tools Zelyq recorded for the app (name + fingerprint). */
  appTools: z
    .object({
      approved: z.array(z.object({ name: z.string().max(40), hash: z.string().max(80) })).max(10),
    })
    .optional(),
  /** App skills on for this app, with the skills Zelyq recorded for it. Absent: off. */
  appSkills: z.object({ skills: z.array(appSkillSchema).max(MAX_APP_SKILLS) }).optional(),
  /** The team's installed skills: the folder they are in (on the disk the agent shares with the
   * server) and their fingerprint. Absent: the team has none. */
  teamSkills: z
    .object({ dir: z.string().min(1).max(1000), digest: z.string().min(1).max(64) })
    .optional(),
  /** Guarantees the senior-engineering behavior profile for this session
   * instead of the default fast-implementer prompt.
   * Requires `effort` at `high` or above — the agent refuses otherwise. */
  engineerMode: z.boolean().optional(),
  /** Architect Mode. Interview + design + a package under `architecture/`;
   * writes nothing outside it and runs no commands.
   * Mutually exclusive with `engineerMode` — the agent rejects both. */
  architectMode: z.boolean().optional(),
  /** Auto Mode. Only with `architectMode`. After the user says to build, the
   * Architect runs build passes back to back on its own until
   * the plan is done, it gets stuck, the user stops it, or a hard ceiling
   * (6M tokens / 6 passes / 30 min) is hit. */
  autoMode: z.boolean().optional(),
  /** Per-session key. Falls back to the agent process environment when absent. */
  apiKey: z.string().optional(),
  /**
   * `"subscription"` means `apiKey` above actually holds an OAuth token read
   * from a locally-installed CLI's own session (Claude Code today), not a
   * classic API key. Absent, or `"api_key"`, is the ordinary path and needs
   * no change anywhere it
   * already worked.
   */
  authMode: z.enum(["api_key", "subscription"]).optional(),
  /** Endpoint for a provider speaking the OpenAI dialect; required for `custom`. */
  baseUrl: z.string().optional(),
  /**
   * Anthropic only. An identity-linked (workspace-scoped) API key is
   * rejected by the Messages API unless the request also names the
   * workspace it acts in — this is that id, sent as the
   * `anthropic-workspace-id` header. Not a secret; absent for an ordinary
   * account-level key, which needs nothing here.
   */
  anthropicWorkspaceId: z.string().optional(),
  /** Prior turns, so a restarted agent can resume a conversation. */
  history: z.array(messageSchema).optional(),
  /**
   * When this project has a linked Supabase resource, the
   * server hands the agent a short-lived capability to apply migrations and
   * verify the backend *through the server*. The agent never receives the
   * Management credential itself. Absent when nothing is linked.
   */
  supabaseBridge: z.object({ url: z.string(), token: z.string() }).optional(),
  previewBridge: z.object({ url: z.string(), token: z.string() }).optional(),
  /**
   * A short-lived capability to read images *through the server* — the
   * connecting user's Image Studio library — and, when `generate` is not false,
   * to generate them: only when this project has agent image generation
   * switched on and the instance has an image provider configured. The server
   * holds the image API key and records each image against the connecting
   * user, which is what makes it appear in that person's Image Studio.
   */
  imageBridge: z
    .object({
      url: z.string(),
      token: z.string(),
      /** False for a library-only token: list and place what exists, never
       *  generate. Absent means a generation token, as before. */
      generate: z.boolean().optional(),
    })
    .optional(),
  /**
   * The same for video: always the library, and generation only when this
   * project has agent video generation switched on and a provider is
   * configured. A separate grant from `imageBridge`, because a clip costs far
   * more than a picture and one permission must not imply the other.
   */
  videoBridge: z
    .object({
      url: z.string(),
      token: z.string(),
      /** False for a library-only token: list and place what exists, never
       *  generate. Absent means a generation token, as before. */
      generate: z.boolean().optional(),
    })
    .optional(),
  /**
   * The linked project's public Supabase config — URL + publishable key only.
   * Merged into the preview environment so the app the agent builds connects
   * to the real backend. Both values are public (they ship in the browser
   * bundle); no secret is here.
   */
  supabasePreviewEnv: z.record(z.string(), z.string()).optional(),
  /**
   * The stack this project is on. `template` is the project row's own
   * value; `stack` is the one-line summary the `<project>` prompt block
   * describes; `agentSkill` names a loaded skill whose body is force-woven
   * for this stack (e.g. `expo-react-native`). All optional — absent means
   * the built-in `vite-react` defaults, byte-identical to before.
   */
  template: z.string().optional(),
  stack: z.string().optional(),
  agentSkill: z.string().optional(),
});
export type CreateAgentSessionInput = z.infer<typeof createAgentSessionSchema>;

/**
 * A resolved attachment, exactly as a provider needs to embed it — never an
 * ID the agent would have to look up itself. The agent has no access to the
 * server's attachment storage (a different process, possibly a different
 * machine for a remote runtime); the server resolves an ID to these bytes
 * before this ever reaches here.
 */
export const promptAttachmentSchema = z.object({
  filename: z.string(),
  mimeType: z.string(),
  /** Base64-encoded bytes. */
  data: z.string(),
});
export type PromptAttachment = z.infer<typeof promptAttachmentSchema>;

/** A browser recording sent to the configured speech provider. */
export const voiceTranscriptionSchema = z.object({
  mimeType: z.string().min(1).max(100),
  /** Base64-encoded audio bytes. The server enforces the decoded-byte limit. */
  data: z.string().min(1).max(14_000_000),
});
export type VoiceTranscriptionInput = z.infer<typeof voiceTranscriptionSchema>;

export const bridgeTokensSchema = z
  .object({
    supabase: z.string().max(200),
    preview: z.string().max(200),
    image: z.string().max(200),
    video: z.string().max(200),
  })
  .partial();
export type BridgeTokens = z.infer<typeof bridgeTokensSchema>;

export const promptSchema = z.object({
  message: z.string().min(1).max(100_000),
  attachments: z.array(promptAttachmentSchema).optional(),
  /** Names only — the agent already has every skill's full body loaded and
   * weaves the selected ones into the message itself before the turn
   * starts. */
  skills: z.array(z.string()).optional(),
  /** Names of any plugin tools picked from the same `/` menu. A plugin has
   * no body to guarantee the way a skill's does; a
   * name here becomes a clear instruction to use that tool, woven into the
   * message the same way, but honestly not the same kind of promise. */
  plugins: z.array(z.string()).optional(),
  /** Named specialists picked from the `/agent` section — `designer`,
   * `devops`, `security`, `cinematic`. A name here weaves a one-line hint
   * naming that specialist into the message; it is not a command to dispatch
   * it. */
  agents: z.array(z.string()).optional(),
  /** The bridge tokens minted for whoever sent this prompt. One agent session
   * serves everybody editing the project and is reused across prompts, so
   * the tokens it was created with belong to whoever sent its first prompt —
   * and minting for someone else retires them. Found in review: from a second
   * editor's prompt on, every preview, Supabase, image and video call was
   * refused. */
  bridgeTokens: bridgeTokensSchema.optional(),
  /** The snapshot the server took just before this turn. The agent puts a
   *  file it must not have changed back from here. */
  snapshotId: z.string().max(100).optional(),
});
export type PromptInput = z.infer<typeof promptSchema>;

export const agentSessionStateSchema = z.object({
  sessionId: z.string(),
  projectId: z.string(),
  provider: providerIdSchema,
  model: z.string(),
  effort: z.string(),
  /** `ensureSession` recreates the session when this changes, the same as a
   * changed provider already does. */
  engineerMode: z.boolean(),
  /** See 048. `ensureSession` recreates the session when this changes. */
  architectMode: z.boolean(),
  /** `ensureSession` recreates the session when this changes. */
  autoMode: z.boolean(),
  /** App tools on for this chat. Absent from an older agent. Recreated when it changes. */
  appTools: z.boolean().optional(),
  /** The app's skills this session holds (`appSkillsDigest`), or null when App skills are off.
   * Absent from an older agent. Recreated when it no longer matches the records. */
  appSkills: z.string().nullable().optional(),
  /** The fingerprint of the team's installed skills this session loaded, or null for none.
   * Absent from an older agent. Recreated when it no longer matches. */
  teamSkills: z.string().nullable().optional(),
  /** Whether this session is authenticated with a classic key or a
   * CLI-sourced subscription token. `ensureSession` recreates the
   * session when this changes, the same as a changed provider already does. */
  authMode: z.enum(["api_key", "subscription"]),
  /** What the session's prompt says the app is called and is for. Null when
   * it has none; absent from an agent too old to say. `ensureSession`
   * recreates the session when either differs from the app's own now. */
  projectName: z.string().nullable().optional(),
  projectDescription: z.string().nullable().optional(),
  busy: z.boolean(),
  turns: z.number().int().nonnegative(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
});
export type AgentSessionState = z.infer<typeof agentSessionStateSchema>;

// ---------------------------------------------------------------------------
// Browser WebSocket protocol (browser ↔ server)
// ---------------------------------------------------------------------------

export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("prompt"),
    message: z.string().min(1),
    attachments: z.array(z.string()).optional(),
    /**
     * Picked from the chat's own model control. Omitted means the
     * live-configured default. Present without `model` means "this
     * provider's default model."
     */
    provider: providerIdSchema.optional(),
    model: z.string().optional(),
    /** Picked from the composer's `/` skill picker. Names only. */
    skills: z.array(z.string()).optional(),
    /** Picked from the same `/` menu's Plugins section — names only. */
    plugins: z.array(z.string()).optional(),
    /** Picked from the `/agent` section — specialist names only. */
    agents: z.array(z.string()).optional(),
    /** App tools: the agent may build tools for this app. Off unless the person turns it on. */
    appTools: z.boolean().optional(),
    /** App skills: on unless the person switched them off for this app (false). */
    appSkills: z.boolean().optional(),
    /** Engineer Mode toggle. Omitted or false means the default
     * fast-implementer behavior, unchanged. */
    engineerMode: z.boolean().optional(),
    /** Architect Mode toggle. Mutually exclusive with engineerMode. */
    architectMode: z.boolean().optional(),
    /** Auto Mode toggle. Only with architectMode. */
    autoMode: z.boolean().optional(),
    /** Tell the person who sent it when the turn ends (their linked chat, or email). */
    notifyWhenDone: z.boolean().optional(),
  }),
  z.object({ type: z.literal("abort") }),
  z.object({ type: z.literal("ping") }),
  /** Close this chat and start a clean one on the same app (the old one stays readable). */
  z.object({ type: z.literal("new_chat") }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

export const serverMessageSchema = z.union([
  z.object({
    type: z.literal("connected"),
    sessionId: z.string(),
    projectId: z.string(),
    history: z.array(messageSchema),
    /** A new chat was just started: nothing carries over from the last one. */
    fresh: z.boolean().optional(),
  }),
  z.object({ type: z.literal("pong") }),
  z.object({ type: z.literal("preview"), preview: previewSchema }),
  agentEventSchema,
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;

/** Encode an event as one SSE frame. Newlines inside data would break the frame. */
export function encodeSse(event: AgentEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

// ---------------------------------------------------------------------------
// GET /api/providers (browser ← server)
// ---------------------------------------------------------------------------

/**
 * What the chat's model picker needs, and nothing else: never a key, never
 * which environment variable backs one — the same restraint the agent's own
 * `GET /providers` already has. Available to anyone signed in, unlike
 * `/api/settings`, because none of this is sensitive on its own.
 */
export const availableProvidersSchema = z.object({
  default: providerIdSchema,
  /**
   * The model "Default" sends for this team, resolved the way a turn
   * resolves it. Absent when the server cannot tell.
   */
  defaultModel: z.string().optional(),
  providers: z.array(
    z.object({
      id: providerIdSchema,
      label: z.string(),
      defaultModel: z.string(),
      configured: z.boolean(),
      /**
       * Every known-current model for this vendor — Opus, Sonnet, Haiku, not
       * just "Claude" — so the picker offers a tier, not only a vendor.
       * Absent means nothing is confirmed yet for this provider.
       */
      models: z.array(modelOptionSchema).optional(),
      modelAvailability: z
        .enum(["verified", "unverified", "subscription", "unconfigured"])
        .optional(),
      modelNotice: z.string().optional(),
    }),
  ),
});
export type AvailableProviders = z.infer<typeof availableProvidersSchema>;
