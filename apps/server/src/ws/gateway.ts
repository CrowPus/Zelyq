import {
  type AgentEvent,
  type AppSkill,
  type AttachmentRef,
  appSkillsKey,
  type BridgeTokens,
  clientMessageSchema,
  MAX_APP_SKILLS,
  type Message,
  newId,
  noAiKeyError,
  type PromptAttachment,
  parseAppSkill,
  parseRecordedAppSkills,
  type Role,
  roleAtLeast,
  stripHeavyToolInputs,
  type ToolCall,
  type User,
  ZelyqError,
} from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { WebSocket } from "ws";
import type { AccessControl } from "../services/access.js";
import type { AgentClient } from "../services/agent-client.js";
import type { AttachmentService } from "../services/attachments.js";
import type { FigmaExtractService } from "../services/figma-extract.js";
import { parseFigmaLink } from "../services/figma-link.js";
import type { ImageBridge } from "../services/image-bridge.js";
import type { PreviewEnvResolver } from "../services/preview-env.js";
import type { ProductActivity } from "../services/product-activity.js";
import type { ProjectBackendService } from "../services/project-backend.js";
import type { ProjectService } from "../services/projects.js";
import type { SettingsService } from "../services/settings.js";
import type { SupabaseBridge } from "../services/supabase-bridge.js";
import type { UsageService } from "../services/usage.js";
import type { VideoBridge } from "../services/video-bridge.js";
import { LONG_PROMPT_CHARS, longPromptNote, promptPath } from "./long-prompt.js";
import { errorNote, noWordsNote, setupNote, stoppedNote, withNote } from "./turn-notes.js";

/** What a provider actually knows how to embed as an image. */
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

interface Room {
  projectId: string;
  sessionId: string;
  sockets: Set<WebSocket>;
  /** Cancels the in-flight turn when the user aborts. */
  turn: AbortController | null;
  /** Held from the moment a prompt is accepted until its turn is over. `turn`
   * is only set after several awaits (attachments, tokens, the agent session),
   * and two prompts sent together both got through that gap — found in
   * review, the second person's tokens then cut off the first one's turn. */
  busy: boolean;
  /** Every event broadcast during the running turn, so a tab that opens or
   * reconnects mid-turn is replayed what it missed instead of seeing a
   * conversation with no sign of the build still going. Cleared when the turn
   * ends; see `LIVE_REPLAY_MAX_BYTES`. */
  live: { events: string[]; bytes: number; full: boolean; messageIds: Set<string> };
  /** A New chat is being opened: a prompt waits for it, a second New chat is ignored. */
  switching?: boolean;
  /**
   * Said while a turn ran but too late for it (it was ending): each gets a turn of its own,
   * in order, once the running one is over. Already in the transcript.
   */
  queued: Said[];
  /** Taken by the running turn (so a hand-back is matched to who said it). */
  steered: Said[];
  /** The running chat's own settings (mode, model, notify), reused for a queued message's turn. */
  settings: TurnOverride;
}

/** A message said while a turn ran: who, what, and its stored row. */
interface Said {
  userId: string;
  text: string;
  id: string;
}

/** Above this, a running turn's replay keeps everything except more text. */
const LIVE_REPLAY_MAX_BYTES = 4_000_000;
/** How often a running turn's reply is saved, so a restart loses little of it. */
const CHECKPOINT_MS = 3_000;
/** Added to a reply whose turn a restart cut off. */
export const INTERRUPTED_NOTE =
  "_Interrupted: Zelyq restarted before this turn finished. What it did up to here is kept. " +
  "Ask again to carry on._";

/** What the chat's own controls picked for one prompt. */
type TurnOverride = {
  provider?: string;
  model?: string;
  attachmentIds?: string[];
  /** Picked from the composer's `/` skill picker. */
  skills?: string[];
  /** Picked from the same `/` menu's Plugins section. */
  plugins?: string[];
  /** Picked from the same `/` menu's Agents section — specialist names. */
  agents?: string[];
  /** Engineer Mode toggle. */
  engineerMode?: boolean;
  /** App tools: the agent may build tools for this app. Off unless the person turns it on. */
  appTools?: boolean;
  /** App skills: on unless the person switched them off for this app (false). */
  appSkills?: boolean;
  /** Architect Mode toggle — see 048. */
  architectMode?: boolean;
  /** Auto Mode toggle. Only with architectMode. */
  autoMode?: boolean;
  /** Tell the person when the turn ends. */
  notifyWhenDone?: boolean;
  /** The stored messages this prompt is (said mid-turn and saved then): not saved again. */
  savedIds?: string[];
};

/** What one connection is allowed to do, decided once at handshake time. */
interface Connection {
  user: User;
  role: Role;
}

/**
 * Fan-out for one project's editor.
 *
 * Everyone looking at a project shares a room, so a turn started in one tab
 * streams to all of them. The gateway is deliberately a relay: it forwards the
 * agent's events verbatim and only steps in to persist messages, which keeps
 * the browser and the agent speaking exactly the same vocabulary.
 */
/** Where the tools the agent made for an app are recorded. */
export const appToolsKey = (projectId: string) => `project:${projectId}:appTools`;

export class ChatGateway {
  /**
   * Tells the person a turn they asked to hear about has ended (set by the app). Never
   * fails the turn.
   */
  notifyDone?: (input: {
    userId: string;
    projectId: string;
    outcome: "done" | "stopped" | "failed";
    reply: string;
  }) => Promise<void>;
  /** What the team's plan allows (set by the app); none: no limits. */
  limits?: Pick<UsageService, "check" | "touch">;
  /** Product activity: messages to the agent, and how its work ended. */
  activity?: ProductActivity;
  /** Maintenance that pauses building. */
  maintenance?: { requireBuildsAllowed(): Promise<void> };
  /** A team that is not active builds nothing. */
  teamStatus?: { requireRunnable(teamId: string): Promise<void> };
  /** The skills the team installed, handed to the agent with every chat. */
  teamSkills?: { forSession(teamId: string): Promise<{ dir: string; digest: string } | null> };
  /** Server errors, grouped: a turn that broke on our side. */
  errors?: { capture(error: unknown, context?: { route?: string; userId?: string }): void };
  private readonly rooms = new Map<string, Room>();

  /** Someone has the app open in an editor, or an AI turn runs on it. */
  inUse(projectId: string): boolean {
    const room = this.rooms.get(projectId);
    return Boolean(room && (room.sockets.size > 0 || room.turn || room.busy));
  }

  constructor(
    private readonly store: Store,
    private readonly projects: ProjectService,
    private readonly agent: AgentClient,
    private readonly access: AccessControl,
    private readonly settings: SettingsService,
    private readonly attachments: AttachmentService,
    private readonly log: { info(msg: string): void; error(obj: unknown, msg?: string): void },
    /** Supabase bridge (agent applies migrations via the server). */
    private readonly supabase: {
      bridge: SupabaseBridge;
      backend?: ProjectBackendService;
      resolvePreviewEnv: PreviewEnvResolver;
      serverInternalUrl: string;
    },
    /** Image bridge (agent generates images via the server, when the project
     * allows it). `mint` returns null when it does not. */
    private readonly imageGeneration: { bridge: ImageBridge; serverInternalUrl: string },
    /** Video bridge (the agent generates clips and frame sequences via the
     * server, when the project allows it). Separate permission from images. */
    private readonly videoGeneration: { bridge: VideoBridge; serverInternalUrl: string },
    /** `/figma` extraction (proposal 068). `enabled` is false when no Figma
     * OAuth app is configured — a `/figma` message then gets a plain reply. */
    private readonly figma: { extract: FigmaExtractService; enabled: boolean },
  ) {}

