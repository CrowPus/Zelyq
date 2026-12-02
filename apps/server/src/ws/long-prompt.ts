/**
 * A long message is worked from a file in the app, not carried in the chat. A pasted spec used to
 * be inlined into the message the AI receives, so it was sent to the AI again on every step for
 * the rest of the chat, which is what makes a chat long. The founder's own way of working: paste
 * the prompt into a file in the app and tell the agent its name. Zelyq now does that for them:
 * the file lives in `.zelyq/prompts/`, the AI reads it there and removes it when the work is done.
 */

/** A text attachment this long is saved in the app (the same size the composer turns a paste into a file). */
export const LONG_PROMPT_CHARS = 2500;

export const PROMPTS_DIR = ".zelyq/prompts";

/** "Pasted text 2.txt" at 21:30:05 → ".zelyq/prompts/pasted-text-2-2026-12-02-213005.txt". */
export function promptPath(filename: string, at: Date, taken: (path: string) => boolean): string {
  const dot = filename.lastIndexOf(".");
  const stem = (dot > 0 ? filename.slice(0, dot) : filename)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const ext =
    dot > 0
      ? filename
          .slice(dot + 1)
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "")
      : "";
  const stamp = at.toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "");
  const base = `${PROMPTS_DIR}/${stem || "message"}-${stamp}`;
  const suffix = `.${ext || "txt"}`;
  let path = `${base}${suffix}`;
  for (let n = 2; taken(path); n += 1) path = `${base}-${n}${suffix}`;
  return path;
}

/** What the AI is given instead of the text itself. */
export function longPromptNote(
  saved: Array<{ filename: string; path: string; lines: number }>,
): string {
  const files = saved
    .map((one) => `\`${one.path}\` (${one.filename}, ${one.lines} lines)`)
    .join(", ");
  const one = saved.length === 1;
  return (
    `\n\n<long_message>\nThe person's message was long, so Zelyq saved ${one ? "it" : "its long parts"} ` +
    `in the app as ${files}. ${one ? "It is" : "They are"} part of what they asked: read ` +
    `${one ? "it" : "each"} in full with read_file before you start (in parts if it is very long), ` +
    "and work from there.\n" +
    "- Start your reply with one sentence telling them, in their language: " +
    `your message was long, so you saved it as ${saved.map((s) => `\`${s.path}\``).join(" and ")} and worked from ${one ? "that file" : "those files"}.\n` +
    `- When the work ${one ? "it asks" : "they ask"} for is done, remove ${one ? "the file" : "the files"} with delete_file. ` +
    `If work is left for a later message, keep ${one ? "it" : "them"} and say so.\n` +
    "- End your reply with one short line: for a long prompt next time, they can open the code " +
    "editor, paste it into a file in the app, and tell you the file's name.\n</long_message>"
  );
}
