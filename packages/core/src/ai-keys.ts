import { ZelyqError } from "./errors.js";

/**
 * What a person is told when their team has no AI key for something. One wording everywhere, so
 * the way out is always the same: a team admin adds the team's own key (Team settings → AI keys);
 * and where an outside agent (Claude Code, Cursor, Gemini CLI…) can do the work through Zelyq's
 * agent gateway on its own subscription, that is offered too.
 */

/** The parts of Zelyq that need an AI key. */
export type AiSection = "build" | "images" | "video" | "ops" | "voice" | "talk";

/** Where an outside agent can do the same work through the agent gateway (Agents page). */
export const AGENT_CAN_DO: Record<AiSection, boolean> = {
  build: true,
  images: true,
  video: true,
  ops: true,
  voice: false,
  talk: false,
};

/** The reason a refused request carries, so a page can show the notice with its buttons. */
export const NO_AI_KEY_REASON = "no_key";

/**
 * The error for a request refused because the team has no key: the sentence says what is missing
 * and where a team admin adds the team's own key, and, where an outside agent can do the work,
 * that way too. Each sentence is written out whole (not built from parts) so it is translated.
 * `details.reason` lets a page show the AI keys notice with its buttons instead.
 */
/** A provider as Team settings → AI keys names it ("google" and "Google" are "Gemini" there). */
export function aiKeyName(provider: string): string {
  const names: Record<string, string> = {
    anthropic: "Claude",
    claude: "Claude",
    google: "Gemini",
    gemini: "Gemini",
    openai: "OpenAI",
    xai: "Grok",
    grok: "Grok",
    deepseek: "DeepSeek",
    mistral: "Mistral",
    groq: "Groq",
    openrouter: "OpenRouter",
  };
  return names[provider.trim().toLowerCase()] ?? provider;
}

export function noAiKeyError(section: AiSection, named = "AI"): ZelyqError {
  const provider = aiKeyName(named);
  const details = { reason: NO_AI_KEY_REASON, section };
  switch (section) {
    case "build":
      return new ZelyqError(
        "model_error",
        `Your team has no ${provider} key to build apps yet. A team admin adds the team's own key in Team settings → AI keys. Or connect your own agent (Claude Code, Cursor, Gemini CLI…) on the Agents page: it does this work on its own subscription.`,
        details,
      );
    case "images":
      return new ZelyqError(
        "model_error",
        `Your team has no ${provider} key to make images yet. A team admin adds the team's own key in Team settings → AI keys. Or connect your own agent (Claude Code, Cursor, Gemini CLI…) on the Agents page: it does this work on its own subscription.`,
        details,
      );
    case "video":
      return new ZelyqError(
        "model_error",
        `Your team has no ${provider} key to make videos yet. A team admin adds the team's own key in Team settings → AI keys. Or connect your own agent (Claude Code, Cursor, Gemini CLI…) on the Agents page: it does this work on its own subscription.`,
        details,
      );
    case "ops":
      return new ZelyqError(
        "model_error",
        `Your team has no ${provider} key for Ops yet. A team admin adds the team's own key in Team settings → AI keys. Or connect your own agent (Claude Code, Cursor, Gemini CLI…) on the Agents page as the team's DevOps engineer: it does this work on its own subscription.`,
        details,
      );
    case "voice":
      return new ZelyqError(
        "bad_request",
        `Your team has no ${provider} key for voice input yet. A team admin adds the team's own key in Team settings → AI keys.`,
        details,
      );
    case "talk":
      return new ZelyqError(
        "model_error",
        "Talking with Ops uses Gemini, and your team has no Gemini key yet. A team admin adds the team's own key in Team settings → AI keys.",
        details,
      );
  }
}