  /** Set by the server: an agent turn changed an app's files. */
  appChanged?: (projectId: string) => Promise<unknown>;

  /**
   * The browser sends its session cookie with the upgrade request, so the
   * socket is authenticated exactly like an HTTP call. A viewer may watch a
   * conversation; only an editor may start one.
   */
  async handleConnection(socket: WebSocket, projectId: string, user: User): Promise<void> {
    // Listening starts now, before the awaits below: a message that arrives while the
    // conversation is being set up waits here instead of being dropped unheard.
    const early: Buffer[] = [];
    const hold = (raw: Buffer) => early.push(raw);
    socket.on("message", hold);
    const { project, role } = await this.access.requireProject(user, projectId, "viewer");
    const connection: Connection = { user, role };
    const session = await this.projects.ensureSession(project.id);
    const room = this.roomFor(project.id, session.id);
    room.sockets.add(socket);

    // The running turn's replies are saved as it goes, and the replay below
    // rebuilds them, so they are left out of the history here.
    const history = (await this.store.messages.listForSession(session.id)).filter(
      (message) => !(room.busy && room.live.messageIds.has(message.id)),
    );
    send(socket, { type: "connected", sessionId: session.id, projectId: project.id, history });
    // A turn already running (this person reloaded, or another tab started
    // it): catch this tab up, then it streams like the others.
    if (room.busy) {
      for (const event of room.live.events) {
        if (socket.readyState === socket.OPEN) socket.send(event);
      }
    }

    const onMessage = (raw: Buffer) => {
      void this.handleMessage(socket, room, raw, connection).catch((error) => {
        this.log.error(error, "websocket message failed");
        send(socket, {
          type: "error",
          sessionId: room.sessionId,
          code: "internal",
          message: (error as Error).message,
          fatal: false,
        });
      });
    };
    socket.off("message", hold);
    socket.on("message", onMessage);
    for (const raw of early.splice(0)) onMessage(raw);

    socket.on("close", () => {
      room.sockets.delete(socket);
      // Kept while a turn runs: the turn belongs to the project, not to the
      // tab. Deleting it here lost a running build's progress on a reload,
      // and let a second prompt start beside the first.
      this.releaseIfIdle(room);
    });
  }

  private async handleMessage(
    socket: WebSocket,
    room: Room,
    raw: Buffer,
    connection: Connection,
  ): Promise<void> {
    const parsed = clientMessageSchema.safeParse(JSON.parse(raw.toString("utf8")));
    if (!parsed.success) {
      send(socket, {
        type: "error",
        sessionId: room.sessionId,
        code: "bad_request",
        // Said in words: a schema's own wording ("Too small: expected string…") means
        // nothing to the person who pressed Send.
        message:
          parsed.error.issues[0]?.path[0] === "message"
            ? "The message was empty, so it was not sent. Write something to go with it."
            : "The message could not be sent: the app may be out of date. Reload the page and try again.",
        fatal: false,
      });
      return;
    }

    const message = parsed.data;

    if (message.type === "ping") {
      send(socket, { type: "pong" });
      return;
    }

    // Prompting and aborting both change what the agent is doing, so both are
    // writes. A viewer's socket receives events but cannot drive anything.
    if (!roleAtLeast(connection.role, "editor")) {
      send(socket, {
        type: "error",
        sessionId: room.sessionId,
        code: "forbidden",
        message: "Your role on this team is read-only.",
        fatal: false,
      });
      return;
    }

    if (message.type === "new_chat") {
      await this.startNewChat(socket, room);
      return;
    }

    if (message.type === "abort") {
      // Stop means stop: what was said meanwhile stays in the conversation, unanswered.
      room.queued = [];
      room.steered = [];
      room.turn?.abort();
      await this.agent.abort(room.sessionId);
      return;
    }

    await this.runTurn(room, connection.user.id, message.message, {
      provider: message.provider,
      model: message.model,
      attachmentIds: message.attachments,
      skills: message.skills,
      plugins: message.plugins,
      agents: message.agents,
      engineerMode: message.engineerMode,
      architectMode: message.architectMode,
      autoMode: message.autoMode,
      appTools: message.appTools,
      appSkills: message.appSkills,
      notifyWhenDone: message.notifyWhenDone,
    });
  }

