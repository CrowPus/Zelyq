import { z } from "zod";

/**
 * Outside tools that connect to Zelyq with OAuth: a developer registers the
 * tool with their team, a person says yes on Zelyq's own page, and the tool
 * calls Zelyq's public API (`/api/v1`) as that person, on one team, within
 * the scopes they allowed. Shared by the server (rules) and the web app
 * (screens). Documented in docs/oauth-apps.md.
 */

/** What a tool may ask for. `profile` is always given: who said yes, and on which team. */
export const OAUTH_APP_SCOPES = [
  "profile",
  "apps:read",
  "apps:write",
  "pipelines:read",
  "pipelines:run",
  "deployments:read",
  "deployments:write",
] as const;
export type OAuthAppScope = (typeof OAUTH_APP_SCOPES)[number];
export const oauthAppScopeSchema = z.enum(OAUTH_APP_SCOPES);

/** What each scope lets a tool do, in the words the yes-or-no page shows. */
export const OAUTH_APP_SCOPE_WORDS: Record<OAuthAppScope, string> = {
  profile: "See your name and email address, and the team you choose",
  "apps:read": "See the team’s apps",
  "apps:write": "Create apps in the team",
  "pipelines:read": "See the team’s pipelines, their runs and run logs",
  "pipelines:run": "Start and cancel pipeline runs",
  "deployments:read": "See the team’s environments, deploys and how deployed apps are doing",
  "deployments:write": "Restart, stop and start deployed apps",
};

/** Scopes that change something: the page marks them, and a viewer cannot use them. */
export const OAUTH_APP_WRITE_SCOPES: readonly OAuthAppScope[] = [
  "apps:write",
  "pipelines:run",
  "deployments:write",
];

/** Events a tool can be sent, and the scope a team's yes must include for each. */
export const OAUTH_APP_EVENTS = {
  "app.created": "apps:read",
  "app.deleted": "apps:read",
  "pipeline_run.finished": "pipelines:read",
  "deployment.finished": "deployments:read",
} as const satisfies Record<string, OAuthAppScope>;
export type OAuthAppEvent = keyof typeof OAUTH_APP_EVENTS;
export const OAUTH_APP_EVENT_TYPES = Object.keys(OAUTH_APP_EVENTS) as OAuthAppEvent[];
export const oauthAppEventSchema = z.enum(OAUTH_APP_EVENT_TYPES as [OAuthAppEvent]);

export const OAUTH_APP_EVENT_WORDS: Record<OAuthAppEvent, string> = {
  "app.created": "An app was created",
  "app.deleted": "An app was deleted",
  "pipeline_run.finished": "A pipeline run finished",
  "deployment.finished": "A deploy finished",
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Where a sign-in may return: https; http only on this computer (a desktop
 * tool); or a phone app's own address (`com.example.app:/callback`, a
 * reversed domain, as RFC 8252 says). Never with a #fragment.
 */
export function redirectUriProblem(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "is not an address";
  }
  if (url.hash) return "must not have a #fragment";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:") {
    return LOOPBACK.has(url.hostname) ? null : "must use https (http only for localhost)";
  }
  const scheme = url.protocol.slice(0, -1);
  if (/^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+$/.test(scheme)) return null;
  return "must use https, http on localhost, or an app address like com.example.app:/callback";
}

const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  }, "Use an https address.");

const redirectUri = z
  .string()
  .trim()
  .max(500)
  .superRefine((value, context) => {
    const problem = redirectUriProblem(value);
    if (problem) context.addIssue({ code: "custom", message: `${value} ${problem}.` });
  });

const appFields = {
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).default(""),
  website: httpsUrl,
  logoUrl: httpsUrl.nullable().optional(),
  redirectUris: z.array(redirectUri).min(1).max(10),
  scopes: z
    .array(oauthAppScopeSchema)
    .min(1)
    .max(OAUTH_APP_SCOPES.length)
    .transform((scopes) => [...new Set<OAuthAppScope>(["profile", ...scopes])]),
  eventsUrl: httpsUrl.nullable().optional(),
  events: z.array(oauthAppEventSchema).max(OAUTH_APP_EVENT_TYPES.length).default([]),
};

