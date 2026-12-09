import cors from "@fastify/cors";
import {
  type AgentEvent,
  createAgentSessionSchema,
  encodeSse,
  isZelyqError,
  promptSchema,
  toError,
  ZelyqError,
} from "@zelyq/core";
import { createRuntimeDriver, type RuntimeDriver } from "@zelyq/runtime";
import { capturePage, findTool } from "@zelyq/tools";
import Fastify, { type FastifyInstance, LogController } from "fastify";
import { ZodError } from "zod";
import { assetSessionOptions } from "./assets.js";
import type { AgentConfig } from "./config.js";
import { oneShotSchema, runOneShot } from "./one-shot.js";
import { opsTurnSchema, runOpsTurn, steerOpsTurn } from "./ops-turn.js";
import {
  apiKeyFromEnv,
  baseUrlFor,
  defaultModelFor,
  PROVIDERS,
  type ProviderFactory,
  speaksOpenAIDialect,
} from "./providers/index.js";
import { AgentSession } from "./session.js";
import { teamSkillOptions } from "./skills.js";
import { registerStoreArtRoutes } from "./store-art.js";

export interface AgentServer {
  app: FastifyInstance;
  runtime: RuntimeDriver;
  close(): Promise<void>;
}

export interface AgentServerDeps {
  /** Overridable so tests can exercise the full turn without a network. */
  providerFactory?: ProviderFactory;
  /** Names of any tools loaded from `ZELYQ_PLUGIN_DIR`. Surfaced on `/health`
   * so an instance admin can confirm a plugin actually loaded from the UI
   * instead of reading the agent's own boot log. */
  pluginNames?: string[];
  /** MCP tool names, already namespaced by server. */
  mcpToolNames?: string[];
  /** Every loaded skill, name/description for the prompt catalog and full
   * body for the guaranteed `/`-selected weaving. The one existing reader
   * (`/health`'s badge list) reads `.name` off each entry. `resources` is
   * each skill's deeper-file listing, resolved once at boot in `index.ts`
   * (the one place with legitimate access to a skill's directory), used only
   * when Engineer Mode wires this skill's body straight into a system prompt
   * instead of through a live `use_skill` call. */
  skills?: Array<{ name: string; description: string; body: string; resources?: string[] }>;
  /** Design references for the Architect's DESIGN.md step and the Designer
   * child. `agentMd` is the UI-craft checklist the verifier enforces. */
  designRefCatalog?: Array<{ slug: string; description: string }>;
  designRefCatalogText?: string;
  agentMd?: string | null;
  /** The AI provider knowledge catalog (slug + one-liner each), for an
   * AI build. `aiProviderCatalogText` is the pre-rendered list;
   * `aiProvidersAgentMd` is the integration MUST/SHOULD/NEVER checklist, both
   * rendered as `<ai_providers>` in the Architect / Engineer prompts. */
  aiProviderCatalog?: Array<{ slug: string; description: string }>;
  aiProviderCatalogText?: string;
  aiProvidersAgentMd?: string | null;
}

/** The one skill Engineer Mode is allowed to guarantee — not a generic
 * "any skill" mechanism. */
const ENGINEER_MODE_SKILL_NAME = "senior-software-engineering";
const ARCHITECT_MODE_SKILL_NAME = "report-page-design";

