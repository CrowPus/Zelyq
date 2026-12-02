/**
 * A reply that has gone off course: the AI thinking aloud in circles, repeating itself, or
 * pasting text from the web that has nothing to do with the app. Production, 2026-12: a Gemini
 * reply on a 340k-token turn reasoned aloud ("Wait! … Ah! … Wait,") for pages and then ran into a
 * Nigerian news article ending in "Also Read: … Share it Let Friends Know". The person saw all of
 * it as the agent's answer.
 *
 * Checked on the words the person sees, never inside code blocks (an app may well contain a
 * "Share it" button or a blog's "Also Read:"). Deliberately narrow: a false alarm throws away a
 * real answer, so each signal is one a normal reply does not give.
 */

export type DriftKind = "thinking_aloud" | "repeating" | "web_text";

/** Prose only: fenced and inline code removed. */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, "\n").replace(/`[^`\n]*`/g, " ");
}

/** "Wait!" / "Wait," / "Ah!" / "Hmm," opening a sentence: an AI reasoning to itself. */
const SELF_TALK =
  /(?:^|[.!?:][ \t]+|\n[ \t]*)(?:Wait[!,.]|Ah[!,]|Hmm[,.!]|Oh wait\b|Actually, wait\b)/g;

/** Boilerplate of news and blog pages, never of an AI's answer about an app. */
const WEB_BOILERPLATE = [
  /Share it,? Let Friends Know/i,
  /<strong>\s*(?:Also Read|Read Also|Related(?: Posts?| News)?)\s*:?\s*<\/strong>/i,
  /^[ \t]*(?:Also Read|Read Also)[ \t]*:[ \t]*$/im,
  /^[ \t]*(?:Click here to subscribe|Subscribe to our newsletter|Follow us on (?:Facebook|Twitter|Instagram))\b/im,
];

/** Why the reply so far has gone off course, or null. */
export function replyDrift(text: string): DriftKind | null {
  const words = prose(text);
  if (WEB_BOILERPLATE.some((pattern) => pattern.test(words))) return "web_text";
  // A sentence or two of second thoughts is normal; eight is a monologue.
  const selfTalk = words.match(SELF_TALK)?.length ?? 0;
  if (selfTalk >= 8) return "thinking_aloud";
  // The same long line again and again: the model is stuck in a loop.
  const counts = new Map<string, number>();
  for (const line of words.split("\n")) {
    const key = line.trim();
    // Table rows and dividers repeat by nature; only sentences count.
    if (key.length < 30 || key.startsWith("|") || (key.match(/[a-z]/gi)?.length ?? 0) < 20)
      continue;
    const seen = (counts.get(key) ?? 0) + 1;
    if (seen >= 4) return "repeating";
    counts.set(key, seen);
  }
  return null;
}

/** Said to the AI before it tries the step again. */
export function driftNudge(kind: DriftKind): string {
  const what =
    kind === "web_text"
      ? "ran into text copied from an unrelated web page (a news article)"
      : kind === "repeating"
        ? "repeated the same lines over and over"
        : 'was you thinking aloud to yourself ("Wait! … Ah! …") instead of an answer';
  return (
    `Your last reply ${what}, so it was taken out of your reply. ` +
    "Answer the person's request now. Keep your reasoning to yourself: the reply is for the " +
    "person, in a few plain sentences, and the work is done with tools. If you are unsure what " +
    "is wrong, check with a tool (read the file, inspect the page) instead of guessing in the reply."
  );
}

/** The reply's last words when it went off course twice: what the person can do. */
export function driftNote(kind: DriftKind): string {
  const what =
    kind === "web_text"
      ? "started writing text from an unrelated web page"
      : kind === "repeating"
        ? "started repeating itself"
        : "started thinking aloud in circles";
  return (
    `_The AI ${what} twice, so this reply was stopped and that text removed. This happens ` +
    "most in long chats: start a New chat (top of the chat; the app, its README and skills carry " +
    "over), or pick another AI in the model menu._"
  );
}
