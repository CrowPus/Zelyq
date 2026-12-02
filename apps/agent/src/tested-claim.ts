import type { ToolCall } from "@zelyq/core";

/**
 * "I tested it and it works" from a turn that never opened the app. Production, 2026-12: replies
 * said a layout was tested and working while no tool had looked at the page that turn, and the
 * person found it broken. A claim like that is only fair after a tool really looked.
 */

/** Tools that look at the running app. */
const LOOKS_AT_THE_APP = new Set([
  "drive_preview",
  "inspect_page",
  "view_preview",
  "walk_preview",
  "check_console_errors",
  "check_network_failures",
  "accessibility_audit",
  "test_responsive_layout",
  "browse_page",
  "qa_pass",
  // The automatic check before a turn ends: it builds and, with the preview up, loads the page.
  "verify",
]);

/** A command that tests or fetches the app: `npm test`, `vitest`, `playwright`, `curl`. */
const TEST_COMMAND =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|e2e)\b|\b(?:vitest|jest|playwright|cypress|curl|wget)\b/i;

/** Whether a tool in this turn looked at, or tested, the app. */
export function lookedAtTheApp(calls: ToolCall[]): boolean {
  return calls.some(
    (call) =>
      !call.isError &&
      (LOOKS_AT_THE_APP.has(call.name) ||
        (call.name === "run_command" &&
          typeof call.input.command === "string" &&
          TEST_COMMAND.test(call.input.command))),
  );
}

/** Code is not a claim: fenced and inline code removed. */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, "\n").replace(/`[^`\n]*`/g, " ");
}

const CLAIMS = [
  // "I checked it in the preview", "We verified on the browser that the menu opens"
  /\b(?:I|I've|I have|We|We've|We have)\s+(?:also\s+|now\s+|just\s+|then\s+)?(?:tested|verified|confirmed|checked)\b[^.\n]{0,80}\b(?:in|on|with|using)\s+the\s+(?:preview|browser|live app|running app)\b/i,
  // "I tested it and the page loads" — "tested" itself; "checked the file" is not a test
  /\b(?:I|I've|I have|We|We've|We have)\s+(?:also\s+|now\s+|just\s+|then\s+)?tested\b[^.\n]{0,80}\b(?:works|working|loads|renders|displays|appears|shows)\b/i,
  // "Tested in the browser", "verified on the preview"
  /\b(?:tested|verified)\s+(?:it\s+|this\s+|everything\s+)?(?:in|on|with)\s+the\s+(?:preview|browser)\b/i,
  // "✅ Tested" / "Tested and working"
  /✅\s*(?:Tested|Verified)\b|\b(?:Tested|Verified) and (?:working|confirmed)\b/i,
];

/** The reply says the app was tested, but no tool looked at it this turn. */
export function untestedClaim(reply: string, calls: ToolCall[]): boolean {
  if (lookedAtTheApp(calls)) return false;
  // "I have not tested it in the browser" is the honest answer, not a claim: a sentence's
  // words from a negation on are left out.
  const words = prose(reply).replace(/\b(?:not|never|untested|\w+n't)\b[^.!?\n]*/gi, " ");
  return CLAIMS.some((claim) => claim.test(words));
}

export const UNTESTED_CLAIM_NUDGE =
  "Your reply says you tested or checked the app, but no tool looked at the running app in this " +
  "turn (no drive_preview, inspect_page or view_preview, no test command), so that reply was taken " +
  "back. Either check it now with one of those tools and then reply with what you saw, or reply " +
  "again without the claim and say plainly what you did not check.";
