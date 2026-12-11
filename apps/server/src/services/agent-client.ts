import {
  type AgentEvent,
  type AgentSessionState,
  type AppSkill,
  type AvailableProviders,
  agentEventSchema,
  appSkillsDigest,
  availableProvidersSchema,
  type BridgeTokens,
  type Message,
  type PromptAttachment,
  ZelyqError,
} from "@zelyq/core";

/**
 * Thin client for the agent service. It exists so the rest of the server never
 * has to think about SSE framing — callers get an async iterable of typed
 * events and can `for await` over a turn.
 */
export class AgentClient {
  /** Runs before the agent is sent to an app (a sleeping app wakes first: storage/app-sleep.ts). */
  beforeProject?: (projectId: string) => Promise<void>;

  constructor(private readonly baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async health(): Promise<{ status: string } & Record<string, unknown>> {
    const response = await fetch(`${this.baseUrl}/health`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new ZelyqError("runtime_unavailable", "Agent service is unhealthy");
    return (await response.json()) as { status: string };
  }

  /**
   * One turn of Ops, the DevOps engineer: the agent runs the model, and every
   * tool call comes back to this server through the bridge. Long: a turn can
   * wait for a pipeline run.
   */
  async opsTurn(input: OpsTurnRequest): Promise<OpsTurnResult> {
    const response = await fetch(`${this.baseUrl}/ops-turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(60 * 60_000),
    });
    const body = (await response.json().catch(() => ({}))) as OpsTurnResult & {
      error?: string | { message?: string };
    };
    if (!response.ok || body.error) {
      const message = typeof body.error === "string" ? body.error : body.error?.message;
      throw ZelyqError.badRequest(message ?? `The agent answered ${response.status}.`);
    }
    return body;
  }

  /** One short answer, no tools: small jobs beside the build, such as naming an app. */
  async oneShot(input: {
    provider: string;
    model: string;
    apiKey: string;
    authMode: string;
    baseUrl?: string;
    anthropicWorkspaceId?: string;
    systemPrompt: string;
    message: string;
    maxChars?: number;
    cheap?: boolean;
  }): Promise<{ text: string }> {
    const response = await fetch(`${this.baseUrl}/one-shot`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(25_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      text?: string;
      error?: string | { message?: string };
    };
    if (!response.ok || typeof body.text !== "string") {
      const message = typeof body.error === "string" ? body.error : body.error?.message;
      throw ZelyqError.badRequest(message ?? `The agent answered ${response.status}.`);
    }
    return { text: body.text };
  }

  /** What the chat's model picker offers. */
  async listProviders(): Promise<AvailableProviders> {
    const response = await fetch(`${this.baseUrl}/providers`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new ZelyqError("runtime_unavailable", "Agent service is unhealthy");
    }
    return availableProvidersSchema.parse(await response.json());
  }

  async createSession(input: {
    sessionId: string;
    projectId: string;
    projectName?: string;
    projectDescription?: string;
    provider?: string;
    model?: string;
    effort?: string;
    /** Requires `effort` at `high` or above — the agent refuses
     * otherwise. */
    engineerMode?: boolean;
    /** Mutually exclusive with engineerMode. */
    architectMode?: boolean;
    /** Only with architectMode. */
    autoMode?: boolean;
    apiKey?: string;
    /** Whether `apiKey` is a classic key or a CLI-sourced subscription
     * token. */
    authMode?: string;
    baseUrl?: string;
    /** Anthropic only — the workspace id for an identity-linked key. */
    anthropicWorkspaceId?: string;
    history?: Message[];
    /** Capability to apply Supabase migrations via the server. */
    supabaseBridge?: { url: string; token: string };
    imageBridge?: { url: string; token: string; generate?: boolean };
    videoBridge?: { url: string; token: string; generate?: boolean };
    /** Public Supabase config (URL + publishable key) for the preview. */
    supabasePreviewEnv?: Record<string, string>;
    /** The project's template, its one-line stack summary, and a
     * skill to force-weave for that stack. Absent ⇒ vite-react defaults. */
    template?: string;
    stack?: string;
    agentSkill?: string;
  }): Promise<AgentSessionState> {
    await this.beforeProject?.(input.projectId);
    const response = await fetch(`${this.baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { code?: string; message?: string };
      } | null;
      throw new ZelyqError(
        response.status === 401 ? "unauthorized" : "runtime_unavailable",
        body?.error?.message ?? `Agent service returned ${response.status}`,
      );
    }

    return (await response.json()) as AgentSessionState;
  }

  /**
   * Makes sure the agent holds this session, creating it only if it does not
   * — or if what it already holds no longer matches what is actually being
   * asked for.
   *
   * Recreating it on every prompt would throw away the agent's in-memory
   * conversation and force the whole history back over the wire each turn,
   * which also discards the prompt cache the session was building. But a
   * cached session's provider or model is only trustworthy while it matches
   * what is currently configured — settings can change without a restart,
   * and reusing a stale session unconditionally is exactly how a changed
   * provider silently never took effect — leaving every session pinned to
   * whatever provider it was first created with, forever.
   *
   * A session mid-turn is left alone regardless — evicting it to switch
   * providers underneath an in-flight turn would abort it, a worse failure
   * than finishing on the provider it started with and picking up the
   * change on the next prompt. Recreating reuses the same history-from-
   * persisted-messages path a restart already goes through, so nothing new
   * has to be built to reconstruct it.
   */
  async ensureSession(input: {
    sessionId: string;
    projectId: string;
    projectName?: string;
    projectDescription?: string;
    provider?: string;
    model?: string;
    effort?: string;
    /** Requires `effort` at `high` or above — the agent refuses
     * otherwise. */
    engineerMode?: boolean;
    /** Mutually exclusive with engineerMode. */
    architectMode?: boolean;
    /** Only with architectMode. */
    autoMode?: boolean;
    /** App tools on for this chat, with the app's recorded tools. Absent: off. */
    appTools?: { approved: Array<{ name: string; hash: string }> };
    /** App skills on for this app, with the app's recorded skills. Absent: off. */
    appSkills?: { skills: AppSkill[] };
    /** The folder of skills the team installed, and a fingerprint of them. Absent: none. */
    teamSkills?: { dir: string; digest: string };
    apiKey?: string;
    /** Whether `apiKey` is a classic key or a CLI-sourced subscription
     * token. */
    authMode?: string;
    baseUrl?: string;
    /** Anthropic only — the workspace id for an identity-linked key. */
    anthropicWorkspaceId?: string;
    history?: Message[];
    /** Capability to apply Supabase migrations via the server. */
    supabaseBridge?: { url: string; token: string };
    imageBridge?: { url: string; token: string; generate?: boolean };
    videoBridge?: { url: string; token: string; generate?: boolean };
    /** Public Supabase config (URL + publishable key) for the preview. */
    supabasePreviewEnv?: Record<string, string>;
    /** The project's template, its one-line stack summary, and a
     * skill to force-weave for that stack. Absent ⇒ vite-react defaults. */
    template?: string;
    stack?: string;
    agentSkill?: string;
  }): Promise<AgentSessionState> {
    await this.beforeProject?.(input.projectId);
    const existing = await fetch(`${this.baseUrl}/sessions/${input.sessionId}/state`, {
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);

    if (existing?.ok) {
      const state = (await existing.json()) as AgentSessionState;
      const changed =
        (input.provider !== undefined && input.provider !== state.provider) ||
        (input.model !== undefined && input.model !== state.model) ||
        (input.authMode !== undefined && input.authMode !== state.authMode) ||
        // `effort` and `engineerMode` didn't used to matter here because
        // `effort` was never actually forwarded by any caller. Both now
        // behave like every other setting that already changes what a
        // session is.
        (input.effort !== undefined && input.effort !== state.effort) ||
        (input.engineerMode !== undefined && input.engineerMode !== state.engineerMode) ||
        (input.architectMode !== undefined && input.architectMode !== state.architectMode) ||
        (input.autoMode !== undefined && input.autoMode !== state.autoMode) ||
        // An agent too old to report it would otherwise be rebuilt every turn.
        (state.appTools !== undefined && Boolean(input.appTools) !== state.appTools) ||
        // Switched on or off, or the skills changed somewhere else (one removed in Settings).
        (state.appSkills !== undefined &&
          (input.appSkills ? appSkillsDigest(input.appSkills.skills) : null) !== state.appSkills) ||
        // A team skill installed, updated or removed since this chat began.
        (state.teamSkills !== undefined &&
          (input.teamSkills?.digest ?? null) !== state.teamSkills) ||
        // The prompt was written with the app's name and description as they
        // were then. Edited since (a description added after the first
        // message), an open session would never see it: a fresh one does,
        // with the whole conversation replayed from the history.
        // No name sent means the agent fell back to the id; nothing to compare.
        (input.projectName !== undefined && aboutChanged(state.projectName, input.projectName)) ||
        aboutChanged(state.projectDescription, input.projectDescription);
      if (!changed || state.busy) return state;
      await this.destroySession(input.sessionId);
    }

    return await this.createSession(input);
  }

  /** A JPEG of the project's running preview, taken by the agent's browser. */
  async thumbnail(projectId: string): Promise<Buffer> {
    const response = await fetch(
      `${this.baseUrl}/projects/${encodeURIComponent(projectId)}/thumbnail`,
      { method: "POST", signal: AbortSignal.timeout(60_000) },
    );
    if (!response.ok) {
      throw new ZelyqError(
        "runtime_unavailable",
        `Could not capture the preview (${response.status})`,
      );
    }
    return Buffer.from(await response.arrayBuffer());
  }

  /** One screen of the app as a phone shows it, for App Store and Google Play screenshots. */
  async storeScreen(
    projectId: string,
    input: {
      path: string;
      steps: unknown[];
      device: string;
      viewport: { width: number; height: number; scale: number };
      settleMs?: number;
    },
  ): Promise<{ png: Buffer; topColor: string; topDark: boolean; problems: string[] }> {
    const response = await fetch(
      `${this.baseUrl}/projects/${encodeURIComponent(projectId)}/store-screen`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(180_000),
      },
    );
    const answer = (await response.json().catch(() => null)) as {
      png?: string;
      topColor?: string;
      topDark?: boolean;
      problems?: string[];
      message?: string;
    } | null;
    if (!response.ok || !answer?.png) {
      throw new ZelyqError(
        "runtime_unavailable",
        `Could not capture the screen (${answer?.message ?? response.status})`,
      );
    }
    return {
      png: Buffer.from(answer.png, "base64"),
      topColor: answer.topColor ?? "#ffffff",
      topDark: answer.topDark === true,
      problems: answer.problems ?? [],
    };
  }

  /** Several store screens in one browser, signed in once with the demo account when given. */
  async storeScreens(
    projectId: string,
    input: object,
  ): Promise<{
    signIn: string | null;
    screens: {
      png: Buffer;
      topColor: string;
      topDark: boolean;
      problems: string[];
      text: string;
    }[];
  }> {
    const response = await fetch(
      `${this.baseUrl}/projects/${encodeURIComponent(projectId)}/store-screens`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        // Signing in, then up to ten screens one after another.
        signal: AbortSignal.timeout(600_000),
      },
    );
    const answer = (await response.json().catch(() => null)) as {
      signIn?: string | null;
      screens?: {
        png?: string;
        topColor?: string;
        topDark?: boolean;
        problems?: string[];
        text?: string;
      }[];
      message?: string;
    } | null;
    if (!response.ok || !answer?.screens) {
      throw new ZelyqError(
        "runtime_unavailable",
        `Could not capture the screens (${answer?.message ?? response.status})`,
      );
    }
    return {
      signIn: answer.signIn ?? null,
      screens: answer.screens.map((shot) => ({
        png: Buffer.from(shot.png ?? "", "base64"),
        topColor: shot.topColor ?? "#ffffff",
        topDark: shot.topDark === true,
        problems: shot.problems ?? [],
        text: shot.text ?? "",
      })),
    };
  }

  /** A designed store image, drawn by the agent's browser from what is sent (never a page). */
  async storeArt(projectId: string, input: Record<string, unknown>): Promise<Buffer> {
    const body = Object.fromEntries(
      Object.entries(input).map(([key, value]) => [
        key,
        Buffer.isBuffer(value) ? value.toString("base64") : value,
      ]),
    );
    const response = await fetch(
      `${this.baseUrl}/projects/${encodeURIComponent(projectId)}/store-art`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      },
    );
    if (!response.ok) {
      const answer = (await response.json().catch(() => null)) as { message?: string } | null;
      throw new ZelyqError(
        "runtime_unavailable",
        `Could not draw the screenshot (${answer?.message ?? response.status})`,
      );
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async destroySession(sessionId: string): Promise<void> {
    await fetch(`${this.baseUrl}/sessions/${sessionId}`, { method: "DELETE" }).catch(
      () => undefined,
    );
  }

  /** A message for a running Ops turn: true when it will take it in before its next step. */
  async steerOps(turnId: string, text: string): Promise<boolean> {
    const response = await fetch(`${this.baseUrl}/ops-turns/${encodeURIComponent(turnId)}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    }).catch(() => null);
    if (!response?.ok) return false;
    const answer = (await response.json().catch(() => ({}))) as { accepted?: boolean };
    return answer.accepted === true;
  }

  /** A message while the session works: true when its running turn will take it in. */
  async steer(sessionId: string, text: string): Promise<boolean> {
    const response = await fetch(`${this.baseUrl}/sessions/${sessionId}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    }).catch(() => null);
    if (!response?.ok) return false;
    const answer = (await response.json().catch(() => ({}))) as { accepted?: boolean };
    return answer.accepted === true;
  }

  async abort(sessionId: string): Promise<void> {
    await fetch(`${this.baseUrl}/sessions/${sessionId}/abort`, { method: "POST" }).catch(
      () => undefined,
    );
  }

  /** Streams one turn. The iterator ends when the agent closes the SSE stream. */
  async *prompt(
    sessionId: string,
    message: string,
    signal?: AbortSignal,
    attachments?: PromptAttachment[],
    /** Names only, from the composer's `/` picker. */
    skills?: string[],
    /** Names only, from the same `/` picker's Plugins section. */
    plugins?: string[],
    /** Specialist names, from the same `/` picker's Agents section. */
    agents?: string[],
    /** Minted for whoever sent this prompt — see `promptSchema`. */
    bridgeTokens?: BridgeTokens,
    /** The copy taken just before this turn; the agent restores from it. */
    snapshotId?: string,
  ): AsyncGenerator<AgentEvent> {
    const response = await fetch(`${this.baseUrl}/sessions/${sessionId}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({
        message,
        ...(attachments?.length ? { attachments } : {}),
        ...(skills?.length ? { skills } : {}),
        ...(plugins?.length ? { plugins } : {}),
        ...(agents?.length ? { agents } : {}),
        ...(bridgeTokens && Object.keys(bridgeTokens).length > 0 ? { bridgeTokens } : {}),
        ...(snapshotId ? { snapshotId } : {}),
      }),
      signal,
    });

    if (!response.ok || !response.body) {
      throw new ZelyqError(
        "runtime_unavailable",
        `Agent service returned ${response.status} starting the turn`,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE frames are separated by a blank line. A partial frame stays in
        // the buffer until the rest of it arrives.
        let separator = buffer.indexOf("\n\n");
        while (separator !== -1) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          separator = buffer.indexOf("\n\n");

          const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
          if (!dataLine) continue;

          const parsed = agentEventSchema.safeParse(JSON.parse(dataLine.slice(6)));
          if (parsed.success) yield parsed.data;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

export interface OpsTurnRequest {
  provider: string;
  model: string;
  apiKey: string;
  authMode: "api_key" | "subscription";
  baseUrl?: string;
  anthropicWorkspaceId?: string;
  systemPrompt: string;
  history: { role: "user" | "assistant"; content: string }[];
  message: string;
  tools: { name: string; description: string; input_schema: Record<string, unknown> }[];
  bridge: { url: string; token: string };
  limits: { rounds: number; tokens: number; minutes: number };
  /** Names the turn, so a message sent meanwhile can reach it (steerOps). */
  turnId?: string;
}

export interface OpsTurnResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
  rounds: number;
  /** Why it stopped early, in plain words; null when it finished. */
  stopped: string | null;
  model: string;
  /** Said too late for the turn (it was ending); the next turn answers it. */
  unread?: string[];
}

/**
 * Whether the app's name or description differs from what an open session was
 * built with. An agent too old to report it (undefined) is left alone rather
 * than rebuilt on every message.
 */
export function aboutChanged(
  inSession: string | null | undefined,
  now: string | undefined,
): boolean {
  if (inSession === undefined) return false;
  return (inSession ?? "").trim() !== (now ?? "").trim();
}