  private async runTurn(
    room: Room,
    userId: string,
    prompt: string,
    /** Picked from the chat's own model control, if at all. */
    override: TurnOverride = {},
  ): Promise<void> {
    // Sent while a New chat opens: it belongs to the new chat, so wait for it.
    for (let waited = 0; room.switching && waited < 30_000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (room.turn || room.busy) {
      // Files, `/` picks and settings need a turn of their own; only words join a running one.
      if (
        override.attachmentIds?.length ||
        override.skills?.length ||
        override.plugins?.length ||
        override.agents?.length
      ) {
        this.broadcast(room, {
          type: "error",
          sessionId: room.sessionId,
          code: "conflict",
          message:
            "The agent is working. A message with files or a / pick waits until it is done; words can be sent now.",
          fatal: false,
        });
        return;
      }
      // Like talking to a colleague mid-task: the running turn takes it in before its next step.
      await this.steer(room, userId, prompt);
      return;
    }
    room.busy = true;
    // The chat's settings for this turn, so a message said too late for it is answered the same way.
    if (!override.savedIds) {
      room.settings = {
        provider: override.provider,
        model: override.model,
        engineerMode: override.engineerMode,
        architectMode: override.architectMode,
        autoMode: override.autoMode,
        appTools: override.appTools,
        appSkills: override.appSkills,
        notifyWhenDone: override.notifyWhenDone,
      };
    }
    room.live = { events: [], bytes: 0, full: false, messageIds: new Set() };
    try {
      await this.startTurn(room, userId, prompt, override);
    } finally {
      room.busy = false;
      room.live = { events: [], bytes: 0, full: false, messageIds: new Set() };
      room.steered = [];
      this.answerQueued(room);
    }
  }

  /** What was said too late for the last turn: a turn of its own, now, in the chat's settings. */
  private answerQueued(room: Room): void {
    if (room.busy || room.turn) return;
    const next = room.queued.splice(0);
    if (next.length === 0) {
      this.releaseIfIdle(room);
      return;
    }
    const last = next[next.length - 1] as Said;
    void this.runTurn(room, last.userId, next.map((one) => one.text).join("\n\n"), {
      ...room.settings,
      savedIds: next.map((one) => one.id),
    }).catch((error) => this.log.error(error, "could not answer a message sent mid-turn"));
  }

  /**
   * A message while the agent works: saved where it was said, then handed to the running turn
   * (taken in before its next step). When that turn is already ending, it waits for a turn of
   * its own, straight after.
   */
  private async steer(room: Room, userId: string, prompt: string): Promise<void> {
    const text = prompt.trim().slice(0, 20_000);
    if (!text) return;
    const id = newId("message");
    const message = await this.store.messages.append({
      id,
      sessionId: room.sessionId,
      role: "user",
      content: text,
      thinking: null,
      toolCalls: [],
      attachments: [],
      mentions: null,
      snapshotId: null,
      tokensIn: 0,
      tokensOut: 0,
      createdAt: new Date().toISOString(),
    });
    if (room.busy) {
      // Every tab shows it where it was said; a tab that reconnects gets it from the replay (with
      // where the reply was split), not from the history, which would put it above the reply.
      room.live.messageIds.add(id);
      this.broadcast(room, { type: "reply.said", sessionId: room.sessionId, message });
    }
    // Counted as handed over before the agent answers: its hand-back can arrive first.
    const said: Said = { userId, text, id };
    room.steered.push(said);
    const taken = room.turn
      ? await this.agent.steer(room.sessionId, text).catch(() => false)
      : false;
    if (!taken) {
      const at = room.steered.indexOf(said);
      if (at >= 0) {
        room.steered.splice(at, 1);
        room.queued.push(said);
      }
    }
    // The turn ended while this was on its way: nothing will pick it up, so answer it now.
    this.answerQueued(room);
  }

  private async startTurn(
    room: Room,
    userId: string,
    prompt: string,
    override: TurnOverride = {},
  ): Promise<void> {
    // Resolved before anything is persisted, so a bad attachment id refuses
    // the turn cleanly rather than leaving a user message with a reference
    // to something that never actually made it to the model. An image goes
    // to the model as itself; anything else is inlined as text, refused
    // rather than silently mangled if it is not valid UTF-8.
    const attachmentRefs: AttachmentRef[] = [];
    const imageAttachments: PromptAttachment[] = [];
    let promptForAgent = prompt;
    // Long texts are saved in the app after the turn's snapshot, and the AI reads them there.
    const longTexts: Array<{ filename: string; text: string }> = [];
    if (override.attachmentIds?.length) {
      let inlinedText = "";
      for (const id of override.attachmentIds) {
        const found = await this.attachments.get(room.projectId, id);
        if (!found) {
          this.broadcast(room, {
            type: "error",
            sessionId: room.sessionId,
            code: "bad_request",
            message: "One of the attached files could not be found. Attach it again.",
            fatal: false,
          });
          return;
        }
        attachmentRefs.push(found.ref);
        if (IMAGE_MIME_TYPES.has(found.ref.mimeType)) {
          imageAttachments.push({
            filename: found.ref.filename,
            mimeType: found.ref.mimeType,
            data: found.data.toString("base64"),
          });
          continue;
        }
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(found.data);
        } catch {
          this.broadcast(room, {
            type: "error",
            sessionId: room.sessionId,
            code: "bad_request",
            message:
              `"${found.ref.filename}" isn't an image or a text file Zelyq can read — attach ` +
              "an image, or a plain text file, instead.",
            fatal: false,
          });
          return;
        }
        if (text.length > LONG_PROMPT_CHARS) {
          longTexts.push({ filename: found.ref.filename, text });
          continue;
        }
        inlinedText += `\n\n--- Attached file: ${found.ref.filename} ---\n${text}\n--- End of ${found.ref.filename} ---`;
      }
      promptForAgent = prompt + inlinedText;
    }

    // `/figma <link>` (proposal 068): pull the design from Figma server-side —
    // the token never touches the agent — then run the turn against a directive
    // that points at the written `design/<key>/` bundle, with the replica skill
    // force-woven. Extraction failure reports and starts no turn.
    let figmaSkill: string | undefined;
    const figmaLink = parseFigmaLink(prompt);
    if (figmaLink) {
      if ("error" in figmaLink) {
        this.broadcast(room, {
          type: "error",
          sessionId: room.sessionId,
          code: "bad_request",
          message: figmaLink.error,
          fatal: false,
        });
        return;
      }
      if (!this.figma.enabled) {
        this.broadcast(room, {
          type: "error",
          sessionId: room.sessionId,
          code: "bad_request",
          message:
            "Figma isn't set up on this instance — an operator needs to register a Figma OAuth app (ZELYQ_FIGMA_CLIENT_ID / _SECRET).",
          fatal: false,
        });
        return;
      }
      const result = await this.figma.extract.run({
        fileKey: figmaLink.fileKey,
        nodeId: figmaLink.nodeId,
        userId,
        projectId: room.projectId,
      });
      if (!result.ok || !result.directive) {
        this.broadcast(room, {
          type: "error",
          sessionId: room.sessionId,
          code: "bad_request",
          message: result.error ?? "Figma extraction failed.",
          fatal: false,
        });
        return;
      }
      promptForAgent = figmaLink.rest
        ? `${result.directive}\n\n${figmaLink.rest}`
        : result.directive;
      figmaSkill = "complete-replica-engineering";
      this.activity?.feature("figma", { userId, projectId: room.projectId });
      this.log.info(result.summary ?? "figma extract ok");
    }

    const effectiveSkills = figmaSkill
      ? [...new Set([...(override.skills ?? []), figmaSkill])]
      : override.skills;

    // Persist the user's message before anything can fail, so a crashed turn
    // still leaves a readable transcript. `content` stays exactly what was
    // typed — inlined attachment text is only ever added to what the model
    // sees, never to what the transcript shows was typed.
    const userMessage: Message = {
      id: newId("message"),
      sessionId: room.sessionId,
      role: "user",
      content: prompt,
      thinking: null,
      toolCalls: [],
      attachments: attachmentRefs,
      // Display only — what the composer's `/` menu pointed at. `content`
      // above still holds exactly what was typed. Null when nothing was named.
      mentions:
        effectiveSkills?.length || override.agents?.length || override.plugins?.length
          ? {
              skills: effectiveSkills ?? [],
              agents: override.agents ?? [],
              plugins: override.plugins ?? [],
            }
          : null,
      snapshotId: null,
      tokensIn: 0,
      tokensOut: 0,
      createdAt: new Date().toISOString(),
    };
    // Said mid-turn and saved then: not saved a second time.
    if (!override.savedIds?.length) await this.store.messages.append(userMessage);

    const history = await this.store.messages.listForSession(room.sessionId);
    // Minted for whoever sent this prompt, and sent with it — see `bridgeTokens`
    // in the prompt schema.
    let bridgeTokens: BridgeTokens = {};
    // The AI this turn runs on, named in the reply if it fails ("Gemini stopped with an error").
    let turnProvider: string | undefined;
    try {
      // Provider, model, and key come from settings, so a key entered in the
      // app reaches the agent. Without this the agent can only work when its
      // own environment happens to hold a key, which makes the settings screen
      // look like it does nothing. The live value, always — never a session's
      // own stored one, which is only ever what it happened to be created
      // with and never updates itself. Preferring the stored value over what
      // settings say now would pin every session to its original provider
      // forever.
      // The app's team: its own settings and keys, from here to the end of this turn.
      const projectRow = await this.store.projects.findById(room.projectId);
      const teamId = projectRow?.teamId ?? null;
      this.settings.enterTeam(teamId);
      // Over the team's storage: the agent writes no more until it has room again.
      if (teamId) await this.limits?.check(teamId, "storageMb", 0);
      this.limits?.touch(room.projectId);
      // A paused, read-only or suspended team builds nothing.
      if (teamId) await this.teamStatus?.requireRunnable(teamId);
      // A maintenance window that pauses building: said in its own words.
      await this.maintenance?.requireBuildsAllowed();
      const settingsProvider = await this.settings.value("provider");
      // A pick from the chat's own model control wins over the instance
      // default for this turn onward. Omitted means what it always meant:
      // the live setting.
      // Then the app's own model, kept on the project so it stays the same
      // for everyone on every device — unless its provider has no key here
      // any more, when the team default is better than a turn that fails.
      let appPick: { provider?: string; model?: string } = {};
      if (!override.provider && projectRow?.modelProvider) {
        const usable =
          (await this.settings.apiKeyFor(
            projectRow.modelProvider as typeof settingsProvider,
            teamId,
          )) || (teamId ? await this.settings.serverKeysFor(teamId) : false);
        if (usable) {
          appPick = {
            provider: projectRow.modelProvider,
            ...(projectRow.model ? { model: projectRow.model } : {}),
          };
        }
      }
      const pick = override.provider ? override : appPick;
      const provider = (pick.provider ?? settingsProvider) as typeof settingsProvider;
      const pickedDifferentProvider = provider !== settingsProvider;
      // The team's own key first; the server's only when this team may use it.
      const apiKey = await this.settings.apiKeyFor(provider, teamId);
      const authMode = await this.settings.authModeFor(provider);
      if (!apiKey && teamId && !(await this.settings.serverKeysFor(teamId))) {
        throw noAiKeyError("build");
      }
      // Settings' own `model` and `modelBaseUrl` were configured for
      // whichever provider settings actually names — forwarding either to a
      // different provider picked from the chat would redirect it to a
      // model or endpoint that was never meant for it. Left empty here, the
      // agent falls back to that provider's own registry default.
      //
      // `modelFor` — not `value("model")` — is what handles a connected
      // subscription correctly. A model pinned for whatever provider was
      // configured before (an operator's `ZELYQ_MODEL`, or one typed in by
      // hand) must not ride straight into a newly connected provider's
      // request, but forcing empty unconditionally whenever a subscription
      // is active would also block a model deliberately typed *for* that
      // session. `modelFor` only forces empty when nothing is genuinely
      // stored; a real, deliberate choice always wins regardless of mode.
      const requestedModel =
        pick.model ??
        override.model ??
        (pickedDifferentProvider ? "" : await this.settings.modelFor(provider));
      const model =
        provider === "openai"
          ? await this.settings.resolveOpenAIModel(requestedModel)
          : provider === "anthropic"
            ? await this.settings.resolveAnthropicModel(requestedModel)
            : provider === "google"
              ? await this.settings.resolveGoogleModel(requestedModel)
              : requestedModel;
      const baseUrl =
        provider === "openai"
          ? await this.settings.openAIBaseUrl()
          : provider === "anthropic"
            ? await this.settings.anthropicBaseUrl()
            : provider === "google"
              ? await this.settings.googleBaseUrl()
              : pickedDifferentProvider
                ? ""
                : await this.settings.value("modelBaseUrl");
      // An identity-linked Claude key is rejected without its workspace id.
      // Only meaningful when the turn actually runs on Anthropic.
      const anthropicWorkspaceId =
        provider === "anthropic" ? await this.settings.value("anthropicWorkspaceId") : "";
      // The Settings page's "Reasoning effort" field used to have no effect
      // on any session — every session silently ran on whatever ZELYQ_EFFORT
      // the agent process happened to boot with. Read and forwarded now the
      // same way model/provider already are.
      const effort = await this.settings.value("effort");

      // If this project has a linked Supabase resource, hand
      // the agent a session-scoped capability to apply migrations through the
      // server, plus the project's PUBLIC config for its preview. No secret.
      const [bridgeToken, supabasePreviewEnv, imageGenerate, videoGenerate] = await Promise.all([
        this.supabase.bridge.mint(room.sessionId, room.projectId, userId),
        this.supabase.resolvePreviewEnv(room.projectId),
        // Null unless this project has image generation switched on AND the
        // instance has a provider configured.
        this.imageGeneration.bridge.mint(room.sessionId, room.projectId, userId),
        // Null unless this project has video generation switched on AND a
        // provider is configured. A separate permission from images.
        this.videoGeneration.bridge.mint(room.sessionId, room.projectId, userId),
      ]);
      // Without a generation grant the agent still gets a library token: it can
      // list and place what the person already made in Studio, which costs
      // nothing, but every route that calls a provider refuses it.
      const imageToken =
        imageGenerate ??
        (await this.imageGeneration.bridge.mintLibrary(room.sessionId, room.projectId, userId));
      const videoToken =
        videoGenerate ??
        (await this.videoGeneration.bridge.mintLibrary(room.sessionId, room.projectId, userId));
      const previewToken = this.supabase.backend?.mint(room.sessionId, room.projectId, userId);
      bridgeTokens = {
        ...(bridgeToken ? { supabase: bridgeToken } : {}),
        ...(previewToken ? { preview: previewToken } : {}),
        ...(imageToken ? { image: imageToken } : {}),
        ...(videoToken ? { video: videoToken } : {}),
      };

      // Which stack this project is on, so the agent's prompt describes
      // the right one and (for Expo) force-weaves the RN skill. A vite-react
      // project resolves to `{ template: "vite-react" }` with no `stack` and
      // the agent's default line, byte-identical to before.
      const stackInfo = await this.projects.stackFor(room.projectId);
      const teamSkills = teamId ? await this.teamSkills?.forSession(teamId) : null;

      const state = await this.agent.ensureSession({
        sessionId: room.sessionId,
        projectId: room.projectId,
        provider,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        engineerMode: override.engineerMode ?? false,
        architectMode: override.architectMode ?? false,
        autoMode: override.autoMode ?? false,
        // Off unless switched on for this chat; on, it brings the tools recorded for the app.
        ...(override.appTools
          ? { appTools: { approved: await this.recordedAppTools(room.projectId) } }
          : {}),
        // The skills the team installed: read from the team's own folder, on the next message.
        ...(teamSkills ? { teamSkills } : {}),
        // On unless switched off for the app; on, it brings the skills recorded for the app.
        ...(override.appSkills !== false
          ? { appSkills: { skills: await this.recordedAppSkills(room.projectId) } }
          : {}),
        // Always sent, even empty: the key comes from Settings (typed or
        // from Vault) and nowhere else. Omitting it would let the agent fall
        // back to whatever key its own environment happens to hold.
        apiKey: apiKey ?? "",
        ...(authMode !== "api_key" ? { authMode } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(anthropicWorkspaceId ? { anthropicWorkspaceId } : {}),
        ...(bridgeToken
          ? { supabaseBridge: { url: this.supabase.serverInternalUrl, token: bridgeToken } }
          : {}),
        ...(imageToken
          ? {
              imageBridge: {
                url: this.imageGeneration.serverInternalUrl,
                token: imageToken,
                generate: Boolean(imageGenerate),
              },
            }
          : {}),
        ...(videoToken
          ? {
              videoBridge: {
                url: this.videoGeneration.serverInternalUrl,
                token: videoToken,
                generate: Boolean(videoGenerate),
              },
            }
          : {}),
        ...(Object.keys(supabasePreviewEnv).length > 0 ? { supabasePreviewEnv } : {}),
        ...(previewToken
          ? { previewBridge: { url: this.supabase.serverInternalUrl, token: previewToken } }
          : {}),
        template: stackInfo.template,
        ...(stackInfo.stack ? { stack: stackInfo.stack } : {}),
        ...(stackInfo.agentSkill ? { agentSkill: stackInfo.agentSkill } : {}),
        ...(stackInfo.projectName ? { projectName: stackInfo.projectName } : {}),
        ...(stackInfo.projectDescription
          ? { projectDescription: stackInfo.projectDescription }
          : {}),
        // Everything except the message(s) this prompt is.
        history: history.filter(
          (row) =>
            !(override.savedIds?.length ? override.savedIds : [userMessage.id]).includes(row.id),
        ),
      });
      // Keeps the stored row an honest record of what actually ran, rather
      // than what it happened to be created with — the same gap that let
      // this go unnoticed in the first place.
      await this.store.sessions.setModel(room.sessionId, state.provider, state.model);
      turnProvider = state.provider;
    } catch (error) {
      // Setup failures are the ones users actually hit (no API key, agent
      // down). Reporting the agent's own message beats letting the turn fail
      // later with a misleading 404 from a session that was never created.
      this.activity?.record("agent.build_finished", {
        userId,
        projectId: room.projectId,
        detail: {
          ok: false,
          reason:
            (error as { details?: { reason?: string } }).details?.reason ??
            (error as { code?: string }).code ??
            "setup_failed",
        },
      });
      this.broadcast(room, {
        type: "error",
        sessionId: room.sessionId,
        code: (error as { code?: string }).code ?? "runtime_unavailable",
        message: (error as Error).message,
        fatal: false,
        ...((error as { details?: { reason?: string } }).details?.reason
          ? { reason: (error as { details: { reason: string } }).details.reason }
          : {}),
      });
      // Kept as the reply, so a reload shows why instead of a message nobody answered.
      await this.store.messages
        .append({
          id: newId("message"),
          sessionId: room.sessionId,
          role: "assistant",
          content: setupNote((error as Error).message),
          thinking: null,
          toolCalls: [],
          attachments: [],
          snapshotId: null,
          tokensIn: 0,
          tokensOut: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          usageSchema: 1,
          createdAt: new Date().toISOString(),
        })
        .catch((saveError) => this.log.error(saveError, "could not save why a turn did not start"));
      return;
    }

    room.turn = new AbortController();
    await this.store.sessions.setStatus(room.sessionId, "running");
    await this.store.projects.setStatus(room.projectId, "building");

    // Product activity: a message to the agent, and later how the work ended.
    const turnStarted = Date.now();
    const turnMode = override.autoMode
      ? "auto"
      : override.architectMode
        ? "architect"
        : override.engineerMode
          ? "engineer"
          : "chat";
    let turnOk = true;
    let turnEnded = false;
    let turnReason: string | undefined;
    this.activity?.record("agent.message", {
      userId,
      projectId: room.projectId,
      detail: { mode: turnMode },
    });

    // Copy the project before the agent touches it, so this turn can be undone.
    // A failure here must not stop the turn — the user asked for work, not for a
    // backup — so the turn simply becomes one that cannot be undone, and says so.
    let snapshotId: string | null = null;
    try {
      const snapshot = await this.projects.snapshot(
        room.projectId,
        `Before: ${prompt.slice(0, 120)}`,
      );
      snapshotId = snapshot.id;
    } catch (error) {
      this.log.error(error, "could not snapshot before the turn");
    }

    // A long message goes into the app as a file the AI reads (see long-prompt.ts). Written after
    // the snapshot, so undoing the turn also takes the file away. Should saving fail, the text is
    // given to the AI the old way, in the message: the request is never lost.
    if (longTexts.length) {
      const at = new Date();
      const used = new Set<string>();
      const saved: Array<{ filename: string; path: string; lines: number }> = [];
      for (const one of longTexts) {
        const path = promptPath(one.filename, at, (candidate) => used.has(candidate));
        used.add(path);
        try {
          await this.projects.writeText(room.projectId, path, one.text);
          saved.push({ filename: one.filename, path, lines: one.text.split(/\r?\n/).length });
        } catch (error) {
          this.log.error(error, "could not save a long message in the app");
          promptForAgent += `\n\n--- Attached file: ${one.filename} ---\n${one.text}\n--- End of ${one.filename} ---`;
        }
      }
      if (saved.length) promptForAgent += longPromptNote(saved);
    }

    // Real, ordinary git, alongside the snapshot above. Same best-effort
    // posture: a project's own git history existing is a
    // courtesy, not something a turn should ever fail over.
    try {
      await this.projects.ensureGitRepo(room.projectId);
    } catch (error) {
      this.log.error(error, "could not initialise git for the project");
    }

    // The one git condition that *does* stop a turn. An unfinished merge or a
    // tree with conflict markers in it is not a state to let an agent write
    // into: it would edit half-merged files, and the commit at the end of the
    // turn would put the markers into the history and then into a
    // collaborator's checkout. Best-effort everywhere else, deliberately
    // blocking here.
    try {
      await this.projects.git.assertCommittable(room.projectId);
    } catch (error) {
      this.broadcast(room, {
        type: "error",
        sessionId: room.sessionId,
        code: "git_conflict",
        message: (error as Error).message,
        fatal: false,
      });
      await this.store.sessions.setStatus(room.sessionId, "idle");
      await this.store.projects.setStatus(room.projectId, "ready");
      room.turn = null;
      return;
    }

    // One message per agent turn. A prompt is usually exactly one turn, but an
    // Auto Mode run streams several — one per pass — down the same request.
    // Building a single message across all of them repeated every earlier
    // pass's text inside each later one, saved the whole run as one message,
    // and counted only the last pass's tokens (each overwrote the one before).
    const newAssistant = (snapshot: string | null): Message => ({
      id: newId("message"),
      sessionId: room.sessionId,
      role: "assistant",
      content: "",
      thinking: null,
      toolCalls: [],
      attachments: [],
      snapshotId: snapshot,
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      usageSchema: 1,
      createdAt: new Date().toISOString(),
    });
    let assistant = newAssistant(snapshotId);
    // The id the page streams the reply under (the agent's), for text the gateway adds to it.
    let streamingId = "";
    let toolCalls = new Map<string, ToolCall>();
    let turnsSeen = 0;
    // A turn's usage figures are running totals. When a reply is split (the person said something
    // mid-turn), the part already saved keeps what it used; the next part counts only the rest.
    let counted = { in: 0, out: 0, read: 0, write: 0 };
    // Set once a reply was split: a part that then says and does nothing is not saved (an empty
    // bubble). `earlierParts` is what the finished parts said, for "tell me when it is done".
    let afterSplit = false;
    let earlierParts = "";
    const isEmpty = () => !assistant.content && !assistant.thinking && toolCalls.size === 0;
    // Whether `assistant` is already saved — set at each turn's end, cleared
    // when the next turn begins, so the `finally` below saves only a turn that
    // ended without one (an abort, an error mid-stream).
    let saved = false;
    // Whether `assistant` has a row yet. The message is written while the turn
    // runs, not only when it ends: a restart mid-turn used to lose everything
    // the agent had said and done, and startup can only mark a turn
    // interrupted if something of it is there.
    let written = false;
    let lastCheckpoint = 0;
    let checkpointTimer: NodeJS.Timeout | null = null;
    // One write at a time, in order: a checkpoint still running must not land
    // after the final save and put back an older copy.
    let writing: Promise<void> = Promise.resolve();
    const writeNow = async (): Promise<void> => {
      // Persist without the whole-file bodies in write_file / edit_file inputs:
      // the transcript never shows them, and a session rebuilt from this
      // history would otherwise recarry ~68% of the tool-call bytes for content
      // that is already on disk. The live broadcast kept the full copy.
      assistant.toolCalls = stripHeavyToolInputs([...toolCalls.values()]);
      if (!written && afterSplit && isEmpty()) return;
      if (!written) {
        written = true;
        room.live.messageIds.add(assistant.id);
        await this.store.messages.append(assistant);
        return;
      }
      await this.store.messages.update(assistant.id, {
        content: assistant.content,
        thinking: assistant.thinking,
        toolCalls: assistant.toolCalls,
        tokensIn: assistant.tokensIn,
        tokensOut: assistant.tokensOut,
        cacheReadTokens: assistant.cacheReadTokens,
        cacheCreationTokens: assistant.cacheCreationTokens,
        usageSchema: assistant.usageSchema,
      });
    };
    const write = (): Promise<void> => {
      const next = writing.then(writeNow);
      writing = next.catch(() => undefined);
      return next;
    };
    /**
     * Saves the reply so far at most every few seconds — on a timer, so a turn
     * that goes quiet (a long install, a slow model) still has its last words
     * saved. Never a reason to fail the turn.
     */
    const checkpoint = (): void => {
      if (saved || checkpointTimer) return;
      const wait = Math.max(0, CHECKPOINT_MS - (Date.now() - lastCheckpoint));
      checkpointTimer = setTimeout(() => {
        checkpointTimer = null;
        if (saved) return;
        lastCheckpoint = Date.now();
        write().catch((error) => this.log.error(error, "could not save the turn so far"));
      }, wait);
    };
    const save = async (): Promise<void> => {
      if (checkpointTimer) clearTimeout(checkpointTimer);
      checkpointTimer = null;
      if (saved) return;
      saved = true;
      await write();
      await this.store.sessions.addUsage(room.sessionId, assistant.tokensIn, assistant.tokensOut);
    };

    try {
      for await (let event of this.agent.prompt(
        room.sessionId,
        promptForAgent,
        room.turn.signal,
        imageAttachments,
        effectiveSkills,
        override.plugins,
        override.agents,
        bridgeTokens,
        snapshotId ?? undefined,
      )) {
        if (event.type === "turn.end") turnEnded = true;
        if (event.type === "error") {
          turnOk = false;
          turnReason ??= (event as { code?: string }).code;
        }
        // The agent builds its own copy of the finished message, and it does not
        // know about the snapshot this server took before the turn. Broadcasting
        // the agent's copy meant the undo control only appeared after a reload.
        // A later turn in the same request is an Auto Mode pass. It gets a
        // message of its own, and an undo point of its own taken now — between
        // passes — so "Undo this turn" on it rolls back that pass alone.
        if (event.type === "turn.start") {
          streamingId = event.messageId;
          turnsSeen += 1;
          if (turnsSeen > 1) {
            // A pass that ended in an error sends no `turn.end`, and Auto Mode
            // can still carry on after it. Keep what it did before starting
            // the next one — found in review: its text, tool calls and tokens
            // were dropped.
            await save();
            let passSnapshot: string | null = null;
            try {
              passSnapshot = (
                await this.projects.snapshot(room.projectId, `Before: Auto Mode pass ${turnsSeen}`)
              ).id;
            } catch (error) {
              this.log.error(error, "could not snapshot before an Auto Mode pass");
            }
            assistant = newAssistant(passSnapshot);
            toolCalls = new Map<string, ToolCall>();
            saved = false;
            written = false;
            lastCheckpoint = 0;
            counted = { in: 0, out: 0, read: 0, write: 0 };
            afterSplit = false;
            earlierParts = "";
          }
        }

        // A reply never ends blank or unexplained: an error, a stop or silence is said in it,
        // live (as text, before the event that ends the reply) and in what is saved.
        if (event.type === "error" || event.type === "aborted") {
          const note =
            event.type === "aborted"
              ? stoppedNote([...toolCalls.values()])
              : errorNote(event.code, event.message, turnProvider);
          if (note && !(afterSplit && isEmpty() && event.type === "aborted")) {
            assistant.content = withNote(assistant.content, note);
            if (!saved) {
              this.broadcast(room, {
                type: "text.delta",
                sessionId: room.sessionId,
                messageId: streamingId,
                text: assistant.content === note ? note : `\n\n${note}`,
              });
            } else if (written) {
              // Said after the reply was saved (an Auto Mode stop): added to the saved reply.
              await write();
            }
          }
        }
        if (event.type === "turn.end" && !assistant.content.trim() && !(afterSplit && isEmpty())) {
          assistant.content = noWordsNote([...toolCalls.values()]);
        }

        if (event.type === "turn.end") {
          assistant.toolCalls = [...toolCalls.values()];
          this.broadcast(room, { ...event, message: { ...assistant } });
          await save();
          continue;
        }

        // A tool the agent made for this app: its fingerprint is recorded, so it loads again in a
        // later chat with app tools on, and only while its files still match.
        if (event.type === "notice" && event.code === "app_tool_made") {
          await this.recordAppTool(room.projectId, event.message).catch((error) =>
            this.log.error(error, "could not record an app tool"),
          );
          continue;
        }

        // A skill the agent saved for this app: checked again here, then recorded, so later chats
        // read it.
        if (event.type === "notice" && event.code === "app_skill_made") {
          await this.recordAppSkill(room.projectId, event.message).catch((error) =>
            this.log.error(error, "could not record an app skill"),
          );
          continue;
        }

        // How a mid-turn message fared is the gateway's business, not a banner for the page.
        if (event.type === "notice" && event.code.startsWith("steer_")) {
          if (event.code === "steer_taken") {
            // Taken in: finish the reply here, so what the agent says next sits under the
            // person's message instead of inside a reply that began before it.
            const taken = room.steered.splice(0, Number(event.message) || 0);
            let finished: Message | undefined;
            if (!isEmpty()) {
              await save();
              finished = { ...assistant, toolCalls: [...toolCalls.values()] };
              earlierParts += `${assistant.content}\n\n`;
              counted = {
                in: counted.in + assistant.tokensIn,
                out: counted.out + assistant.tokensOut,
                read: counted.read + (assistant.cacheReadTokens ?? 0),
                write: counted.write + (assistant.cacheCreationTokens ?? 0),
              };
              // An undo point of its own, as an Auto Mode pass has: the work after the message
              // can be undone and compared without the work before it.
              let splitSnapshot: string | null = null;
              const label = taken[0]?.text.replace(/\s+/g, " ").slice(0, 60) || "your message";
              try {
                splitSnapshot = (await this.projects.snapshot(room.projectId, `Before: ${label}`))
                  .id;
              } catch (error) {
                this.log.error(error, "could not snapshot where a reply was split");
              }
              assistant = newAssistant(splitSnapshot);
              toolCalls = new Map<string, ToolCall>();
              saved = false;
              written = false;
              lastCheckpoint = 0;
              afterSplit = true;
            } else {
              // Nothing said yet: the reply simply starts after the message.
              const createdAt = new Date().toISOString();
              assistant.createdAt = createdAt;
              const id = assistant.id;
              writing = writing
                .then(() => (written ? this.store.messages.update(id, { createdAt }) : undefined))
                .catch(() => undefined);
            }
            this.broadcast(room, {
              type: "reply.split",
              sessionId: room.sessionId,
              ...(finished ? { message: finished } : {}),
              nextMessageId: assistant.id,
              taken: taken.map((one) => one.id).filter(Boolean),
            });
          }
          if (event.code === "steer_left") {
            let left: string[] = [];
            try {
              left = JSON.parse(event.message) as string[];
            } catch {
              left = [];
            }
            // Handed back: answered by a turn of their own, as whoever said each.
            for (const text of left) {
              const at = room.steered.findIndex((one) => one.text === text);
              const said = at >= 0 ? room.steered.splice(at, 1)[0] : undefined;
              room.queued.push(said ?? { userId, text, id: "" });
            }
          }
          continue;
        }

        // Pictures a step took for the person: kept as attachments of the app, so the event,
        // the replay and the saved history carry their ids, never the images.
        if (event.type === "tool.end" && event.call.shots?.some((shot) => shot.data)) {
          event = { ...event, call: await this.keepShots(room.projectId, event.call) };
        }

        this.broadcast(room, event);

        switch (event.type) {
          case "text.delta":
            // A part after a split starts at its first words, not at a paragraph break.
            assistant.content +=
              afterSplit && !assistant.content ? event.text.trimStart() : event.text;
            break;
          case "text.retract":
            assistant.content = assistant.content.slice(
              0,
              Math.max(0, assistant.content.length - event.chars),
            );
            break;
          case "thinking.delta":
            assistant.thinking = (assistant.thinking ?? "") + event.text;
            break;
          case "tool.start":
          case "tool.end":
            toolCalls.set(event.call.id, event.call);
            break;
          case "usage":
            // This turn's figures, NOT the session-cumulative `tokensIn` /
            // `tokensOut` the live gauge uses. Storing the cumulative here and
            // then ADDING it to the session total below made
            // `sessions.tokens_in` grow with the square of the turn count —
            // historical rows are ~2.1x inflated and cannot be rebaselined.
            // The `??` keeps an older agent talking to a newer server working,
            // at the old (wrong) behaviour rather than at zero.
            assistant.tokensIn = Math.max(0, (event.turnTokensIn ?? event.tokensIn) - counted.in);
            assistant.tokensOut = Math.max(
              0,
              (event.turnTokensOut ?? event.tokensOut) - counted.out,
            );
            assistant.cacheReadTokens = Math.max(
              0,
              (event.turnCacheReadTokens ?? 0) - counted.read,
            );
            assistant.cacheCreationTokens = Math.max(
              0,
              (event.turnCacheCreationTokens ?? 0) - counted.write,
            );
            assistant.usageSchema = event.turnTokensIn === undefined ? 0 : 1;
            break;
          default:
            break;
        }
        checkpoint();
      }
    } catch (error) {
      turnOk = false;
      turnReason ??= "internal";
      this.errors?.capture(error, { route: "agent turn", userId });
      const note = errorNote("internal", (error as Error).message, turnProvider);
      if (note && !saved) {
        assistant.content = withNote(assistant.content, note);
        this.broadcast(room, {
          type: "text.delta",
          sessionId: room.sessionId,
          messageId: streamingId,
          text: assistant.content === note ? note : `\n\n${note}`,
        });
      }
      this.broadcast(room, {
        type: "error",
        sessionId: room.sessionId,
        code: "internal",
        message: (error as Error).message,
        fatal: false,
      });
    } finally {
      // A turn that never reached its end (aborted, or the stream failed) is
      // still saved, so what it did stays in the transcript.
      await save();
      await this.store.sessions.setStatus(room.sessionId, "idle");
      await this.store.projects.setStatus(room.projectId, "ready");
      if (this.activity) {
        const session = await this.store.sessions.findById(room.sessionId).catch(() => null);
        this.activity.record("agent.build_finished", {
          userId,
          projectId: room.projectId,
          detail: {
            ok: turnOk && turnEnded && !room.turn?.signal.aborted,
            seconds: (Date.now() - turnStarted) / 1000,
            provider: session?.provider,
            mode: turnMode,
            reason: room.turn?.signal.aborted
              ? "stopped"
              : turnOk && turnEnded
                ? undefined
                : (turnReason ?? "no_end"),
          },
        });
      }
      // Best-effort, same as ensureGitRepo above — a commit is a courtesy
      // on top of the turn, never a reason to have failed it.
      try {
        const commit = await this.projects.commitTurn(room.projectId, prompt);
        // Pipelines that run "when the app changes" start now (never failing the turn).
        if (commit.committed) {
          void this.appChanged?.(room.projectId).catch((error) =>
            this.log.error(error, "could not start the app's pipelines"),
          );
        }
        // Said now rather than discovered at push time. The count costs no
        // network — it reads refs already fetched — so a turn never waits on a
        // git host to produce it, and somebody collaborating finds out that the
        // remote moved on while they still have the context of what they just
        // asked for.
        if (commit.committed && commit.behind > 0) {
          this.broadcast(room, {
            type: "notice",
            sessionId: room.sessionId,
            code: "git_behind",
            message:
              `The remote has ${commit.behind} commit(s) this project does not have yet. Pull ` +
              "them in before pushing, or the push will be refused.",
          });
        }
      } catch (error) {
        this.log.error(error, "could not commit the turn's changes");
      }
      if (override.notifyWhenDone && this.notifyDone) {
        const outcome = room.turn?.signal.aborted
          ? "stopped"
          : turnOk && turnEnded
            ? "done"
            : "failed";
        void this.notifyDone({
          userId,
          projectId: room.projectId,
          outcome,
          reply: `${earlierParts}${assistant.content}`.trim(),
        }).catch((error) => this.log.error(error, "could not tell the person the turn ended"));
      }
      room.turn = null;
    }
  }

  /**
   * At startup, every session still marked running was cut off by the
   * restart: nothing in this process is running it. Its reply so far is kept
   * and marked interrupted (or one saying so is added, if the restart came
   * before the first word), and the session and project are released — a
   * project left "building" refused outside agents for good.
   */
  async recoverInterruptedTurns(): Promise<number> {
    const stranded = await this.store.sessions.listByStatus("running");
    for (const session of stranded) {
      try {
        const last = await this.store.messages.lastForSession(session.id);
        if (last?.role === "assistant") {
          if (!last.content.includes(INTERRUPTED_NOTE)) {
            const content = last.content.trim()
              ? `${last.content.trimEnd()}\n\n${INTERRUPTED_NOTE}`
              : INTERRUPTED_NOTE;
            await this.store.messages.update(last.id, { content });
          }
        } else if (last) {
          await this.store.messages.append({
            id: newId("message"),
            sessionId: session.id,
            role: "assistant",
            content: INTERRUPTED_NOTE,
            thinking: null,
            toolCalls: [],
            attachments: [],
            snapshotId: null,
            tokensIn: 0,
            tokensOut: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            usageSchema: 1,
            createdAt: new Date().toISOString(),
          });
        }
        await this.store.sessions.setStatus(session.id, "idle");
        const project = await this.store.projects.findById(session.projectId);
        if (project?.status === "building") {
          await this.store.projects.setStatus(session.projectId, "ready");
        }
      } catch (error) {
        this.log.error(error, "could not recover an interrupted turn");
      }
    }
    if (stranded.length) {
      this.log.info(`marked ${stranded.length} turn(s) cut off by the restart as interrupted`);
    }
    return stranded.length;
  }

  /**
   * Closes the app's chat and starts a clean one: the agent begins again from the app's files,
   * README and app skills, not the old transcript. The old chat stays readable (Earlier chats).
   * Every tab on the app moves to the new chat together.
   */
  private async startNewChat(socket: WebSocket, room: Room): Promise<void> {
    // Claimed before the first await: two clicks (or two tabs) open one new chat, not two.
    if (room.switching) return;
    room.switching = true;
    try {
      await this.switchChat(socket, room);
    } finally {
      room.switching = false;
    }
  }

  private async switchChat(socket: WebSocket, room: Room): Promise<void> {
    // A reply that just ended is still being saved (its commit and snapshot) for a moment:
    // wait for that instead of telling the person the agent is still working.
    for (let waited = 0; (room.busy || room.turn) && waited < 20_000; waited += 100) {
      const session = await this.store.sessions.findById(room.sessionId);
      if (session?.status === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (room.busy || room.turn) {
      send(socket, {
        type: "error",
        sessionId: room.sessionId,
        code: "conflict",
        message: "The agent is still working. Stop it or let it finish, then start a new chat.",
        fatal: false,
      });
      return;
    }
    const old = room.sessionId;
    await this.store.sessions.setStatus(old, "closed");
    const session = await this.projects.ensureSession(room.projectId);
    room.sessionId = session.id;
    room.queued = [];
    room.steered = [];
    room.live = { events: [], bytes: 0, full: false, messageIds: new Set() };
    // The agent's copy of the old conversation is not needed any more.
    void this.agent.destroySession(old);
    const fresh = JSON.stringify({
      type: "connected",
      sessionId: session.id,
      projectId: room.projectId,
      history: [],
      fresh: true,
    });
    for (const one of room.sockets) {
      if (one.readyState === one.OPEN) one.send(fresh);
    }
  }

  private roomFor(projectId: string, sessionId: string): Room {
    const existing = this.rooms.get(projectId);
    if (existing) return existing;
    const room: Room = {
      projectId,
      sessionId,
      sockets: new Set(),
      turn: null,
      busy: false,
      live: { events: [], bytes: 0, full: false, messageIds: new Set() },
      queued: [],
      steered: [],
      settings: {},
    };
    this.rooms.set(projectId, room);
    return room;
  }

  /**
   * Files changed by something other than this room's own turn — an outside
   * agent through the agent gateway. Anyone with the app open refreshes the
   * tree and open editors, the same way they do after a turn.
   */
  notifyFilesChanged(projectId: string, paths: string[]): void {
    const room = this.rooms.get(projectId);
    if (room) this.broadcast(room, { type: "files.changed", sessionId: room.sessionId, paths });
  }

  /** The tools the agent made for an app, as recorded (name + fingerprint of its files). */
  private async recordedAppTools(
    projectId: string,
  ): Promise<Array<{ name: string; hash: string }>> {
    const raw = await this.store.settings.get(appToolsKey(projectId));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as Array<{ name?: unknown; hash?: unknown }>;
      return parsed
        .filter(
          (entry): entry is { name: string; hash: string } =>
            typeof entry.name === "string" && typeof entry.hash === "string",
        )
        .slice(0, 10);
    } catch {
      return [];
    }
  }

  private async recordAppTool(projectId: string, message: string): Promise<void> {
    const made = JSON.parse(message) as { name?: unknown; hash?: unknown };
    if (typeof made.name !== "string" || typeof made.hash !== "string") return;
    if (!/^[a-z][a-z0-9_]{1,30}$/.test(made.name) || !/^[a-f0-9]{64}$/.test(made.hash)) return;
    const kept = (await this.recordedAppTools(projectId)).filter((tool) => tool.name !== made.name);
    await this.store.settings.set(
      appToolsKey(projectId),
      JSON.stringify([...kept, { name: made.name, hash: made.hash }].slice(-10)),
    );
  }

  /** The skills the agent saved for an app, as recorded — only ones that still pass the checks. */
  private async recordedAppSkills(projectId: string): Promise<AppSkill[]> {
    return parseRecordedAppSkills(await this.store.settings.get(appSkillsKey(projectId)));
  }

  private async recordAppSkill(projectId: string, message: string): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(message);
    } catch {
      return;
    }
    // The agent checked it; the server checks again, since what it records reaches later chats.
    const skill = parseAppSkill(raw);
    if (typeof skill === "string") {
      this.log.info(`refused an app skill for ${projectId}: ${skill}`);
      return;
    }
    const recorded = await this.recordedAppSkills(projectId);
    const kept = recorded.filter((entry) => entry.name !== skill.name);
    if (kept.length >= MAX_APP_SKILLS) {
      // Another chat filled the app's places first. This chat's session no longer matches the
      // records, so its next turn starts afresh with what was kept.
      this.log.info(
        `app skill ${skill.name} not recorded for ${projectId}: the app has ${MAX_APP_SKILLS}`,
      );
      return;
    }
    await this.store.settings.set(appSkillsKey(projectId), JSON.stringify([...kept, skill]));
  }

