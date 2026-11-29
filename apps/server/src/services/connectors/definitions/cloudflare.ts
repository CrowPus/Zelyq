import { z } from "zod";
import {
  action,
  type ConnectorAction,
  type ConnectorApi,
  type ConnectorDefinition,
} from "../types.js";

/**
 * Cloudflare: domains (DNS) and the cache. Self-managed OAuth clients
 * (Cloudflare, June 2026) give the Connect button; a private client only
 * reaches the account that made it until Cloudflare makes it public. A
 * pasted key is an API token (Zone: Read, DNS: Edit, Cache Purge).
 * Answers come wrapped as { success, result, errors }.
 */

// biome-ignore lint/suspicious/noExplicitAny: Cloudflare answers are untyped
type Json = any;

const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{3,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/, "A domain, like example.com.");

async function result(promise: Promise<unknown>): Promise<Json> {
  const answer = (await promise) as Json;
  if (answer && answer.success === false) {
    throw new Error(
      (answer.errors ?? []).map((e: Json) => e.message).join("; ") || "Cloudflare refused it.",
    );
  }
  return answer?.result ?? answer;
}

async function zoneId(api: ConnectorApi, name: string): Promise<string> {
  const zones = await result(api.get(`/zones?name=${encodeURIComponent(name)}`));
  const found = Array.isArray(zones) ? zones[0] : null;
  if (!found) throw new Error(`${name} is not a domain on this Cloudflare account.`);
  return String(found.id);
}

/** A record's full name: "@" or "" is the domain itself, "www" becomes www.example.com. */
function fullName(name: string, zone: string): string {
  const n = name.trim().toLowerCase().replace(/\.$/, "");
  if (!n || n === "@") return zone;
  return n === zone || n.endsWith(`.${zone}`) ? n : `${n}.${zone}`;
}

const recordType = z.enum(["A", "AAAA", "CNAME", "TXT", "MX"]);

