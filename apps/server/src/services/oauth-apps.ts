import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import {
  type ConnectedApp,
  newId,
  OAUTH_APP_EVENTS,
  OAUTH_APP_SCOPES,
  OAUTH_APP_WRITE_SCOPES,
  type OAuthAppCreate,
  type OAuthAppDeliverySummary,
  type OAuthAppEvent,
  type OAuthAppScope,
  type OAuthAppSecrets,
  type OAuthAppSummary,
  type OAuthAppUpdate,
  type OAuthConsentQuery,
  type OAuthConsentView,
  oauthAppCreateSchema,
  oauthAppUpdateSchema,
  roleAtLeast,
  type User,
  ZelyqError,
} from "@zelyq/core";
import type { OauthAppAuthorizationRow, OauthAppRow, Store } from "@zelyq/db";
import type { AccessControl } from "./access.js";
import { guardedRequest } from "./net-guard.js";
import type { SecretBox } from "./secrets.js";

/**
 * Outside tools that connect to Zelyq with OAuth 2.0 (the authorization code
 * flow, PKCE for apps that cannot keep a secret) and then call `/api/v1` as
 * the person who said yes, on the one team they chose, within the scopes they
 * allowed. What the person may do still decides: a token never reaches past
 * their role, and leaving the team ends it.
 *
 * - A tool is registered by a team admin and reaches only that team until its
 *   website is proven with a DNS record and it is made public.
 * - Codes live 10 minutes, access tokens an hour, refresh tokens 60 days. A
 *   refresh token is used once; a second use ends its whole family.
 * - Only SHA-256 fingerprints of codes, tokens and client secrets are stored.
 */

const CODE_MINUTES = 10;
const ACCESS_MINUTES = 60;
const REFRESH_DAYS = 60;
const MAX_APPS_PER_TEAM = 25;
const TOUCH_EVERY_MS = 5 * 60_000;
const DELIVERY_GIVE_UP_MS = 24 * 60 * 60_000;
const DELIVERY_KEEP_MS = 7 * 24 * 60 * 60_000;
const DELIVERY_BATCH = 25;

export const APP_ACCESS_PREFIX = "zlq_at_";
const APP_REFRESH_PREFIX = "zlq_rt_";
const APP_CODE_PREFIX = "zlq_code_";
const CLIENT_ID_PREFIX = "zlq_app_";
const CLIENT_SECRET_PREFIX = "zlq_secret_";
const EVENTS_SECRET_PREFIX = "zlq_whsec_";
const VERIFY_PREFIX = "zelyq-app-verification=";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = (prefix: string, bytes = 32) =>
  `${prefix}${randomBytes(bytes).toString("base64url")}`;
