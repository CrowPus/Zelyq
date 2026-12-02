import type { AgentEvent, AttachmentRef, Message, ServerMessage, ToolCall } from "@zelyq/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../lib/i18n";
import {
  type Body,
  onRest,
  onThinking,
  onToolEnd,
  onToolStart,
  onTurnStart,
  RESTING,
} from "../lib/posture";

/** One line of a specialist child agent's live activity (the Designer, the
 * verifier). Shown as a labelled sub-thread under the streaming turn. */
export interface AgentActivity {
  agent: "designer" | "devops" | "security" | "cinematic" | "verifier" | "builder";
  phase: "start" | "step" | "end";
  title: string;
  detail?: string;
}

export interface ChatState {
  status: "connecting" | "open" | "closed";
  /**
   * The server has set this conversation up and sent its history: from here a message sent is
   * heard. "open" alone is the socket, which comes first.
   */
  ready: boolean;
  messages: Message[];
  /** The assistant turn currently streaming, if any. */
  streaming: {
    messageId: string;
    text: string;
    thinking: string;
    toolCalls: ToolCall[];
    activity: AgentActivity[];
  } | null;
  busy: boolean;
  /**
   * What the person said while the turn runs (the agent takes each in before its next step):
   * shown under the live reply, and joined to the conversation after it when the turn ends.
   */
  addedMidTurn: Message[];
  /** The running reply was split where the agent took in a message: its last part may be empty. */
  split: boolean;
  error: string | null;
  /** Why the last error happened, when the page can do better than show it ("no_key"). */
  errorReason?: string | null;
  /**
   * The reply an error ended, kept on screen under this id. Some errors are followed by the
   * turn's end (a refusal, an over-long reply): its saved copy then takes this one's place.
   */
  endedByError?: string | null;
  /**
   * Something worth knowing that is not a failure — a collaborator's commits
   * arriving while a turn ran, say. Separate from `error` so a successful turn
   * is not painted as a broken one, which is how people learn to ignore both.
   */
  notice: string | null;
  tokensIn: number;
  tokensOut: number;
  /** Prompt tokens read from the provider cache this session. */
  cacheReadTokens: number;
  /**
   * The browser a tool is driving right now, if any. Only the newest frame is
   * kept: this is a live view, so a backlog of stale frames is worse than none,
   * and holding them would grow without bound on a long clone.
   */
  browser: {
    callId: string;
    label: string;
    frame: string | null;
    width: number;
    height: number;
    /** False once the tool closed this browser, while the last frame stays up. */
    live: boolean;
  } | null;
  /**
   * What the agent is doing, as a posture rather than a log line. Derived from
   * the same tool stream the transcript is built from — it is a reading of the
   * events, never a separate signal that could disagree with them.
   */
  body: Body;
}

export const INITIAL: ChatState = {
  status: "connecting",
  ready: false,
  messages: [],
  streaming: null,
  busy: false,
  addedMidTurn: [],
  split: false,
  error: null,
  errorReason: null,
  notice: null,
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  browser: null,
  body: RESTING,
};

/**
 * Owns the project's WebSocket and folds the event stream into render state.
 *
 * The reducer below is the mirror image of the gateway's persistence logic:
 * both consume the same events, one into a database row and one into React
 * state. Keeping them symmetrical is why a refresh shows exactly what was on
 * screen before it.
 */