const actions: ConnectorAction[] = [
  action({
    name: "list_domains",
    description: "The account's domains (zones): their status and Cloudflare name servers.",
    input: z.object({}),
    level: "read",
    ops: true,
    words: () => "List the Cloudflare domains",
    async run(api) {
      const zones = (await result(api.get("/zones?per_page=50"))) as Json[];
      return {
        domains: zones.map((z) => ({
          name: z.name,
          status: z.status,
          nameServers: z.name_servers,
          plan: z.plan?.name,
        })),
      };
    },
  }),
  action({
    name: "list_dns_records",
    description: "A domain's DNS records.",
    input: z.object({ domain }),
    level: "read",
    ops: true,
    words: (i) => `Read ${i.domain}'s DNS records on Cloudflare`,
    async run(api, input) {
      const id = await zoneId(api, input.domain);
      const records = (await result(api.get(`/zones/${id}/dns_records?per_page=100`))) as Json[];
      return {
        records: records.map((r) => ({
          type: r.type,
          name: r.name,
          content: r.content,
          proxied: r.proxied,
          ttl: r.ttl,
        })),
      };
    },
  }),
  action({
    name: "set_dns_record",
    description:
      'Make a DNS record say this, or add it (one record per type and name; for A/AAAA/CNAME the old one is replaced). name is "@" for the domain itself or a part like "www".',
    input: z.object({
      domain,
      type: recordType,
      name: z.string().trim().max(200),
      content: z.string().trim().min(1).max(2048),
      proxied: z
        .boolean()
        .optional()
        .describe("Through Cloudflare (orange cloud); A/AAAA/CNAME only"),
      ttl: z.number().int().min(1).max(86400).optional().describe("Seconds; 1 = automatic"),
      priority: z.number().int().min(0).max(65535).optional().describe("MX only; default 10"),
    }),
    level: "write",
    ops: true,
    words: (i) => `Set ${i.type} ${fullName(i.name, i.domain)} → ${i.content} on Cloudflare`,
    async run(api, input) {
      const id = await zoneId(api, input.domain);
      const name = fullName(input.name, input.domain);
      const existing = (await result(
        api.get(`/zones/${id}/dns_records?type=${input.type}&name=${encodeURIComponent(name)}`),
      )) as Json[];
      const body = {
        type: input.type,
        name,
        content: input.content,
        ttl: input.ttl ?? 1,
        ...(["A", "AAAA", "CNAME"].includes(input.type) ? { proxied: input.proxied ?? false } : {}),
        // Cloudflare requires a priority on an MX record.
        ...(input.type === "MX" ? { priority: input.priority ?? 10 } : {}),
      };
      // TXT and MX may hold several records with one name: those are added, not replaced.
      const replace = ["A", "AAAA", "CNAME"].includes(input.type)
        ? existing[0]
        : existing.find((r) => r.content === input.content);
      const saved = replace
        ? await result(api.put(`/zones/${id}/dns_records/${replace.id}`, body))
        : await result(api.post(`/zones/${id}/dns_records`, body));
      return {
        record: {
          type: saved.type,
          name: saved.name,
          content: saved.content,
          proxied: saved.proxied,
        },
        replaced: Boolean(replace),
      };
    },
  }),
  action({
    name: "delete_dns_record",
    description: "Remove a DNS record (for TXT/MX give content to say which one).",
    input: z.object({
      domain,
      type: recordType,
      name: z.string().trim().max(200),
      content: z.string().max(2048).optional(),
    }),
    level: "write",
    ops: true,
    words: (i) => `Remove ${i.type} ${fullName(i.name, i.domain)} on Cloudflare`,
    async run(api, input) {
      const id = await zoneId(api, input.domain);
      const name = fullName(input.name, input.domain);
      const existing = (await result(
        api.get(`/zones/${id}/dns_records?type=${input.type}&name=${encodeURIComponent(name)}`),
      )) as Json[];
      const targets = input.content
        ? existing.filter((r) => r.content === input.content)
        : existing;
      if (targets.length === 0) throw new Error(`There is no ${input.type} record ${name}.`);
      if (targets.length > 1)
        throw new Error(
          `There are ${targets.length} ${input.type} records ${name}: say which with content.`,
        );
      await result(api.delete(`/zones/${id}/dns_records/${targets[0].id}`));
      return { removed: { type: input.type, name, content: targets[0].content } };
    },
  }),
  action({
    name: "purge_cache",
    description: "Empty Cloudflare's cache for a domain (after a deploy), or only some addresses.",
    input: z.object({ domain, urls: z.array(z.string().url()).max(30).optional() }),
    level: "write",
    ops: true,
    words: (i) =>
      `Empty Cloudflare's cache for ${i.urls?.length ? `${i.urls.length} addresses on ` : ""}${i.domain}`,
    async run(api, input) {
      const id = await zoneId(api, input.domain);
      await result(
        api.post(
          `/zones/${id}/purge_cache`,
          input.urls?.length ? { files: input.urls } : { purge_everything: true },
        ),
      );
      return { purged: input.urls?.length ? input.urls : "everything" };
    },
  }),
];

export const cloudflare: ConnectorDefinition = {
  id: "cloudflare",
  name: "Cloudflare",
  blurb: "Ops puts apps on your domains (DNS records) and empties the cache after a deploy.",
  registerUrl: "https://dash.cloudflare.com/?to=/:account/oauth-clients",
  oauth: {
    authorizeUrl: "https://dash.cloudflare.com/oauth2/auth",
    tokenUrl: "https://dash.cloudflare.com/oauth2/token",
    // The names on Cloudflare's OAuth client page (checked 2026-11-29); offline_access gives the refresh token.
    scopes: [
      "account-settings.read",
      "user-details.read",
      "zone.read",
      "dns.write",
      "cache.purge",
      "offline_access",
    ],
    pkce: true,
    manageUrl: "https://dash.cloudflare.com/profile/access-management",
    revoke: async (token, client, fetch) => {
      await fetch("https://dash.cloudflare.com/oauth2/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token,
          client_id: client.id,
          client_secret: client.secret,
        }).toString(),
      });
    },
  },
  key: {
    label:
      "An API token (Cloudflare → My Profile → API Tokens) with Zone Read, DNS Edit and Cache Purge",
    toCredential: (key) => {
      if (!/^[A-Za-z0-9_-]{30,}$/.test(key))
        throw new Error("That does not look like a Cloudflare API token.");
      return { accessToken: key, extra: { mode: "key" } };
    },
  },
  apiBase: () => "https://api.cloudflare.com/client/v4",
  async identify(api) {
    const accounts = (await result(api.get("/accounts?per_page=5"))) as Json[];
    const zones = (await result(api.get("/zones?per_page=1"))) as Json[];
    const name = accounts[0]?.name ?? zones[0]?.account?.name ?? "Cloudflare";
    return `${name} (Cloudflare)`;
  },
  actions,
};
