import { telegramToken } from "../../ops/channels.js";
import type { ConnectorDefinition } from "../types.js";

/**
 * Telegram: a bot of the team's (made with @BotFather) that tells each person who linked
 * their chat what they asked to hear: Ops' alerts, a message they asked for, "the agent is
 * done". There is no team chat: each person links their own in Ops → Alerts, so agents
 * reach it only through "message me". A pasted key is the bot's token.
 */

// biome-ignore lint/suspicious/noExplicitAny: Telegram answers are untyped
type Json = any;

export const telegram: ConnectorDefinition = {
  id: "telegram",
  name: "Telegram",
  blurb: 'Each person links their own chat; Ops\' alerts and "the agent is done" arrive there.',
  registerUrl: "https://t.me/BotFather",
  key: {
    label: "The bot's token (Telegram → @BotFather → /newbot; it reads 123456:ABC…)",
    toCredential: (key) => {
      const token = telegramToken(key);
      if (!token)
        throw new Error("That does not look like a Telegram bot token (it reads 123456:ABC…).");
      return { accessToken: token, extra: { mode: "key" } };
    },
  },
  apiBase: (credential) => `https://api.telegram.org/bot${credential.accessToken}`,
  headers: () => ({}),
  async identify(api) {
    const me = (await api.get("/getMe")) as Json;
    if (!me?.ok || !me.result?.username) throw new Error("Telegram did not accept that token.");
    return `@${String(me.result.username)} (Telegram)`;
  },
  actions: [],
};