  /** A step's pictures stored with the app; each keeps its id and what it shows. */
  private async keepShots(projectId: string, call: ToolCall): Promise<ToolCall> {
    const shots: NonNullable<ToolCall["shots"]> = [];
    const teamId = (await this.store.projects.findById(projectId))?.teamId;
    // A team at its storage limit gets no pictures: they must never be why a turn is refused.
    const roomLeft = teamId
      ? await this.limits?.check(teamId, "storageMb", 0).then(
          () => true,
          () => false,
        )
      : true;
    if (roomLeft === false) return { ...call, shots };
    for (const shot of call.shots ?? []) {
      if (!shot.data) {
        if (shot.id) shots.push(shot);
        continue;
      }
      try {
        const ref = await this.attachments.storeShot(projectId, {
          width: shot.width,
          height: shot.height,
          mimeType: shot.mimeType ?? "image/jpeg",
          data: shot.data,
        });
        if (!ref) continue;
        const { data: _data, mimeType: _mimeType, ...kept } = shot;
        shots.push({ ...kept, id: ref.id });
      } catch (error) {
        // A picture is a courtesy: the step and the turn go on without it.
        this.log.error(error, "could not keep a screenshot");
      }
    }
    return { ...call, shots };
  }

  private broadcast(room: Room, event: AgentEvent): void {
    const payload = JSON.stringify(event);
    if (room.busy) {
      // A take-back is always kept, even once the words are no longer: a reconnecting tab
      // then shows too little until the turn ends (the page never cuts below nothing), never
      // the words that were taken back.
      const isText = event.type === "text.delta" || event.type === "thinking.delta";
      if (room.live.bytes + payload.length > LIVE_REPLAY_MAX_BYTES) room.live.full = true;
      if (!room.live.full || !isText) {
        room.live.events.push(payload);
        room.live.bytes += payload.length;
      }
    }
    for (const socket of room.sockets) {
      if (socket.readyState === socket.OPEN) socket.send(payload);
    }
  }

  /** A room with nobody watching and no turn running is forgotten. */
  private releaseIfIdle(room: Room): void {
    if (
      room.sockets.size === 0 &&
      !room.busy &&
      !room.turn &&
      this.rooms.get(room.projectId) === room
    ) {
      this.rooms.delete(room.projectId);
    }
  }
}

function send(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
}
