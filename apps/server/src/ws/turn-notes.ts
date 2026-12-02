import type { ToolCall } from "@zelyq/core";

/**
 * The words a reply ends with when the turn did not end on the AI's own words: it failed, the
 * person stopped it, or the AI stopped without saying anything. Saved INTO the reply, so the
 * chat never shows a blank reply after a reload (production, 2026-12: five replies in a row came
 * back empty from a provider that refused each request, and the person could not tell why).
 */

/** The AI's name as people know it, for "Gemini stopped with an error". */
const AI_NAMES: Record<string, string> = {
  anthropic: "Claude",
  google: "Gemini",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  xai: "Grok",
  mistral: "Mistral",
  groq: "Groq",
  custom: "The AI",
};

export function aiName(provider: string | null | undefined): string {
  return (provider && AI_NAMES[provider]) || "The AI";
}

/** One line of a provider's own message: never a wall of JSON in the chat. */
function shortReason(message: string): string {
  const line = message.replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 297)}…` : line;
}

/**
 * What to add to the reply for an `error` event, or null when it is not the end of the reply
 * (a retry in progress). Codes: the agent's provider codes, its own (`max_tokens`, `refusal`,
 * `ended_broken`, `context_exhausted`) and Auto Mode's stops.
 */
export function errorNote(code: string, message: string, provider?: string | null): string | null {
  const who = aiName(provider);
  const reason = shortReason(message);
  switch (code) {
    case "retrying":
      return null;
    case "unauthorized":
      return `_${who} did not accept the key, so this reply stopped. A team admin can check the key in Team settings → AI keys. (${reason})_`;
    case "rate_limited":
      return `_${who} is busy or out of quota right now, so this reply stopped. Try again in a minute, or pick another AI in the model menu. (${reason})_`;
    case "bad_request":
    case "model_error":
    case "connection":
    case "internal":
      return `_${who} stopped with an error, so this reply ended early. Try again, or pick another AI in the model menu. (${reason})_`;
    default:
      return `_${reason}_`;
  }
}

/** A turn that could not start (no key, a limit, maintenance): its reason, as the reply. */
export function setupNote(message: string): string {
  return `_${shortReason(message)}_`;
}

/** A reply the person stopped: said so, with what was done before the stop. */
export function stoppedNote(calls: ToolCall[]): string {
  const done = workDone(calls);
  return done ? `_Stopped by you. Done before the stop: ${done}._` : "_Stopped by you._";
}

/** A turn that worked but ended without a word: what it did, so the reply is never blank. */
export function noWordsNote(calls: ToolCall[]): string {
  const done = workDone(calls);
  return done
    ? `_The AI finished without writing a reply. What it did: ${done}. Ask it what it changed, or carry on._`
    : "_The AI finished without writing a reply or doing anything. Try again, or pick another AI in the model menu._";
}

/** "changed App.tsx and styles.css; ran 3 commands" from the turn's real tool steps. */
export function workDone(calls: ToolCall[]): string {
  const changed = new Set<string>();
  const removed = new Set<string>();
  let commands = 0;
  for (const call of calls) {
    if (call.isError) continue;
    const path = typeof call.input.path === "string" ? call.input.path : null;
    if ((call.name === "write_file" || call.name === "edit_file") && path) changed.add(path);
    else if (call.name === "delete_file" && path) removed.add(path);
    else if (call.name === "run_command") commands += 1;
  }
  const list = (paths: Set<string>) => {
    const names = [...paths].map((path) => `\`${path}\``);
    return names.length > 6
      ? `${names.slice(0, 6).join(", ")} and ${names.length - 6} more`
      : names.join(", ");
  };
  const parts: string[] = [];
  if (changed.size) parts.push(`changed ${list(changed)}`);
  if (removed.size) parts.push(`removed ${list(removed)}`);
  if (commands) parts.push(`ran ${commands} command${commands === 1 ? "" : "s"}`);
  return parts.join("; ");
}

/** The note after what the reply already says, as its own paragraph. */
export function withNote(content: string, note: string): string {
  return content.trim() ? `${content.trimEnd()}\n\n${note}` : note;
}
