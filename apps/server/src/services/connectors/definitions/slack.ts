import { z } from "zod";
import { action, type ConnectorAction, type ConnectorDefinition } from "../types.js";

/**
 * Slack: the team's channels, for messages people asked for (a deploy went
 * out, an error is back). "Add to Slack" (OAuth v2) gives Zelyq a bot token
 * for the workspace; a pasted key is a bot token (xoxb-…). Slack answers
 * 200 with { ok: false, error } when something is wrong.
 */

// biome-ignore lint/suspicious/noExplicitAny: Slack answers are untyped
type Json = any;

async function ok(promise: Promise<unknown>): Promise<Json> {
  const answer = (await promise) as Json;
  if (!answer?.ok) {
    const error = String(answer?.error ?? "unknown_error");
    throw new Error(
      error === "not_in_channel"
        ? "Zelyq's Slack app is not in that channel: invite it there (/invite @Zelyq) first."
        : error === "channel_not_found"
          ? "Slack has no channel by that name the app can see."
          : `Slack said ${error}.`,
    );
  }
  return answer;
}

const channel = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .describe('A channel id (C…) or its name, like "#deploys"');

async function channelId(
  api: Parameters<ConnectorAction["run"]>[0],
  name: string,
): Promise<string> {
  if (/^[CG][A-Z0-9]{6,}$/.test(name)) return name;
  const wanted = name.replace(/^#/, "").toLowerCase();
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const list = await ok(
      api.get(
        `/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      ),
    );
    const found = (list.channels ?? []).find((c: Json) => c.name === wanted);
    if (found) return String(found.id);
    cursor = list.response_metadata?.next_cursor ?? "";
    if (!cursor) break;
  }
  throw new Error(`Slack has no channel #${wanted} the app can see.`);
}

const actions: ConnectorAction[] = [
  action({
    name: "list_channels",
    description: "The workspace's channels Zelyq's Slack app can see, and whether it is in each.",
    input: z.object({}),
    level: "read",
    ops: true,
    words: () => "List the Slack channels",
    async run(api) {
      const list = await ok(
        api.get(
          "/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=200",
        ),
      );
      return {
        channels: (list.channels ?? []).map((c: Json) => ({
          id: c.id,
          name: `#${c.name}`,
          member: c.is_member,
          private: c.is_private,
        })),
      };
    },
  }),
  action({
    name: "post_message",
    description:
      "Post a message to a channel (only one the person asked for). Slack's own formatting (*bold*, <url|text>) works.",
    input: z.object({ channel, text: z.string().trim().min(1).max(4000) }),
    level: "write",
    ops: true,
    words: (i) =>
      `Post in Slack ${i.channel.startsWith("#") || /^[CG]/.test(i.channel) ? i.channel : `#${i.channel}`}`,
    async run(api, input) {
      const id = await channelId(api, input.channel);
      const sent = await ok(
        api.post("/chat.postMessage", { channel: id, text: input.text, unfurl_links: false }),
      );
      return { posted: true, channel: id, at: sent.ts };
    },
  }),
];

export const slack: ConnectorDefinition = {
  id: "slack",
  name: "Slack",
  blurb: "The agents post in the team's channels when asked: a deploy went out, an error is back.",
  registerUrl: "https://api.slack.com/apps",
  oauth: {
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    // chat:write + im:write + users:read(.email): Ops' alerts reach each person's direct messages.
    scopes: [
      "chat:write",
      "chat:write.public",
      "channels:read",
      "groups:read",
      "im:write",
      "users:read",
      "users:read.email",
    ],
    scopeSeparator: ",",
    manageUrl: "https://slack.com/apps/manage",
    revoke: async (token, _client, fetch) => {
      await fetch("https://slack.com/api/auth.revoke", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
    },
    async fromToken(answer) {
      // Slack answers 200 with ok: false on a bad code.
      if (answer.ok === false) throw new Error(`Slack said ${String(answer.error ?? "no")}.`);
      return {
        accessToken: String(answer.access_token ?? ""),
        refreshToken: typeof answer.refresh_token === "string" ? answer.refresh_token : null,
        extra: { mode: "oauth", team: String((answer.team as Json)?.name ?? "") },
      };
    },
  },
  key: {
    label: "A bot token (api.slack.com/apps → your app → OAuth & Permissions), xoxb-…",
    toCredential: (key) => {
      if (!key.startsWith("xoxb-")) throw new Error("A Slack bot token starts with xoxb-.");
      return { accessToken: key, extra: { mode: "key" } };
    },
  },
  apiBase: () => "https://slack.com/api",
  headers: (credential) => ({
    authorization: `Bearer ${credential.accessToken}`,
    "content-type": "application/json; charset=utf-8",
  }),
  async identify(api) {
    const me = await ok(api.get("/auth.test"));
    return `${me.team ?? "Slack"} (Slack)`;
  },
  actions,
};
