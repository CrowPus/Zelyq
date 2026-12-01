import type { AttachmentRef } from "@zelyq/core";

/**
 * Starting an app from a prompt (the Apps page's composer): the app gets a name from what was
 * asked, and its first message waits in this tab until the app's chat is connected, then goes
 * by itself, exactly as if it had been typed there.
 */

/** A paste longer than this becomes a file next to the message, as chat tools do. */
export const PASTE_AS_FILE_CHARS = 2500;

/** Words a request starts with that say nothing about what it is. */
const FILLER =
  /^(?:(?:please|pls|hey|hi|hello|can you|could you|would you|i want(?: you)? to|i want|i need|i'd like(?: you)? to|i would like(?: you)? to|let's|lets|help me|go ahead and)\s+)*(?:(?:build|create|make|generate|design|develop|write|code|set up|setup)\s+(?:me\s+|us\s+)?)?(?:(?:a|an|the|my|our|some|simple|small|new|quick|basic)\s+)*/i;

/** "Build me a todo app with dark mode" → "Todo app with dark mode". */
export function nameFromPrompt(prompt: string): string {
  const line =
    prompt
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find((part) => part && !part.startsWith("/")) ?? "";
  const words = line
    .replace(FILLER, "")
    .replace(/[`*_#>"“”'’()[\]{}<>]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
  let name = words.join(" ").replace(/[.,;:!?-]+$/, "");
  if (name.length > 60) name = `${name.slice(0, 60).replace(/\s+\S*$/, "")}`;
  if (!name) return "New app";
  return name[0]!.toUpperCase() + name.slice(1);
}

/** A long paste as a file: "Pasted text.txt", "Pasted text 2.txt", … */
export function pastedFile(text: string, taken: string[]): File {
  let name = "Pasted text.txt";
  for (let n = 2; taken.includes(name); n += 1) name = `Pasted text ${n}.txt`;
  return new File([text], name, { type: "text/plain" });
}

/** Lines in a pasted text, for its chip ("120 lines"). */
export function lineCount(text: string): number {
  return text.split(/\r?\n/).length;
}

/** How the agent works on the first message, as picked in the box (the chat's own menu). */
export interface StartModes {
  engineer?: boolean;
  architect?: boolean;
  auto?: boolean;
}

export interface PendingFirstMessage {
  text: string;
  attachments: AttachmentRef[];
  modes?: StartModes;
}

const keyOf = (projectId: string) => `zelyq.first-message.${projectId}`;

export function savePending(projectId: string, pending: PendingFirstMessage): void {
  try {
    sessionStorage.setItem(keyOf(projectId), JSON.stringify(pending));
  } catch {
    // Without storage the app still opens; the person sends the message again.
  }
}

/** The waiting first message, if any (left in place until it is sent: see clearPending). */
export function peekPending(projectId: string): PendingFirstMessage | null {
  try {
    const raw = sessionStorage.getItem(keyOf(projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingFirstMessage;
    return typeof parsed?.text === "string" && Array.isArray(parsed.attachments) ? parsed : null;
  } catch {
    return null;
  }
}

/** Sent: gone, so a refresh never sends it twice. */
export function clearPending(projectId: string): void {
  try {
    sessionStorage.removeItem(keyOf(projectId));
  } catch {
    // Nothing kept, nothing to clear.
  }
}

/** Files the agent can read: images go to the model as images, the rest as text. */
export const ATTACH_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,.txt,.md,.markdown,.json,.csv,.tsv,.yaml,.yml,.xml,.html,.css,.js,.jsx,.ts,.tsx,.py,.sql,.env.example,.toml,.ini,.log,text/*";