export function buildAgentServer(config: AgentConfig, deps: AgentServerDeps = {}): AgentServer {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      transport: config.isProduction
        ? undefined
        : { target: "pino-pretty", options: { colorize: true } },
    },
    // Turns can run for many minutes; the default socket timeout would cut the
    // SSE stream mid-answer.
    connectionTimeout: 0,
    // Fastify's own default is 1MB — far under the 8MB attachment cap once
    // an image is base64-encoded (~33% larger) and sitting inside the rest
    // of the prompt payload the server forwards here. Matches the server's
    // own bodyLimit (`app.ts`), which exists for the same reason. Left at
    // the default, an attached screenshot 500s with no useful message.
    bodyLimit: 16 * 1024 * 1024,
    // The UI polls preview status on a timer, and Fastify's per-request logging
    // turns that into ~20 lines every few seconds — enough to bury a real
    // error. Errors and explicit log calls still come through; set
    // LOG_LEVEL=debug for the request firehose when you actually want it.
    logController: new LogController({ disableRequestLogging: !isVerbose(config.logLevel) }),
    requestTimeout: 0,
  });

  const runtime = createRuntimeDriver(config.runtime);
  const sessions = new Map<string, AgentSession>();

  app.register(cors, { origin: config.corsOrigin, methods: ["GET", "POST", "DELETE"] });

  app.setErrorHandler((error, _request, reply) => {
    if (isZelyqError(error)) {
      reply.status(error.status).send(error.toJSON());
      return;
    }
    if (error instanceof ZodError) {
      reply.status(400).send({
        error: { code: "bad_request", message: error.issues[0]?.message ?? "Invalid request" },
      });
      return;
    }
    app.log.error(error);
    reply.status(500).send({ error: { code: "internal", message: toError(error).message } });
  });

  app.get("/health", async () => {
    const health = await runtime.health();
    return {
      status: health.ok ? "ok" : "degraded",
      service: "zelyq-agent",
      sessions: sessions.size,
      runtime: health,
      provider: config.provider,
      model: config.model,
      modelConfigured: Boolean(config.apiKey),
      plugins: deps.pluginNames ?? [],
      mcpTools: deps.mcpToolNames ?? [],
      // Descriptions too, not just names — the composer's `/` picker needs
      // enough to be worth choosing from; the body stays agent-side, never
      // sent here.
      skills: (deps.skills ?? []).map((skill) => ({
        name: skill.name,
        description: skill.description,
      })),
      designRefs: (deps.designRefCatalog ?? []).map((r) => r.slug),
      uiGuidelines: Boolean(deps.agentMd),
      aiProviders: (deps.aiProviderCatalog ?? []).map((p) => p.slug),
      aiIntegrationRules: Boolean(deps.aiProvidersAgentMd),
      timestamp: new Date().toISOString(),
    };
  });

  /**
   * What this instance can talk to. `configured` reflects whether a key is
   * actually present, so the UI can say which providers are usable rather than
   * offering one that will fail on the first prompt.
   */
  app.get("/providers", async () => ({
    default: config.provider,
    providers: Object.values(PROVIDERS).map((provider) => ({
      id: provider.id,
      label: provider.label,
      defaultModel: provider.defaultModel,
      apiKeyEnv: provider.apiKeyEnv,
      docsUrl: provider.docsUrl,
      configured: Boolean(apiKeyFromEnv(provider.id)),
      // What the chat's model picker needs — every known model, not just the
      // default, so switching means choosing a tier
      // (Opus, Sonnet, Haiku…), not just a vendor. Absent for a provider
      // with nothing confirmed yet — see the registry's own comment on why.
      ...(provider.models ? { models: provider.models } : {}),
    })),
  }));

  /** One turn of Ops, the DevOps engineer: the model only; tools run on the Zelyq server. */
  /** A message for a running Ops turn, taken in before its next step (false: not running). */
  app.post<{ Params: { id: string }; Body: { text?: unknown } }>(
    "/ops-turns/:id/steer",
    async (request) => {
      const text = typeof request.body?.text === "string" ? request.body.text.trim() : "";
      return { accepted: text ? steerOpsTurn(request.params.id, text) : false };
    },
  );

  // A turn can last longer than an HTTP client waits for an answer to start (Node's fetch gives
  // up after five minutes), so the answer starts at once, a space is sent every 20 seconds, and
  // the result (or the error) comes at the end. Leading spaces are valid JSON.
  app.post("/ops-turns", async (request, reply) => {
    const input = opsTurnSchema.parse(request.body);
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "application/json" });
    const alive = setInterval(() => reply.raw.write(" "), 20_000);
    try {
      reply.raw.end(JSON.stringify(await runOpsTurn(input)));
    } catch (error) {
      reply.raw.end(JSON.stringify({ error: { message: (error as Error).message } }));
    } finally {
      clearInterval(alive);
    }
  });

  /** One short answer, no tools (naming an app from its prompt, and the like). */
  app.post("/one-shot", async (request) => runOneShot(oneShotSchema.parse(request.body)));

  app.post("/sessions", async (request, reply) => {
    const input = createAgentSessionSchema.parse(request.body);
    const provider = input.provider ?? config.provider;
    const info = PROVIDERS[provider];

    // A session may name a provider other than the process default, so the key
    // is resolved for the provider actually being used.
    // The Zelyq server always sends a key — empty when none is set — because
    // its Settings (typed, or from Vault) are the only source of credentials.
    // Only a caller that sends none at all (the eval harness, a developer
    // running the agent on its own) falls back to this process's environment.
    const fromServer = input.apiKey !== undefined;
    const apiKey = fromServer
      ? input.apiKey
      : ((provider === config.provider ? config.apiKey : undefined) ?? apiKeyFromEnv(provider));

    // A model on your own network usually has no key at all, so demanding one
    // is how this provider quietly fails for the person it exists for.
    if (!apiKey && !info.apiKeyOptional) {
      throw new ZelyqError(
        "unauthorized",
        fromServer
          ? `No ${info.label} API key is set. An administrator can add one in Settings — typed, or from the instance Vault (${info.docsUrl}).`
          : `No ${info.label} API key configured. Set ${info.apiKeyEnv.join(" or ")} (${info.docsUrl}), or pass a key when creating the session.`,
      );
    }

    // An address on the request wins, then the process default for this same
    // provider, then the registry.
    const baseUrl = baseUrlFor(
      provider,
      input.baseUrl ?? (provider === config.provider ? config.baseUrl : undefined),
    );
    if (speaksOpenAIDialect(provider) && !baseUrl) {
      throw new ZelyqError(
        "bad_request",
        `${info.label} needs an endpoint address. Set ZELYQ_MODEL_BASE_URL — for example ` +
          "http://localhost:11434/v1 for Ollama, or https://models.internal/v1 for your own server.",
      );
    }

    // A Codex session speaks a different backend from the ordinary OpenAI
    // API key path, with its own model names — `defaultModelFor("openai")`
    // is the *other* path's default, confirmed against the
    // public API, never checked against this one. Silently sending it here
    // would fail the same way a mismatched model from any other provider
    // already does, so this asks for an explicit model instead of guessing
    // one that was never verified for
    // this endpoint, the same restraint the registry already holds every
    // vendor with no confirmed default to (xai, groq, openrouter).
    if (provider === "openai" && input.authMode === "subscription" && !input.model) {
      throw new ZelyqError(
        "bad_request",
        "A Codex session has no confirmed default model yet. Set one explicitly in Settings — " +
          "whatever model name your own Codex CLI reports using.",
      );
    }

    // Engineer Mode's effort floor: the mode's heavier reasoning (purpose
    // framing, alternatives, epistemic labeling) is inconsistent with a low
    // reasoning budget. The primary UX is client-side, but the client is
    // never the only enforcement point for a real constraint — a
    // hand-crafted request must be refused here too, the same discipline
    // every other authorization check in this route already holds.
    const resolvedEffort = input.effort ?? config.effort;
    if (input.engineerMode && input.architectMode) {
      throw new ZelyqError(
        "bad_request",
        "Engineer Mode and Architect Mode are mutually exclusive — turn one off.",
      );
    }
    // Auto Mode keeps a build going on its own instead of stopping at a
    // turn's step budget. It needs a mode that builds: Architect runs its
    // build plan pass after pass; Engineer keeps working until the request is
    // done. A plain chat has no build to keep going.
    if (input.autoMode && !input.architectMode && !input.engineerMode) {
      throw new ZelyqError(
        "bad_request",
        "Auto Mode runs with Architect Mode or Engineer Mode — turn one of them on too.",
      );
    }
    if (input.engineerMode && (resolvedEffort === "low" || resolvedEffort === "medium")) {
      throw new ZelyqError(
        "bad_request",
        `Engineer Mode needs reasoning effort at "high" or above — this session is set to ` +
          `"${resolvedEffort}". Raise effort in Settings, or turn Engineer Mode off.`,
      );
    }
    // An Architect session also carries the senior-engineering skill,
    // because the builders it dispatches (Engineer Mode child sessions) need
    // it — even though the Architect itself never builds.
    const engineerModeSkill =
      input.engineerMode || input.architectMode
        ? deps.skills?.find((skill) => skill.name === ENGINEER_MODE_SKILL_NAME)
        : undefined;
    const architectModeSkill = input.architectMode
      ? deps.skills?.find((skill) => skill.name === ARCHITECT_MODE_SKILL_NAME)
      : undefined;

    // The stack skill a template names (`template.json` `agentSkill`),
    // force-woven into turn one so RN-vs-DOM rules are never left to chance.
    // Nothing for vite-react (no `agentSkill`), so its prompt is unchanged.
    const stackSkill = input.agentSkill
      ? deps.skills?.find((skill) => skill.name === input.agentSkill)
      : undefined;

    await runtime.ensureProject(input.projectId);

    // The project's own instructions, if it ships any. `AGENTS.md` is the
    // cross-tool convention; `CLAUDE.md` is read as a fallback for projects
    // arriving from Claude Code. Read once here, capped, and byte-stable for
    // the session so it sits inside the prompt's cache breakpoint.
    const PROJECT_GUIDE_CAP = 8_000;
    let projectGuide: string | undefined;
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const found = await runtime
        .readFile(input.projectId, name)
        .then((f) => (f.encoding === "utf8" ? f.content : null))
        .catch(() => null);
      if (found?.trim()) {
        projectGuide =
          found.length > PROJECT_GUIDE_CAP
            ? `${found.slice(0, PROJECT_GUIDE_CAP)}\n\n[truncated — keep ${name} under ${PROJECT_GUIDE_CAP} characters]`
            : found;
        break;
      }
    }

    // The durable plan `update_plan` maintains for multi-turn work in
    // default / Engineer Mode. Read the same way as the project guide so a
    // resumed session opens knowing exactly where it stopped.
    const planFile = await runtime
      .readFile(input.projectId, "PLAN.md")
      .then((f) => (f.encoding === "utf8" ? f.content : null))
      .catch(() => null);
    const plan = planFile?.trim()
      ? planFile.length > PROJECT_GUIDE_CAP
        ? `${planFile.slice(0, PROJECT_GUIDE_CAP)}\n\n[truncated]`
        : planFile
      : undefined;

    const teamSkills = input.teamSkills
      ? await teamSkillOptions(input.teamSkills.dir, {
          skills: deps.skills ?? [],
          tool: findTool("use_skill"),
        })
          .catch((error: Error) => {
            request.log.warn(`team skills could not be read: ${error.message}`);
            return null;
          })
          .then((loaded) => {
            if (!loaded) {
              request.log.warn(
                `no team skills in ${input.teamSkills?.dir}: the agent must share that folder with the server (ZELYQ_TEAM_SKILLS_DIR)`,
              );
            }
            return loaded;
          })
      : null;

    const session = new AgentSession({
      sessionId: input.sessionId,
      projectId: input.projectId,
      // The app's own name when the server sends it; the model used to see
      // only the id.
      projectName: input.projectName?.trim() || input.projectId,
      ...(input.projectDescription?.trim()
        ? { projectDescription: input.projectDescription.trim() }
        : {}),
      template: input.template ?? "vite-react",
      ...(input.stack ? { stack: input.stack } : {}),
      ...(stackSkill ? { stackSkill: { body: stackSkill.body } } : {}),
      ...(projectGuide ? { projectGuide } : {}),
      ...(plan ? { plan } : {}),
      provider,
      model:
        input.model ?? (provider === config.provider ? config.model : defaultModelFor(provider)),
      effort: resolvedEffort,
      engineerMode: input.engineerMode ?? false,
      ...(input.appTools ? { appTools: input.appTools } : {}),
      ...(input.appSkills ? { appSkills: input.appSkills } : {}),
      ...(engineerModeSkill
        ? {
            engineerModeSkill: {
              body: engineerModeSkill.body,
              resources: engineerModeSkill.resources ?? [],
            },
          }
        : {}),
      architectMode: input.architectMode ?? false,
      autoMode: input.autoMode ?? false,
      ...(architectModeSkill
        ? {
            architectModeSkill: {
              body: architectModeSkill.body,
              resources: architectModeSkill.resources ?? [],
            },
          }
        : {}),
      apiKey: apiKey ?? "",
      ...(input.authMode ? { authMode: input.authMode } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      // Anthropic identity-linked keys need their workspace id on every
      // request. A value on the request wins; otherwise the agent's own env.
      ...(input.anthropicWorkspaceId || config.anthropicWorkspaceId
        ? { anthropicWorkspaceId: input.anthropicWorkspaceId || config.anthropicWorkspaceId }
        : {}),
      // The Supabase bridge (apply migrations via the server)
      // and the linked project's public config for the preview. Absent unless
      // a Supabase resource is linked to this project.
      ...(input.supabaseBridge ? { supabaseBridge: input.supabaseBridge } : {}),
      ...(input.previewBridge ? { previewBridge: input.previewBridge } : {}),
      ...(input.imageBridge ? { imageBridge: input.imageBridge } : {}),
      ...(input.videoBridge ? { videoBridge: input.videoBridge } : {}),
      ...(input.supabasePreviewEnv ? { supabasePreviewEnv: input.supabasePreviewEnv } : {}),
      runtime,
      maxIterations: config.maxTurnIterations,
      history: input.history,
      // Skills, design references, UI guidelines and the AI provider library:
      // the same helper the eval harness uses, so both build one prompt.
      ...assetSessionOptions(deps),
      // The team's installed skills, over the server's own (a team's skill of the same name wins).
      ...(teamSkills ? assetSessionOptions({ ...deps, skills: teamSkills.skills }) : {}),
      ...(input.teamSkills
        ? {
            teamSkills: {
              digest: input.teamSkills.digest,
              ...(teamSkills ? { tool: teamSkills.tool } : {}),
            },
          }
        : {}),
      ...(deps.providerFactory ? { providerFactory: deps.providerFactory } : {}),
    });

    sessions.set(session.id, session);
    reply.status(201);
    return session.state;
  });

  // The picture on the app's card in the app list. Only the project's own
  // running preview is ever loaded: the address comes from the runtime, never
  // from the caller, so this cannot be pointed at anything else. The server
  // asks; this process is the one that already has a browser.
  app.post<{ Params: { id: string } }>("/projects/:id/thumbnail", async (request, reply) => {
    const preview = await runtime.previewStatus(request.params.id);
    if (preview.status !== "running" || !preview.url) {
      throw new ZelyqError("conflict", "The preview is not running.");
    }
    const image = await capturePage(preview.url, {
      width: 1280,
      height: 800,
      settleMs: 1500,
      quality: 85,
    });
    reply.type("image/jpeg");
    return image;
  });

  // App Store and Google Play screenshots (Ops's make_screenshots).
  registerStoreArtRoutes(app, runtime);

  app.get<{ Params: { id: string } }>("/sessions/:id/state", async (request) => {
    return requireSession(sessions, request.params.id).state;
  });

  app.delete<{ Params: { id: string } }>("/sessions/:id", async (request, reply) => {
    const session = sessions.get(request.params.id);
    session?.abort();
    sessions.delete(request.params.id);
    reply.status(204);
  });

  app.post<{ Params: { id: string } }>("/sessions/:id/abort", async (request) => {
    requireSession(sessions, request.params.id).abort();
    return { aborted: true };
  });

  /** A message while the session works: taken in before its next step (false: not running). */
  app.post<{ Params: { id: string }; Body: { text?: unknown } }>(
    "/sessions/:id/steer",
    async (request) => {
      const text = typeof request.body?.text === "string" ? request.body.text.trim() : "";
      if (!text) return { accepted: false };
      return { accepted: requireSession(sessions, request.params.id).steer(text) };
    },
  );

  // The orchestration kill switch. Stops any further builder dispatch on
  // this session and aborts the current turn; a stopped run does not resume
  // on its own.
  app.post<{ Params: { id: string } }>("/sessions/:id/stop-orchestration", async (request) => {
    const session = requireSession(sessions, request.params.id);
    session.stopOrchestration();
    return session.orchestrationState;
  });

  app.get<{ Params: { id: string } }>("/sessions/:id/orchestration", async (request) => {
    return requireSession(sessions, request.params.id).orchestrationState;
  });

  /**
   * One turn, streamed as Server-Sent Events. The connection stays open until
   * the turn ends; the caller (the server app) relays each frame to the browser
   * over its WebSocket without reinterpreting it.
   */
  app.post<{ Params: { id: string } }>("/sessions/:id/prompt", async (request, reply) => {
    const session = requireSession(sessions, request.params.id);
    const input = promptSchema.parse(request.body);

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Nginx and friends buffer SSE into uselessness without this.
      "x-accel-buffering": "no",
    });

    const emit = (event: AgentEvent) => {
      if (!reply.raw.writableEnded) reply.raw.write(encodeSse(event));
    };

    // A client that navigates away should stop the turn, not leave it burning
    // tokens into a closed socket.
    //
    // This MUST listen on the response, not the request. Node emits "close" on
    // the request stream as soon as the body has been consumed — which for a
    // POST is immediately — so watching `request.raw` aborts every turn a few
    // milliseconds after it starts. The response closes only when the client
    // actually goes away, and `writableEnded` distinguishes that from a turn
    // that finished normally.
    reply.raw.on("close", () => {
      if (!reply.raw.writableEnded) session.abort();
    });

    if (!session.beginRequest()) {
      emit({
        type: "error",
        sessionId: session.id,
        code: "conflict",
        message: "This session is already running a turn.",
        fatal: false,
      });
      reply.raw.end();
      return;
    }
    if (input.bridgeTokens) session.useBridgeTokens(input.bridgeTokens);
    try {
      await session.beginRequestGuards(input.snapshotId ?? null, input.message);
      await session.run(
        input.message,
        emit,
        input.attachments,
        input.skills,
        input.plugins,
        input.agents,
      );
      // Auto Mode: after the build turn, keep running passes on our own until
      // the plan is done, it gets stuck, the user stops it, or a
      // ceiling is hit. `autoNextPass` emits the stop reason and returns false
      // when the run is over — including after a Stop, which `writableEnded`
      // alone never saw: a closed connection is not an ended one. Each pass
      // streams its own turn to the client.
      while (!reply.raw.writableEnded && session.autoNextPass(emit)) {
        await session.run(
          session.autoPassMessage,
          emit,
          undefined,
          input.skills,
          input.plugins,
          input.agents,
        );
      }
    } finally {
      if (!reply.raw.writableEnded) session.handBackSteering(emit);
      session.endRequest();
      reply.raw.end();
    }
  });

  return {
    app,
    runtime,
    async close() {
      for (const session of sessions.values()) session.abort();
      sessions.clear();
      await runtime.dispose();
      await app.close();
    },
  };
}

function requireSession(sessions: Map<string, AgentSession>, id: string): AgentSession {
  const session = sessions.get(id);
  if (!session) throw ZelyqError.notFound("Session", id);
  return session;
}

/** Request-by-request logging is only useful when you asked for the detail. */
function isVerbose(logLevel: string): boolean {
  return logLevel === "debug" || logLevel === "trace";
}