export function useChatSocket(projectId: string, onFilesChanged?: (paths: string[]) => void) {
  const [state, setState] = useState<ChatState>(INITIAL);
  const socketRef = useRef<WebSocket | null>(null);
  const filesChangedRef = useRef(onFilesChanged);
  filesChangedRef.current = onFilesChanged;

  useEffect(() => {
    // A long-lived idle dev WebSocket eventually drops — a laptop sleeps, a
    // browser tab is backgrounded and its heartbeat timer throttled, an
    // intermediary reaps the idle socket. Without this the UI stuck on "closed"
    // until a manual page refresh. Reconnect with exponential backoff; the
    // server replays history on `connected`, so state re-hydrates on its own.
    let disposed = false;
    let attempt = 0;
    let heartbeat: number | undefined;
    let reconnectTimer: number | undefined;

    const connect = () => {
      if (disposed) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${window.location.host}/ws/projects/${projectId}`);
      socketRef.current = socket;

      socket.onopen = () => {
        attempt = 0;
        setState((previous) => ({ ...previous, status: "open", error: null, errorReason: null }));
      };

      socket.onclose = () => {
        window.clearInterval(heartbeat);
        if (disposed) return;
        setState((previous) => ({ ...previous, status: "connecting", ready: false, busy: false }));
        const delay = Math.min(1000 * 2 ** attempt, 15_000) + Math.random() * 1000;
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };

      // `onerror` is always followed by `onclose`; let that drive the retry and
      // just surface a message here.
      socket.onerror = () => {
        setState((previous) => ({
          ...previous,
          error: t("Connection lost — reconnecting…"),
          errorReason: null,
        }));
      };

      socket.onmessage = (event) => {
        const message = JSON.parse(event.data as string) as ServerMessage;
        setState((previous) => reduce(previous, message, filesChangedRef.current));
      };

      heartbeat = window.setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" }));
      }, 25_000);
    };

    setState(INITIAL);
    connect();

    return () => {
      disposed = true;
      window.clearTimeout(reconnectTimer);
      window.clearInterval(heartbeat);
      socketRef.current?.close();
    };
  }, [projectId]);

  const send = useCallback(
    (
      message: string,
      override?: {
        provider?: string;
        model?: string;
        attachments?: AttachmentRef[];
        /** Picked from the composer's `/` picker. Names only. */
        skills?: string[];
        /** Picked from the same `/` menu's Plugins section. */
        plugins?: string[];
        /** Picked from the same `/` menu's Agents section — specialist names. */
        agents?: string[];
        /** Engineer Mode toggle. */
        engineerMode?: boolean;
        /** Architect Mode toggle. */
        architectMode?: boolean;
        /** Auto Mode toggle. Only with architectMode. */
        autoMode?: boolean;
        /** Tell me (linked chat, or email) when the turn ends. */
        notifyWhenDone?: boolean;
      },
    ) => {
      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(
        JSON.stringify({
          type: "prompt",
          message,
          ...(override?.provider ? { provider: override.provider } : {}),
          ...(override?.model ? { model: override.model } : {}),
          // The wire only ever carries the ids the server already has —
          // the full refs below are for the local echo's own display.
          ...(override?.attachments?.length
            ? { attachments: override.attachments.map((a) => a.id) }
            : {}),
          ...(override?.skills?.length ? { skills: override.skills } : {}),
          ...(override?.plugins?.length ? { plugins: override.plugins } : {}),
          ...(override?.agents?.length ? { agents: override.agents } : {}),
          ...(override?.engineerMode ? { engineerMode: true } : {}),
          ...(override?.architectMode ? { architectMode: true } : {}),
          ...(override?.autoMode ? { autoMode: true } : {}),
          ...(override?.notifyWhenDone ? { notifyWhenDone: true } : {}),
        }),
      );
      setState((previous) => {
        // Said while the agent works: it takes it in before its next step; shown under its
        // live reply until the turn ends.
        if (previous.busy) {
          return {
            ...previous,
            addedMidTurn: [
              ...previous.addedMidTurn,
              {
                id: `local_${Date.now()}`,
                sessionId: "",
                role: "user" as const,
                content: message,
                thinking: null,
                toolCalls: [],
                attachments: [],
                mentions: null,
                tokensIn: 0,
                tokensOut: 0,
                createdAt: new Date().toISOString(),
              },
            ],
          };
        }
        return {
          ...previous,
          busy: true,
          error: null,
          errorReason: null,
          messages: [
            ...previous.messages,
            {
              id: `local_${Date.now()}`,
              sessionId: "",
              role: "user",
              content: message,
              thinking: null,
              toolCalls: [],
              attachments: override?.attachments ?? [],
              // Mirror what the server will persist, so the sent bubble shows
              // its `/` mentions the moment it appears, not only after reload.
              mentions:
                override?.skills?.length || override?.agents?.length || override?.plugins?.length
                  ? {
                      skills: override.skills ?? [],
                      agents: override.agents ?? [],
                      plugins: override.plugins ?? [],
                    }
                  : null,
              tokensIn: 0,
              tokensOut: 0,
              createdAt: new Date().toISOString(),
            },
          ],
        };
      });
    },
    [],
  );

  const abort = useCallback(() => {
    socketRef.current?.send(JSON.stringify({ type: "abort" }));
  }, []);

  /** Ends this chat and opens a new one for the app. The server refuses while a turn runs. */
  const newChat = useCallback(() => {
    socketRef.current?.send(JSON.stringify({ type: "new_chat" }));
  }, []);

  return useMemo(() => ({ ...state, send, abort, newChat }), [state, send, abort, newChat]);
}

export function reduce(
  state: ChatState,
  message: ServerMessage,
  onFilesChanged?: (paths: string[]) => void,
): ChatState {
  switch (message.type) {
    case "connected":
      // Also covers a reconnect: resync to server history, drop any streaming
      // turn we lost the tail of.
      return {
        ...state,
        status: "open",
        ready: true,
        error: null,
        errorReason: null,
        busy: false,
        streaming: null,
        browser: null,
        body: RESTING,
        messages: message.history,
        // The server's history already holds what was added mid-turn.
        addedMidTurn: [],
        // A new chat starts its counts at zero; a reconnect to the same chat keeps them.
        ...(message.fresh ? { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, notice: null } : {}),
      };

    case "pong":
      return state;

    case "turn.start":
      return {
        ...state,
        busy: true,
        split: false,
        error: null,
        errorReason: null,
        endedByError: null,
        body: onTurnStart(),
        streaming: {
          messageId: message.messageId,
          text: "",
          thinking: "",
          toolCalls: [],
          activity: [],
        },
      };

    case "agent.activity":
      return state.streaming
        ? {
            ...state,
            streaming: {
              ...state.streaming,
              activity: [
                ...state.streaming.activity,
                {
                  agent: message.agent,
                  phase: message.phase,
                  title: message.title,
                  ...(message.detail ? { detail: message.detail } : {}),
                },
              ],
            },
          }
        : state;

    case "text.delta":
      // Prose is the model working without a tool, which is the same state as
      // the gap between two calls: thinking. This is what makes the pause after
      // the last tool legible instead of looking like the agent has stalled.
      return state.streaming
        ? {
            ...state,
            body: onThinking(state.body, Date.now()),
            streaming: { ...state.streaming, text: state.streaming.text + message.text },
          }
        : state;

    case "text.retract":
      return state.streaming
        ? {
            ...state,
            streaming: {
              ...state.streaming,
              text: state.streaming.text.slice(
                0,
                Math.max(0, state.streaming.text.length - message.chars),
              ),
            },
          }
        : state;

    case "thinking.delta":
      return state.streaming
        ? {
            ...state,
            streaming: { ...state.streaming, thinking: state.streaming.thinking + message.text },
          }
        : state;

    case "tool.start":
    case "tool.end": {
      if (!state.streaming) return state;
      const toolCalls = [...state.streaming.toolCalls];
      const index = toolCalls.findIndex((call) => call.id === message.call.id);
      if (index === -1) toolCalls.push(message.call);
      else toolCalls[index] = message.call;
      const body =
        message.type === "tool.start"
          ? onToolStart(state.body, message.call, Date.now())
          : onToolEnd(state.body, message.call);
      return { ...state, body, streaming: { ...state.streaming, toolCalls } };
    }

    case "files.changed":
      onFilesChanged?.(message.paths);
      return state;

    case "browser.open":
      return {
        ...state,
        browser: {
          callId: message.callId,
          label: message.label,
          // One capture opens a page per viewport width, so open/close repeats
          // several times in a row. Carrying the last frame across means the
          // panel updates instead of blinking empty between them.
          frame: state.browser?.frame ?? null,
          width: state.browser?.width ?? 0,
          height: state.browser?.height ?? 0,
          live: true,
        },
      };

    case "browser.frame":
      // A frame from a call the panel is not showing is stale by definition.
      if (state.browser?.callId !== message.callId) return state;
      return {
        ...state,
        browser: {
          ...state.browser,
          frame: message.data,
          width: message.width,
          height: message.height,
        },
      };

    case "browser.close":
      // The last frame stays on screen; only the LIVE badge goes out. The panel
      // itself is cleared when the turn ends, so a finished capture leaves the
      // page it ended on visible rather than vanishing.
      if (state.browser?.callId !== message.callId) return state;
      return { ...state, browser: { ...state.browser, live: false } };

    case "usage":
      return {
        ...state,
        tokensIn: message.tokensIn,
        tokensOut: message.tokensOut,
        cacheReadTokens: message.cacheReadTokens ?? state.cacheReadTokens,
      };

    case "turn.end": {
      const finished: Message = message.message ?? {
        id: message.messageId,
        sessionId: message.sessionId,
        role: "assistant",
        content: state.streaming?.text ?? "",
        thinking: state.streaming?.thinking ?? null,
        toolCalls: state.streaming?.toolCalls ?? [],
        attachments: [],
        tokensIn: 0,
        tokensOut: 0,
        createdAt: new Date().toISOString(),
      };
      return {
        ...state,
        busy: false,
        streaming: null,
        browser: null,
        endedByError: null,
        body: onRest(state.body, Date.now()),
        messages: [
          ...(state.endedByError
            ? state.messages.filter((one) => one.id !== state.endedByError)
            : state.messages),
          // After a split, the last part may have nothing to show: no empty bubble.
          ...(finished.content ||
          finished.thinking ||
          state.streaming?.toolCalls.length ||
          state.streaming?.text ||
          state.streaming?.thinking ||
          !state.split
            ? [{ ...finished, toolCalls: state.streaming?.toolCalls ?? finished.toolCalls ?? [] }]
            : []),
          ...state.addedMidTurn,
        ],
        addedMidTurn: [],
        split: false,
      };
    }

    case "aborted":
      return {
        ...state,
        busy: false,
        streaming: null,
        browser: null,
        body: onRest(state.body, Date.now()),
        split: false,
        // After a split, a last part that did nothing yet is not a reply that was stopped.
        messages:
          state.streaming &&
          (!state.split ||
            state.streaming.text ||
            state.streaming.thinking ||
            state.streaming.toolCalls.length)
            ? [
                ...state.messages,
                {
                  id: state.streaming.messageId,
                  sessionId: "",
                  role: "assistant",
                  // The server says it in the reply ("Stopped by you…"); an older one did not.
                  content: state.streaming.text.includes("_Stopped")
                    ? state.streaming.text
                    : `${state.streaming.text}\n\n_Stopped._`,
                  thinking: null,
                  toolCalls: state.streaming.toolCalls,
                  attachments: [],
                  tokensIn: 0,
                  tokensOut: 0,
                  createdAt: new Date().toISOString(),
                },
                ...state.addedMidTurn,
              ]
            : [...state.messages, ...state.addedMidTurn],
        addedMidTurn: [],
      };

    case "reply.said": {
      // Said while the agent works, as saved. This tab may already show its own copy (sent from
      // here): that copy becomes this one; otherwise it was said in another tab, or this tab
      // reconnected, and it is added.
      if (state.addedMidTurn.some((one) => one.id === message.message.id)) return state;
      // The server keeps the first 20,000 characters: compare as much as it kept.
      const text = message.message.content.trim();
      const local = state.addedMidTurn.findIndex(
        (one) => one.id.startsWith("local_") && one.content.trim().slice(0, 20_000).trim() === text,
      );
      const addedMidTurn =
        local >= 0
          ? state.addedMidTurn.map((one, at) => (at === local ? message.message : one))
          : [...state.addedMidTurn, message.message];
      return { ...state, addedMidTurn };
    }

    case "reply.split": {
      // The agent took in what was said mid-turn: the reply so far is done, those messages
      // follow it, and the rest of the turn streams below them.
      const taken = new Set(message.taken);
      return {
        ...state,
        messages: [
          ...state.messages,
          ...(message.message
            ? [
                {
                  ...message.message,
                  toolCalls: state.streaming?.toolCalls ?? message.message.toolCalls,
                },
              ]
            : []),
          ...state.addedMidTurn.filter((one) => taken.has(one.id)),
        ],
        addedMidTurn: state.addedMidTurn.filter((one) => !taken.has(one.id)),
        split: true,
        // Nothing was said yet: the reply carries on as it was, below the message.
        streaming:
          state.streaming && message.message
            ? {
                ...state.streaming,
                messageId: message.nextMessageId,
                text: "",
                thinking: "",
                toolCalls: [],
                activity: [],
              }
            : state.streaming,
      };
    }

    case "notice":
      return { ...state, notice: message.message };

    case "error": {
      // A retry in progress is not the end of the reply: it keeps streaming.
      if (message.code === "retrying") return { ...state, notice: message.message };
      // The reply so far stays on screen (it used to vanish until a reload), with the reason the
      // server added to it.
      const partial =
        state.streaming &&
        (state.streaming.text || state.streaming.thinking || state.streaming.toolCalls.length)
          ? state.streaming
          : null;
      return {
        ...state,
        busy: false,
        streaming: null,
        endedByError: partial ? partial.messageId : state.endedByError,
        // Rest, but keep the strain: a turn that ended in an error should not
        // look the same as one that ended cleanly.
        body: { ...onRest(state.body, Date.now()), tension: Math.max(0.5, state.body.tension) },
        error: message.message,
        errorReason: message.reason ?? null,
        messages: [
          ...state.messages,
          ...(partial
            ? [
                {
                  id: partial.messageId,
                  sessionId: "",
                  role: "assistant" as const,
                  content: partial.text,
                  thinking: partial.thinking || null,
                  toolCalls: partial.toolCalls,
                  attachments: [],
                  tokensIn: 0,
                  tokensOut: 0,
                  createdAt: new Date().toISOString(),
                },
              ]
            : []),
          // What was added mid-turn stays in the conversation, as it was said.
          ...state.addedMidTurn,
        ],
        addedMidTurn: [],
      };
    }

    default:
      return state;
  }
}

export type { AgentEvent };
