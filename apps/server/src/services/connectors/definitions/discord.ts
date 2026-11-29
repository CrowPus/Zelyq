import { z } from "zod";
import { discordWebhook } from "../../ops/channels.js";
import { action, type ConnectorDefinition } from "../types.js";

/**
 * Discord: one channel of the team's server, through a webhook (Server settings →
 * Integrations → Webhooks). Ops' team-wide alerts go there, and the agents post a message
 * when the person asks for one. Nobody is pinged by it. A webhook reaches only its channel,
 * so there is nothing for a person to link.
 */

// biome-ignore lint/suspicious/noExplicitAny: Discord answers are untyped
type Json = any;

export const discord: ConnectorDefinition = {
  id: "discord",
  name: "Discord",
  blurb: "Ops' team alerts arrive in one channel; the agents post there when you ask.",
  registerUrl: "https://support.discord.com/hc/en-us/articles/228383668",
  key: {
    label:
      "The channel's webhook address (Discord → Server settings → Integrations → Webhooks → Copy Webhook URL)",
    toCredential: (key) => {
      let url: string;
      try {
        url = discordWebhook(key);
      } catch (error) {
        throw new Error((error as Error).message);
      }
      return { accessToken: url, extra: { mode: "key" } };
    },
  },
  // The webhook address is the credential; its path is the whole API.
  apiBase: (credential) => credential.accessToken,
  headers: () => ({}),
  async identify(api) {
    const hook = (await api.get("")) as Json;
    return `${String(hook?.name ?? "Webhook")} (Discord)`;
  },
  actions: [
    action({
      name: "post_message",
      description:
        "Post a message in the team's Discord channel (the one the webhook belongs to). Plain text; nobody is pinged.",
      input: z.object({ message: z.string().trim().min(1).max(1900) }),
      level: "write",
      ops: true,
      words: () => "Post in the team's Discord channel",
      async run(api, input) {
        await api.post("?wait=true", {
          content: input.message,
          allowed_mentions: { parse: [] },
        });
        return { posted: true };
      },
    }),
  ],
};
