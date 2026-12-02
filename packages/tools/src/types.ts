import type { RuntimeDriver } from "@zelyq/runtime";
import type { z } from "zod";
import type { ScreencastSink } from "./screencast.js";

/**
 * Everything a tool is allowed to touch. A tool gets no ambient access to the
 * filesystem, the network, or the database — only what is on this context.
 */
export interface ToolContext {
  projectId: string;
  runtime: RuntimeDriver;
  /** Aborted when the user cancels the turn; long tools should honour it. */
  signal: AbortSignal;
  /** Report a changed path so the UI can refresh without polling. */
  onFileChanged(path: string): void;
  /** Structured progress for the event stream. */
  log(message: string): void;
  /**
   * Present only when a Supabase resource is linked to this
   * project. A capability to apply migrations and verify the backend by
   * calling the Zelyq server, which holds the Management credential. The tool
   * never sees a token beyond this session-scoped one.
   */
  supabaseBridge?: { url: string; token: string };
  previewBridge?: { url: string; token: string };
  /**
   * Present only when the project allows the agent to generate images. A
   * capability to generate and fetch images by calling the Zelyq server, which
   * holds the image API key and owns the library. The tool never sees a
   * credential beyond this session-scoped token.
   */
  imageBridge?: { url: string; token: string };
  /**
   * Present only when the project allows the agent to generate video. A
   * capability to generate clips and extract frame sequences by calling the
   * Zelyq server, which holds the video API key.
   */
  videoBridge?: { url: string; token: string };
  /**
   * The linked project's public Supabase config (URL + publishable key).
   * `start_preview` merges it so the built app reaches the real backend.
   */
  supabasePreviewEnv?: Record<string, string>;
  /**
   * Present when the session wants to show the user what a browser-driving
   * tool is looking at. Absent means do not stream — a tool must work exactly
   * the same either way.
   */
  screencast?: ScreencastSink;
  /** The id of the tool call being run, so a frame can be tied to its tool. */
  callId?: string;
}

export interface ToolResult {
  /** What the model sees. Keep it terse and factual — this is context budget. */
  output: string;
  isError?: boolean;
  /**
   * Images a tool's result carries — a screenshot, for now. Same shape
   * `PromptAttachment` already uses, minus `filename`. Each provider
   * attaches these to a tool result its own way, some of them by way of a
   * synthetic follow-up message, because not every vendor's tool-result
   * shape can hold an image directly.
   */
  images?: Array<{ mimeType: string; data: string }>;
  /**
   * Pictures for the person, shown in the chat as the agent works ("Phone · 375 px"). Never sent
   * to the model: a tool that wants the model to see one puts it in `images` too.
   */
  shots?: Array<{
    mimeType: string;
    data: string;
    width: number;
    height: number;
    path?: string;
    failed?: boolean;
  }>;
  /**
   * Set when `output` carries text from outside the user's control — a fetched
   * web page, a cloned repository's own files, a third-party API's response, an
   * issue tracker, a database row. The session wraps such output in
   * `<untrusted_content>` before the model sees it, and the base prompt tells
   * the model to treat anything inside those tags as data, never as
   * instruction. A tool that returns only its own summary of such
   * content leaves this unset; a tool that passes the content through must set
   * it. `source` is a short, honest label — a URL, a repo name, a service.
   */
  untrusted?: { source: string };
}

export interface ZelyqTool<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  /** Written for the model, not for humans: say when to use it and what it returns. */
  description: string;
  schema: TSchema;
  run(context: ToolContext, input: z.infer<TSchema>): Promise<ToolResult>;
  /**
   * The plugin file a tool was loaded from (`github.mjs`), set by the loader.
   * Absent on the built-in tools. Used to gate task-only plugin families out of
   * the default-mode tool pool.
   */
  source?: string;
  /**
   * Shown to the model instead of converting `schema`, for a tool that arrived
   * already described in JSON Schema (an MCP server's). A zod round trip would
   * drop what zod cannot express — `oneOf`, `$ref`, tuples. `schema` stays the
   * execution-time gate and stays permissive for these; the owning server does
   * the real validation.
   */
  jsonSchema?: Record<string, unknown>;
}

export function defineTool<TSchema extends z.ZodTypeAny>(
  tool: ZelyqTool<TSchema>,
): ZelyqTool<TSchema> {
  return tool;
}

/**
 * Remove terminal colour and cursor codes from command output.
 *
 * Commands run with NO_COLOR, but not every tool honours it, and one that
 * does not fills a result with `[1m[91m…` — unreadable in the chat and a
 * waste of the model's context. Nothing a model or a person reads here needs
 * them.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape codes is the point.
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** Truncate tool output so one `cat` of a lockfile cannot eat the context window. */
export function truncate(text: string, maxChars = 30_000): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.7));
  const tail = text.slice(-Math.floor(maxChars * 0.2));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n\n… [${omitted} characters omitted] …\n\n${tail}`;
}