export const oauthAppCreateSchema = z
  .object({
    ...appFields,
    /** False: a phone or desktop app that cannot keep a secret; it must use PKCE. */
    confidential: z.boolean().default(true),
  })
  .strict();
export type OAuthAppCreate = z.input<typeof oauthAppCreateSchema>;

export const oauthAppUpdateSchema = z
  .object({
    name: appFields.name.optional(),
    description: z.string().trim().max(300).optional(),
    website: appFields.website.optional(),
    logoUrl: appFields.logoUrl,
    redirectUris: appFields.redirectUris.optional(),
    scopes: appFields.scopes.optional(),
    eventsUrl: appFields.eventsUrl,
    events: z.array(oauthAppEventSchema).max(OAUTH_APP_EVENT_TYPES.length).optional(),
  })
  .strict();
export type OAuthAppUpdate = z.input<typeof oauthAppUpdateSchema>;

/** A registered tool, as its own team's admins see it. Never a secret. */
export interface OAuthAppSummary {
  id: string;
  teamId: string;
  clientId: string;
  name: string;
  description: string;
  website: string;
  logoUrl: string | null;
  redirectUris: string[];
  scopes: OAuthAppScope[];
  confidential: boolean;
  /** The secret's last four characters, to tell which one is in use. */
  secretHint: string | null;
  visibility: "private" | "public";
  /** The DNS record that proves the website: TXT at `verifyHost`. */
  verifyHost: string;
  verifyRecord: string;
  verifiedHost: string | null;
  verifiedAt: string | null;
  eventsUrl: string | null;
  events: OAuthAppEvent[];
  hasEventsSecret: boolean;
  /** How many people have said yes to it. */
  connections: number;
  createdAt: string;
  updatedAt: string;
}

/** Shown once, when made or replaced. */
export interface OAuthAppSecrets {
  clientSecret?: string;
  eventsSecret?: string;
}

/** An event sent to a tool, for its page. */
export interface OAuthAppDeliverySummary {
  id: string;
  type: string;
  teamId: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

/** A yes given to a tool: on the account page (one's own) and the team page (everyone's). */
export interface ConnectedApp {
  id: string;
  app: {
    id: string;
    name: string;
    website: string;
    logoUrl: string | null;
    verified: boolean;
  };
  teamId: string;
  teamName: string;
  user: { id: string; name: string; email: string };
  scopes: OAuthAppScope[];
  createdAt: string;
  lastUsedAt: string | null;
}

/** What the yes-or-no page needs. */
export interface OAuthConsentView {
  app: {
    name: string;
    description: string;
    website: string;
    logoUrl: string | null;
    verified: boolean;
    verifiedHost: string | null;
    ownerTeam: string;
  };
  redirectHost: string;
  scopes: OAuthAppScope[];
  /** The teams this person may choose: all of theirs, or only the tool's own while it is private. */
  teams: Array<{ id: string; name: string; role: string; alreadyAllowed: boolean }>;
}

export const oauthConsentSchema = z
  .object({
    client_id: z.string().min(1).max(200),
    redirect_uri: z.string().min(1).max(500),
    response_type: z.string().max(40).optional(),
    scope: z.string().max(500).optional(),
    state: z.string().max(1000).optional(),
    code_challenge: z.string().max(200).optional(),
    code_challenge_method: z.string().max(20).optional(),
  })
  .strip();
export type OAuthConsentQuery = z.infer<typeof oauthConsentSchema>;

export const oauthDecisionSchema = oauthConsentSchema.extend({
  teamId: z.string().min(1).max(100),
  allow: z.boolean(),
});