const parse = <T>(text: string, fallback: T): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};
const sameHash = (a: string, b: string) => {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * A return address matches the registered one exactly; on this computer
 * (http loopback) any port does, since a desktop tool takes whichever port is
 * free (RFC 8252 §7.3).
 */
function sameReturn(registered: string, asked: string): boolean {
  if (registered === asked) return true;
  try {
    const a = new URL(registered);
    const b = new URL(asked);
    return (
      a.protocol === "http:" &&
      b.protocol === "http:" &&
      LOOPBACK_HOSTS.has(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search &&
      !b.hash &&
      !b.username &&
      !b.password
    );
  } catch {
    return false;
  }
}

/** A protocol error for the token, revoke and authorize answers (RFC 6749 §5.2). */
export class AppOAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Who a `/api/v1` call acts as. */
export interface AppCaller {
  user: User;
  teamId: string;
  appId: string;
  appName: string;
  authorizationId: string;
  scopes: Set<OAuthAppScope>;
}

export interface OAuthAppOptions {
  /** This server's own address, for the record a developer sees. */
  publicUrl?: string | null;
  /** For tests: DNS, the network and the clock. */
  resolveTxt?: (host: string) => Promise<string[][]>;
  send?: (
    url: string,
    init: { headers: Record<string, string>; body: string },
  ) => Promise<{ status: number }>;
  now?: () => number;
  log?: (error: unknown, message: string) => void;
  /** Whether the feature is on for this person and team (the server's switches). */
  featureOn?: (userId: string, teamId: string) => Promise<boolean>;
}

export class OAuthAppService {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly pending = new Set<Promise<void>>();
  private readonly touched = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly access: AccessControl,
    private readonly secrets: SecretBox,
    /** Public so tests can stand in for DNS, the network and the clock. */
    readonly options: OAuthAppOptions = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
  private iso(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }

  // ------------------------------------------------------------ registering

  async list(user: User, teamId: string): Promise<OAuthAppSummary[]> {
    await this.access.requireTeamRole(user, teamId, "admin");
    const apps = await this.store.oauthApps.listForTeam(teamId);
    return await Promise.all(apps.map((app) => this.summary(app)));
  }

  async create(
    user: User,
    teamId: string,
    body: OAuthAppCreate,
  ): Promise<{ app: OAuthAppSummary; secrets: OAuthAppSecrets }> {
    await this.access.requireTeamRole(user, teamId, "admin");
    const input = oauthAppCreateSchema.parse(body);
    if ((await this.store.oauthApps.listForTeam(teamId)).length >= MAX_APPS_PER_TEAM) {
      throw new ZelyqError(
        "bad_request",
        "A team can register up to 25 apps. Delete one it no longer uses first.",
      );
    }
    this.requireEventsUrl(input.events, input.eventsUrl ?? null);
    const clientSecret = input.confidential ? token(CLIENT_SECRET_PREFIX) : null;
    const eventsSecret = input.eventsUrl ? token(EVENTS_SECRET_PREFIX, 24) : null;
    const at = this.iso();
    const row: OauthAppRow = {
      id: newId("oauthApp"),
      teamId,
      clientId: token(CLIENT_ID_PREFIX, 16),
      name: input.name,
      description: input.description,
      website: input.website,
      logoUrl: input.logoUrl ?? null,
      redirectUris: JSON.stringify(input.redirectUris),
      scopes: JSON.stringify(input.scopes),
      secretHash: clientSecret ? hash(clientSecret) : null,
      secretHint: clientSecret ? clientSecret.slice(-4) : null,
      visibility: "private",
      verifyToken: randomBytes(16).toString("hex"),
      verifiedHost: null,
      verifiedAt: null,
      eventsUrl: input.eventsUrl ?? null,
      events: JSON.stringify(input.events),
      eventsSecret: eventsSecret ? this.secrets.encrypt(eventsSecret) : null,
      createdBy: user.id,
      createdAt: at,
      updatedAt: at,
    };
    await this.store.oauthApps.create(row);
    await this.access.recordChange(user, {
      teamId,
      action: "oauth_app.created",
      detail: { app: row.name, appId: row.id },
    });
    return {
      app: await this.summary(row),
      secrets: {
        ...(clientSecret ? { clientSecret } : {}),
        ...(eventsSecret ? { eventsSecret } : {}),
      },
    };
  }

  async update(
    user: User,
    teamId: string,
    appId: string,
    body: OAuthAppUpdate,
  ): Promise<{ app: OAuthAppSummary; secrets: OAuthAppSecrets }> {
    const app = await this.ownApp(user, teamId, appId);
    const input = oauthAppUpdateSchema.parse(body);
    const patch: Partial<OauthAppRow> = { updatedAt: this.iso() };
    if (input.name !== undefined) patch.name = input.name;
    if (input.description !== undefined) patch.description = input.description;
    if (input.logoUrl !== undefined) patch.logoUrl = input.logoUrl;
    if (input.redirectUris !== undefined) patch.redirectUris = JSON.stringify(input.redirectUris);
    if (input.scopes !== undefined) patch.scopes = JSON.stringify(input.scopes);
    if (input.events !== undefined) patch.events = JSON.stringify(input.events);
    if (input.eventsUrl !== undefined) patch.eventsUrl = input.eventsUrl;
    const eventsUrl = input.eventsUrl !== undefined ? input.eventsUrl : app.eventsUrl;
    const events = input.events ?? parse<OAuthAppEvent[]>(app.events, []);
    this.requireEventsUrl(events, eventsUrl);
    // The first events address gets a signing secret, shown once.
    let eventsSecret: string | null = null;
    if (eventsUrl && !app.eventsSecret) {
      eventsSecret = token(EVENTS_SECRET_PREFIX, 24);
      patch.eventsSecret = this.secrets.encrypt(eventsSecret);
    }
    // A new website is not proven: the app is private again until it is.
    let madePrivate = false;
    if (input.website !== undefined && input.website !== app.website) {
      patch.website = input.website;
      if (new URL(input.website).hostname !== app.verifiedHost) {
        patch.verifiedHost = null;
        patch.verifiedAt = null;
        if (app.visibility === "public") {
          patch.visibility = "private";
          madePrivate = true;
        }
      }
    }
    await this.store.oauthApps.update(app.id, patch);
    if (madePrivate) await this.store.oauthApps.authorizations.removeOutsideTeam(app.id, teamId);
    await this.access.recordChange(user, {
      teamId,
      action: "oauth_app.updated",
      detail: { app: patch.name ?? app.name, appId: app.id, madePrivate },
    });
    return {
      app: await this.summary({ ...app, ...patch }),
      secrets: eventsSecret ? { eventsSecret } : {},
    };
  }

  async remove(user: User, teamId: string, appId: string): Promise<void> {
    const app = await this.ownApp(user, teamId, appId);
    await this.store.oauthApps.remove(app.id);
    await this.access.recordChange(user, {
      teamId,
      action: "oauth_app.deleted",
      detail: { app: app.name, appId: app.id },
    });
  }

  /** A new client secret: the old one stops working at once. */
  async resetSecret(
    user: User,
    teamId: string,
    appId: string,
  ): Promise<{ app: OAuthAppSummary; secrets: OAuthAppSecrets }> {
    const app = await this.ownApp(user, teamId, appId);
    if (!app.secretHash) {
      throw new ZelyqError(
        "bad_request",
        "This app has no secret: it is a phone or desktop app, which signs in with PKCE.",
      );
    }
    const clientSecret = token(CLIENT_SECRET_PREFIX);
    const patch = {
      secretHash: hash(clientSecret),
      secretHint: clientSecret.slice(-4),
      updatedAt: this.iso(),
    };
    await this.store.oauthApps.update(app.id, patch);
    await this.access.recordChange(user, {
      teamId,
      action: "oauth_app.secret_reset",
      detail: { app: app.name, appId: app.id, secret: "client" },
    });
    return { app: await this.summary({ ...app, ...patch }), secrets: { clientSecret } };
  }

  async resetEventsSecret(
    user: User,
    teamId: string,
    appId: string,
  ): Promise<{ app: OAuthAppSummary; secrets: OAuthAppSecrets }> {
    const app = await this.ownApp(user, teamId, appId);
    const eventsSecret = token(EVENTS_SECRET_PREFIX, 24);
    const patch = { eventsSecret: this.secrets.encrypt(eventsSecret), updatedAt: this.iso() };
    await this.store.oauthApps.update(app.id, patch);
    await this.access.recordChange(user, {
      teamId,
      action: "oauth_app.secret_reset",
      detail: { app: app.name, appId: app.id, secret: "events" },
    });
    return { app: await this.summary({ ...app, ...patch }), secrets: { eventsSecret } };
  }

  /** Looks for the website's DNS record; proven, the app may be made public. */
  async verify(user: User, teamId: string, appId: string): Promise<OAuthAppSummary> {
    const app = await this.ownApp(user, teamId, appId);
    const host = new URL(app.website).hostname;
    const wanted = `${VERIFY_PREFIX}${app.verifyToken}`;
    const lookup = this.options.resolveTxt ?? resolveTxt;
    let found = false;
    for (const name of [`_zelyq.${host}`, host]) {
      const records = await lookup(name).catch(() => [] as string[][]);
      if (records.some((parts) => parts.join("").trim() === wanted)) {
        found = true;
        break;
      }
    }
    if (!found) {
      throw new ZelyqError(
        "bad_request",
        "The record was not found yet. Add it, wait a few minutes, and check again.",
        { reason: "record_missing" },
      );
    }
    const patch = { verifiedHost: host, verifiedAt: this.iso(), updatedAt: this.iso() };
    await this.store.oauthApps.update(app.id, patch);
    return await this.summary({ ...app, ...patch });
  }

  async setVisibility(
    user: User,
    teamId: string,
    appId: string,
    visibility: "private" | "public",
  ): Promise<OAuthAppSummary> {
    const app = await this.ownApp(user, teamId, appId);
    if (visibility === "public" && app.verifiedHost !== new URL(app.website).hostname) {
      throw new ZelyqError(
        "bad_request",
        "Prove the website first: add its DNS record, then check it. Only then can the app be public.",
        { reason: "not_verified" },
      );
    }
    const patch = { visibility, updatedAt: this.iso() };
    await this.store.oauthApps.update(app.id, patch);
    // Private again: only its own team keeps its yes.
    if (visibility === "private") {
      await this.store.oauthApps.authorizations.removeOutsideTeam(app.id, teamId);
    }
    await this.access.recordChange(user, {
      teamId,
      action: "oauth_app.visibility_changed",
      detail: { app: app.name, appId: app.id, visibility },
    });
    return await this.summary({ ...app, ...patch });
  }

  async deliveries(user: User, teamId: string, appId: string): Promise<OAuthAppDeliverySummary[]> {
    const app = await this.ownApp(user, teamId, appId);
    const rows = await this.store.oauthApps.deliveries.listForApp(app.id, 50);
    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      teamId: row.teamId,
      status: row.status as OAuthAppDeliverySummary["status"],
      attempts: row.attempts,
      lastError: row.lastError,
      createdAt: row.createdAt,
      deliveredAt: row.deliveredAt,
    }));
  }

  /** A `ping` to the events address, to try it. */
  async sendTest(user: User, teamId: string, appId: string): Promise<void> {
    const app = await this.ownApp(user, teamId, appId);
    if (!app.eventsUrl || !app.eventsSecret) {
      throw new ZelyqError("bad_request", "Set the events address first.");
    }
    await this.queue(app.id, teamId, "ping", { app: app.name });
    await this.deliver();
  }

  private requireEventsUrl(events: string[], eventsUrl: string | null | undefined): void {
    if (events.length > 0 && !eventsUrl) {
      throw new ZelyqError("bad_request", "Events need an events address to be sent to.");
    }
  }

  private async ownApp(user: User, teamId: string, appId: string): Promise<OauthAppRow> {
    await this.access.requireTeamRole(user, teamId, "admin");
    const app = await this.store.oauthApps.findById(appId);
    if (!app || app.teamId !== teamId) throw ZelyqError.notFound("App", appId);
    return app;
  }

  private async summary(app: OauthAppRow): Promise<OAuthAppSummary> {
    const host = new URL(app.website).hostname;
    const authorizations = await this.store.oauthApps.authorizations.listForApp(app.id);
    return {
      id: app.id,
      teamId: app.teamId,
      clientId: app.clientId,
      name: app.name,
      description: app.description,
      website: app.website,
      logoUrl: app.logoUrl,
      redirectUris: parse<string[]>(app.redirectUris, []),
      scopes: parse<OAuthAppScope[]>(app.scopes, []),
      confidential: Boolean(app.secretHash),
      secretHint: app.secretHint,
      visibility: app.visibility === "public" ? "public" : "private",
      verifyHost: `_zelyq.${host}`,
      verifyRecord: `${VERIFY_PREFIX}${app.verifyToken}`,
      verifiedHost: app.verifiedHost,
      verifiedAt: app.verifiedAt,
      eventsUrl: app.eventsUrl,
      events: parse<OAuthAppEvent[]>(app.events, []),
      hasEventsSecret: Boolean(app.eventsSecret),
      connections: authorizations.length,
      createdAt: app.createdAt,
      updatedAt: app.updatedAt,
    };
  }

  // ---------------------------------------------------------- the yes or no

  /** The app behind a sign-in, if its client id and return address are ones Zelyq knows. */
  private async consentApp(query: OAuthConsentQuery): Promise<OauthAppRow> {
    const app = await this.store.oauthApps.findByClientId(query.client_id);
    if (!app) {
      throw new ZelyqError("bad_request", "This app is not registered with Zelyq.", {
        reason: "unknown_client",
      });
    }
    if (!parse<string[]>(app.redirectUris, []).some((uri) => sameReturn(uri, query.redirect_uri))) {
      throw new ZelyqError(
        "bad_request",
        "This app asked to return to an address it did not register.",
        { reason: "bad_redirect" },
      );
    }
    return app;
  }

  /** What the request asks, checked; an error the app should hear goes back to it. */
  private requested(app: OauthAppRow, query: OAuthConsentQuery): OAuthAppScope[] {
    if (query.response_type !== "code") {
      throw new AppOAuthError("unsupported_response_type", "Only response_type=code is supported.");
    }
    if (query.code_challenge || query.code_challenge_method) {
      if (
        query.code_challenge_method !== "S256" ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(query.code_challenge ?? "")
      ) {
        throw new AppOAuthError("invalid_request", "PKCE must use code_challenge_method=S256.");
      }
    } else if (!app.secretHash) {
      throw new AppOAuthError(
        "invalid_request",
        "This app has no secret: PKCE (S256) is required.",
      );
    }
    const allowed = parse<OAuthAppScope[]>(app.scopes, []);
    const asked = (query.scope ?? "").split(/[\s+]+/).filter(Boolean);
    if (asked.length === 0) return allowed;
    const unknown = asked.filter(
      (scope) => !(OAUTH_APP_SCOPES as readonly string[]).includes(scope),
    );
    if (unknown.length) {
      throw new AppOAuthError("invalid_scope", `Unknown scope: ${unknown.join(", ")}.`);
    }
    const notAllowed = asked.filter((scope) => !allowed.includes(scope as OAuthAppScope));
    if (notAllowed.length) {
      throw new AppOAuthError(
        "invalid_scope",
        `This app is not registered for: ${notAllowed.join(", ")}.`,
      );
    }
    return [...new Set<OAuthAppScope>(["profile", ...(asked as OAuthAppScope[])])];
  }

  /** Where to send the browser with an error the app should hear. */
  errorRedirect(query: OAuthConsentQuery, error: AppOAuthError): string {
    const url = new URL(query.redirect_uri);
    url.searchParams.set("error", error.code);
    url.searchParams.set("error_description", error.message);
    if (query.state) url.searchParams.set("state", query.state);
    return url.href;
  }

  async consentView(
    user: User,
    query: OAuthConsentQuery,
  ): Promise<{ view: OAuthConsentView } | { redirect: string }> {
    const app = await this.consentApp(query);
    let scopes: OAuthAppScope[];
    try {
      scopes = this.requested(app, query);
    } catch (error) {
      if (error instanceof AppOAuthError) return { redirect: this.errorRedirect(query, error) };
      throw error;
    }
    const teams = await this.choosableTeams(user, app);
    if (teams.length === 0) {
      throw new ZelyqError(
        "forbidden",
        "This app is still private to the team that made it, and you are not in that team.",
        { reason: "private_app" },
      );
    }
    const owner = await this.store.teams.findById(app.teamId);
    const allowed = await this.store.oauthApps.authorizations.listForApp(app.id);
    return {
      view: {
        app: {
          name: app.name,
          description: app.description,
          website: app.website,
          logoUrl: app.logoUrl,
          verified: Boolean(app.verifiedHost),
          verifiedHost: app.verifiedHost,
          ownerTeam: owner?.name ?? "",
        },
        redirectHost: new URL(query.redirect_uri).host || query.redirect_uri,
        scopes,
        teams: teams.map((team) => ({
          id: team.id,
          name: team.name,
          role: team.role,
          alreadyAllowed: allowed.some(
            (row) =>
              row.userId === user.id &&
              row.teamId === team.id &&
              scopes.every((scope) => parse<string[]>(row.scopes, []).includes(scope)),
          ),
        })),
      },
    };
  }

  private async choosableTeams(user: User, app: OauthAppRow) {
    const teams = await this.store.teams.listForUser(user.id);
    return app.visibility === "public" ? teams : teams.filter((team) => team.id === app.teamId);
  }

  /** The person's answer: a code for the app (or its "no"), and where to send the browser. */
  async decide(
    user: User,
    query: OAuthConsentQuery & { teamId: string; allow: boolean },
  ): Promise<{ redirect: string }> {
    const app = await this.consentApp(query);
    let scopes: OAuthAppScope[];
    try {
      scopes = this.requested(app, query);
    } catch (error) {
      if (error instanceof AppOAuthError) return { redirect: this.errorRedirect(query, error) };
      throw error;
    }
    if (!query.allow) {
      return {
        redirect: this.errorRedirect(
          query,
          new AppOAuthError("access_denied", "The person said no."),
        ),
      };
    }
    const team = (await this.choosableTeams(user, app)).find((t) => t.id === query.teamId);
    if (!team) throw ZelyqError.notFound("Team", query.teamId);
    if (
      !roleAtLeast(team.role, "editor") &&
      scopes.some((s) => OAUTH_APP_WRITE_SCOPES.includes(s))
    ) {
      throw new ZelyqError(
        "forbidden",
        "This app asks to change things, and your role in this team only lets you look. Choose another team, or ask an admin for the editor role.",
        { reason: "role_too_low" },
      );
    }
    const at = this.iso();
    let authorization = await this.store.oauthApps.authorizations.find(app.id, user.id, team.id);
    if (authorization) {
      // A later yes adds to the earlier one.
      const merged = [...new Set([...parse<string[]>(authorization.scopes, []), ...scopes])];
      await this.store.oauthApps.authorizations.setScopes(authorization.id, JSON.stringify(merged));
    } else {
      authorization = await this.store.oauthApps.authorizations.create({
        id: newId("oauthAppAuthorization"),
        appId: app.id,
        userId: user.id,
        teamId: team.id,
        scopes: JSON.stringify(scopes),
        createdAt: at,
        lastUsedAt: null,
      });
    }
    const code = token(APP_CODE_PREFIX);
    await this.store.oauthApps.tokens.create({
      id: newId("oauthAppToken"),
      authorizationId: authorization.id,
      kind: "code",
      tokenHash: hash(code),
      familyId: newId("oauthAppToken"),
      scopes: JSON.stringify(scopes),
      redirectUri: query.redirect_uri,
      codeChallenge: query.code_challenge ?? null,
      expiresAt: this.iso(CODE_MINUTES * 60_000),
      usedAt: null,
      createdAt: at,
    });
    await this.access.recordChange(user, {
      teamId: team.id,
      action: "oauth_app.authorized",
      detail: { app: app.name, appId: app.id, scopes },
    });
    const url = new URL(query.redirect_uri);
    url.searchParams.set("code", code);
    if (query.state) url.searchParams.set("state", query.state);
    return { redirect: url.href };
  }

  // ------------------------------------------------------------------ tokens

  /** The app making a token or revoke request: its secret checked, or PKCE to come. */
  private async client(
    body: Record<string, string>,
    authorization: string | undefined,
  ): Promise<OauthAppRow> {
    let clientId = body.client_id ?? "";
    let secret = body.client_secret ?? "";
    if (authorization?.toLowerCase().startsWith("basic ")) {
      const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString("utf8");
      const at = decoded.indexOf(":");
      if (at > 0) {
        try {
          clientId = decodeURIComponent(decoded.slice(0, at));
          secret = decodeURIComponent(decoded.slice(at + 1));
        } catch {
          throw new AppOAuthError("invalid_client", "The Authorization header is malformed.", 401);
        }
      }
    }
    const app = clientId ? await this.store.oauthApps.findByClientId(clientId) : null;
    if (!app) throw new AppOAuthError("invalid_client", "Unknown client_id.", 401);
    if (app.secretHash) {
      if (!secret || !sameHash(hash(secret), app.secretHash)) {
        throw new AppOAuthError("invalid_client", "The client secret is wrong.", 401);
      }
    }
    return app;
  }

  async token(
    body: Record<string, string>,
    authorization?: string,
  ): Promise<Record<string, unknown>> {
    const app = await this.client(body, authorization);
    const now = this.iso();
    if (body.grant_type === "authorization_code") {
      const code = await this.store.oauthApps.tokens.find(hash(body.code ?? ""), "code");
      const owner = code
        ? await this.store.oauthApps.authorizations.findById(code.authorizationId)
        : null;
      if (!code || !owner || owner.appId !== app.id || code.expiresAt < now) {
        throw new AppOAuthError(
          "invalid_grant",
          "The code is unknown, expired or for another app.",
        );
      }
      await this.requireStillAllowed(app, owner);
      if (code.redirectUri !== body.redirect_uri) {
        throw new AppOAuthError("invalid_grant", "redirect_uri does not match the sign-in.");
      }
      if (code.codeChallenge) {
        const verifier = body.code_verifier ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || challenge !== code.codeChallenge) {
          throw new AppOAuthError("invalid_grant", "The code_verifier does not match.");
        }
      } else if (!app.secretHash) {
        throw new AppOAuthError("invalid_grant", "PKCE is required for this app.");
      }
      if (!(await this.store.oauthApps.tokens.use(code.id, now))) {
        // A code used twice: whatever was made with it the first time ends too.
        await this.store.oauthApps.tokens.removeFamily(code.familyId);
        throw new AppOAuthError("invalid_grant", "The code was already used.");
      }
      return await this.issue(app, owner, parse<OAuthAppScope[]>(code.scopes, []), code.familyId);
    }
    if (body.grant_type === "refresh_token") {
      const refresh = await this.store.oauthApps.tokens.find(
        hash(body.refresh_token ?? ""),
        "refresh",
      );
      const owner = refresh
        ? await this.store.oauthApps.authorizations.findById(refresh.authorizationId)
        : null;
      if (!refresh || !owner || owner.appId !== app.id || refresh.expiresAt < now) {
        throw new AppOAuthError("invalid_grant", "The refresh token is unknown or expired.");
      }
      await this.requireStillAllowed(app, owner);
      if (!(await this.store.oauthApps.tokens.use(refresh.id, now))) {
        await this.store.oauthApps.tokens.removeFamily(refresh.familyId);
        throw new AppOAuthError(
          "invalid_grant",
          "The refresh token was already used: every token from this sign-in has ended. Sign in again.",
        );
      }
      let scopes = parse<OAuthAppScope[]>(refresh.scopes, []);
      if (body.scope) {
        const narrower = body.scope.split(/[\s+]+/).filter(Boolean) as OAuthAppScope[];
        if (narrower.some((scope) => !scopes.includes(scope))) {
          throw new AppOAuthError("invalid_scope", "A refresh can only keep or narrow the scopes.");
        }
        scopes = [...new Set<OAuthAppScope>(["profile", ...narrower])];
      }
      return await this.issue(app, owner, scopes, refresh.familyId);
    }
    throw new AppOAuthError(
      "unsupported_grant_type",
      "grant_type must be authorization_code or refresh_token.",
    );
  }

  private async issue(
    app: OauthAppRow,
    owner: OauthAppAuthorizationRow,
    scopes: OAuthAppScope[],
    familyId: string,
  ): Promise<Record<string, unknown>> {
    const access = token(APP_ACCESS_PREFIX);
    const refresh = token(APP_REFRESH_PREFIX);
    const at = this.iso();
    for (const [kind, value, ms] of [
      ["access", access, ACCESS_MINUTES * 60_000],
      ["refresh", refresh, REFRESH_DAYS * 24 * 60 * 60_000],
    ] as const) {
      await this.store.oauthApps.tokens.create({
        id: newId("oauthAppToken"),
        authorizationId: owner.id,
        kind,
        tokenHash: hash(value),
        familyId,
        scopes: JSON.stringify(scopes),
        redirectUri: null,
        codeChallenge: null,
        expiresAt: this.iso(ms),
        usedAt: null,
        createdAt: at,
      });
    }
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_MINUTES * 60,
      refresh_token: refresh,
      scope: this.effective(app, owner, scopes).join(" "),
      team_id: owner.teamId,
    };
  }

  /**
   * Whether a yes still counts: the person is still in the team and not
   * suspended, the team is not suspended, the feature is on for them, and a
   * private app is on its own team. Leaving the team ends the app's reach,
   * for its tokens and its events alike.
   */
  private async stillAllowed(app: OauthAppRow, owner: OauthAppAuthorizationRow): Promise<boolean> {
    if (app.visibility !== "public" && owner.teamId !== app.teamId) return false;
    if (!(await this.store.teams.roleOf(owner.teamId, owner.userId))) return false;
    if ((await this.store.users.statusOf(owner.userId))?.status === "suspended") return false;
    if ((await this.store.teams.findById(owner.teamId))?.status === "suspended") return false;
    if (this.options.featureOn && !(await this.options.featureOn(owner.userId, owner.teamId))) {
      return false;
    }
    return true;
  }

  private async requireStillAllowed(app: OauthAppRow, owner: OauthAppAuthorizationRow) {
    if (!(await this.stillAllowed(app, owner))) {
      throw new AppOAuthError(
        "invalid_grant",
        "The person who allowed this app can no longer use it on this team. Ask them to connect it again.",
      );
    }
  }

  /** RFC 7009: always "done", whether or not the token was known. */
  async revoke(body: Record<string, string>, authorization?: string): Promise<void> {
    const app = await this.client(body, authorization);
    const found = await this.store.oauthApps.tokens.findAny(hash(body.token ?? ""));
    if (!found) return;
    const owner = await this.store.oauthApps.authorizations.findById(found.authorizationId);
    if (!owner || owner.appId !== app.id) return;
    await this.store.oauthApps.tokens.removeFamily(found.familyId);
  }

  /** The scopes a token really has: what it was given, still allowed by the person and the app. */
  private effective(
    app: OauthAppRow,
    owner: OauthAppAuthorizationRow,
    scopes: OAuthAppScope[],
  ): OAuthAppScope[] {
    const person = parse<string[]>(owner.scopes, []);
    const registered = parse<string[]>(app.scopes, []);
    return scopes.filter((scope) => person.includes(scope) && registered.includes(scope));
  }

  /** Who an access token acts as, or why it cannot. */
  async caller(accessToken: string): Promise<AppCaller> {
    const expired = () =>
      new ZelyqError(
        "unauthorized",
        "The access token is not valid or has expired. Refresh it, or sign in again.",
        { reason: "invalid_token" },
      );
    if (!accessToken.startsWith(APP_ACCESS_PREFIX)) throw expired();
    const found = await this.store.oauthApps.tokens.find(hash(accessToken), "access");
    if (!found || found.expiresAt < this.iso()) throw expired();
    const owner = await this.store.oauthApps.authorizations.findById(found.authorizationId);
    const app = owner ? await this.store.oauthApps.findById(owner.appId) : null;
    if (!owner || !app) throw expired();
    if (app.visibility !== "public" && owner.teamId !== app.teamId) throw expired();
    const user = await this.store.users.findById(owner.userId);
    const status = user ? await this.store.users.statusOf(user.id) : null;
    if (!user || status?.status === "suspended") throw expired();
    if (this.touched.size > 10_000) this.touched.clear();
    const last = this.touched.get(owner.id) ?? 0;
    if (this.now() - last > TOUCH_EVERY_MS) {
      this.touched.set(owner.id, this.now());
      void this.store.oauthApps.authorizations.touch(owner.id, this.iso()).catch(() => undefined);
    }
    return {
      user,
      teamId: owner.teamId,
      appId: app.id,
      appName: app.name,
      authorizationId: owner.id,
      scopes: new Set(this.effective(app, owner, parse<OAuthAppScope[]>(found.scopes, []))),
    };
  }

  // --------------------------------------------------------- connected apps

  private async present(rows: OauthAppAuthorizationRow[]): Promise<ConnectedApp[]> {
    const apps = new Map(
      (await this.store.oauthApps.findMany([...new Set(rows.map((row) => row.appId))])).map(
        (app) => [app.id, app],
      ),
    );
    const out: ConnectedApp[] = [];
    for (const row of rows) {
      const app = apps.get(row.appId);
      if (!app) continue;
      const [team, person] = await Promise.all([
        this.store.teams.findById(row.teamId),
        this.store.users.findById(row.userId),
      ]);
      out.push({
        id: row.id,
        app: {
          id: app.id,
          name: app.name,
          website: app.website,
          logoUrl: app.logoUrl,
          verified: Boolean(app.verifiedHost),
        },
        teamId: row.teamId,
        teamName: team?.name ?? "",
        user: { id: row.userId, name: person?.name ?? "", email: person?.email ?? "" },
        scopes: this.effective(app, row, parse<OAuthAppScope[]>(row.scopes, [])),
        createdAt: row.createdAt,
        lastUsedAt: row.lastUsedAt,
      });
    }
    return out;
  }

  async connectedForUser(user: User): Promise<ConnectedApp[]> {
    return await this.present(await this.store.oauthApps.authorizations.listForUser(user.id));
  }

  /** A team's admins see everyone's; anyone else, their own. */
  async connectedForTeam(user: User, teamId: string): Promise<ConnectedApp[]> {
    const role = await this.access.requireTeamRole(user, teamId, "viewer");
    const rows = await this.store.oauthApps.authorizations.listForTeam(teamId);
    return await this.present(
      roleAtLeast(role, "admin") ? rows : rows.filter((row) => row.userId === user.id),
    );
  }

  /** Takes a yes back: the app's tokens stop working at once. */
  async disconnect(user: User, authorizationId: string, teamId?: string): Promise<void> {
    const row = await this.store.oauthApps.authorizations.findById(authorizationId);
    if (!row || (teamId && row.teamId !== teamId)) {
      throw ZelyqError.notFound("Connection", authorizationId);
    }
    if (row.userId !== user.id) {
      // Someone else's: only the team's admins.
      if (!teamId) throw ZelyqError.notFound("Connection", authorizationId);
      await this.access.requireTeamRole(user, row.teamId, "admin");
    }
    const app = await this.store.oauthApps.findById(row.appId);
    await this.store.oauthApps.authorizations.remove(row.id);
    await this.access.recordChange(user, {
      teamId: row.teamId,
      action: "oauth_app.revoked",
      detail: { app: app?.name ?? "", appId: row.appId, of: row.userId },
    });
  }

  // ------------------------------------------------------------------ events

  /**
   * Something happened in a team: every app a team member let see that kind
   * of thing, and that asked for this event, is sent it. Never throws, never
   * waits the caller.
   */
  emit(teamId: string, type: OAuthAppEvent, data: Record<string, unknown>): void {
    const work = (async () => {
      const scope = OAUTH_APP_EVENTS[type];
      const rows = (await this.store.oauthApps.authorizations.listForTeam(teamId)).filter((row) =>
        parse<string[]>(row.scopes, []).includes(scope),
      );
      if (rows.length === 0) return;
      const apps = await this.store.oauthApps.findMany([...new Set(rows.map((row) => row.appId))]);
      let queued = false;
      for (const app of apps) {
        // Someone on the team who allowed it must still be able to.
        let entitled = false;
        for (const row of rows.filter((one) => one.appId === app.id)) {
          if (await this.stillAllowed(app, row)) {
            entitled = true;
            break;
          }
        }
        if (!entitled) continue;
        if (!app.eventsUrl || !app.eventsSecret) continue;
        if (!parse<string[]>(app.events, []).includes(type)) continue;
        if (!parse<string[]>(app.scopes, []).includes(scope)) continue;
        if (app.visibility !== "public" && app.teamId !== teamId) continue;
        await this.queue(app.id, teamId, type, data);
        queued = true;
      }
      if (queued) this.deliverSoon();
    })().catch((error) => this.options.log?.(error, `could not queue app event ${type}`));
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  private async queue(
    appId: string,
    teamId: string,
    type: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const at = this.iso();
    await this.store.oauthApps.deliveries.add({
      id: newId("oauthAppDelivery"),
      appId,
      teamId,
      type,
      data: JSON.stringify(data),
      status: "pending",
      attempts: 0,
      nextAttemptAt: at,
      deliveredAt: null,
      lastError: null,
      createdAt: at,
    });
  }

  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
    await this.running;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.deliverSoon();
      void this.store.oauthApps.deliveries
        .forgetBefore(this.iso(-DELIVERY_KEEP_MS))
        .catch(() => undefined);
      void this.store.oauthApps.tokens.removeExpired(this.iso(-60_000)).catch(() => undefined);
    }, 10_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Sends what is due, without waiting; a failure (the database busy) is logged, never thrown. */
  private deliverSoon(): void {
    void this.deliver().catch((error) => this.options.log?.(error, "could not send app events"));
  }

  /** Sends what is due; one run at a time. */
  deliver(): Promise<void> {
    if (!this.running) {
      this.running = this.deliverDue().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async deliverDue(): Promise<void> {
    for (;;) {
      const due = await this.store.oauthApps.deliveries.due(this.iso(), DELIVERY_BATCH);
      if (due.length === 0) return;
      const apps = new Map(
        (await this.store.oauthApps.findMany([...new Set(due.map((row) => row.appId))])).map(
          (app) => [app.id, app],
        ),
      );
      for (const event of due) {
        const app = apps.get(event.appId);
        const attempts = event.attempts + 1;
        const secret = app?.eventsSecret ? this.secrets.decrypt(app.eventsSecret) : null;
        let error: string | null = null;
        if (!app?.eventsUrl || !secret) {
          error = app?.eventsUrl
            ? "the events secret could not be read (was the server's key changed?)"
            : "the app has no events address any more";
        } else {
          const body = JSON.stringify({
            id: event.id,
            type: event.type,
            created_at: event.createdAt,
            team_id: event.teamId,
            data: parse<Record<string, unknown>>(event.data, {}),
          });
          const timestamp = Math.floor(this.now() / 1000);
          const signature = createHmac("sha256", secret)
            .update(`${timestamp}.${body}`)
            .digest("hex");
          try {
            const answer = await this.send(app.eventsUrl, {
              headers: {
                "content-type": "application/json",
                "user-agent": "Zelyq-App-Events/1",
                "zelyq-event-id": event.id,
                "zelyq-event-type": event.type,
                "zelyq-signature": `t=${timestamp},v1=${signature}`,
              },
              body,
            });
            if (answer.status < 200 || answer.status >= 300) error = `answered ${answer.status}`;
          } catch (caught) {
            error = (caught as Error).message.slice(0, 200);
          }
        }
        if (!error) {
          await this.store.oauthApps.deliveries.delivered(event.id, this.iso(), attempts);
          continue;
        }
        // 30 s, 1 min, 2 min … up to an hour apart; given up after a day.
        const wait = Math.min(30_000 * 2 ** (attempts - 1), 60 * 60_000);
        const failed =
          !app?.eventsUrl || this.now() - Date.parse(event.createdAt) > DELIVERY_GIVE_UP_MS;
        await this.store.oauthApps.deliveries.retryLater(event.id, {
          attempts,
          nextAttemptAt: this.iso(wait),
          lastError: error,
          failed,
        });
      }
      if (due.length < DELIVERY_BATCH) return;
    }
  }

  private async send(
    url: string,
    init: { headers: Record<string, string>; body: string },
  ): Promise<{ status: number }> {
    if (this.options.send) return await this.options.send(url, init);
    const answer = await guardedRequest(url, {
      level: "strict",
      method: "POST",
      headers: init.headers,
      body: init.body,
      timeoutMs: 10_000,
      maxBytes: 10_000,
    });
    return { status: answer.status };
  }
}
