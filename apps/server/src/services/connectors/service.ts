import { createHash, randomBytes } from "node:crypto";
import { newId, type User, ZelyqError } from "@zelyq/core";
import type { Store } from "@zelyq/db";
import { z } from "zod";
import type { SecretBox } from "../secrets.js";
import {
  type ConnectorApi,
  ConnectorCallError,
  type ConnectorCredential,
  type ConnectorDefinition,
  type FetchLike,
} from "./types.js";

/**
 * The one place a connected service's token is kept, refreshed and used.
 *
 *   - A team admin connects a service once, for the team: with the service's
 *     Connect button when this server has its OAuth app
 *     (`ZELYQ_<SERVICE>_CLIENT_ID` / `_CLIENT_SECRET`), or by pasting a key.
 *   - The token is sealed with the server's key, refreshed here (one refresh
 *     at a time per connection: several services rotate refresh tokens), and
 *     never returned: callers get a card, an account name, or an action's
 *     answer.
 *   - Agents run a service's actions through `run`, which checks the input
 *     against the action's own shape. Who may run what (viewer, editor, Ops's
 *     access and gate) is decided by the caller.
 */

const STATE_TTL_MS = 10 * 60_000;
const REFRESH_SKEW_MS = 90_000;
const ANSWER_LIMIT = 30_000;

interface Sealed {
  credential: ConnectorCredential;
  account: string;
}

export interface ConnectorCard {
  id: string;
  name: string;
  blurb: string;
  /** This server has the service's OAuth app: a Connect button. */
  oauth: boolean;
  key: { label: string; fields: { name: string; label: string; placeholder?: string }[] };
  connection: {
    id: string;
    account: string;
    how: "oauth" | "key";
    status: string;
    createdAt: string;
    lastUsedAt: string | null;
  } | null;
  manageUrl: string | null;
  actions: { name: string; level: "read" | "write"; ops: boolean; description: string }[];
}

export interface ConnectedService {
  id: string;
  name: string;
  account: string;
  actions: {
    name: string;
    level: "read" | "write";
    ops: boolean;
    description: string;
    input: unknown;
  }[];
}

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A short, safe reading of an error answer: the status and a few words, never a body echoing a request. */
function shortError(status: number, body: unknown): string {
  const message =
    body && typeof body === "object"
      ? String(
          (body as Record<string, unknown>).message ??
            (body as Record<string, unknown>).error_description ??
            (body as Record<string, unknown>).error ??
            "",
        )
      : "";
  return `${status}${message ? `: ${message.slice(0, 160)}` : ""}`;
}

export class ConnectorService {
  private readonly fetch: FetchLike;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly publicUrl: string | null;
  private readonly byId: Map<string, ConnectorDefinition>;
  private readonly states = new Map<
    string,
    { userId: string; teamId: string; service: string; verifier: string; at: number }
  >();
  private readonly refreshing = new Map<string, Promise<ConnectorCredential>>();

  constructor(
    private readonly store: Store,
    private readonly secrets: SecretBox,
    definitions: ConnectorDefinition[],
    options: {
      publicUrl?: string | null;
      env?: NodeJS.ProcessEnv;
      fetch?: FetchLike;
      now?: () => number;
    } = {},
  ) {
    this.byId = new Map(definitions.map((d) => [d.id, d]));
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => Date.now());
    this.env = options.env ?? process.env;
    this.publicUrl = options.publicUrl ? options.publicUrl.replace(/\/$/, "") : null;
  }

  definitions(): ConnectorDefinition[] {
    return [...this.byId.values()];
  }

  private definition(id: string): ConnectorDefinition {
    const found = this.byId.get(id);
    if (!found) throw ZelyqError.notFound("Service", id);
    return found;
  }

  /** The service's OAuth app on this server, when it has one. */
  private client(definition: ConnectorDefinition) {
    if (!definition.oauth) return null;
    const prefix = `ZELYQ_${definition.id.toUpperCase()}`;
    const id = this.env[`${prefix}_CLIENT_ID`];
    const secret = this.env[`${prefix}_CLIENT_SECRET`];
    if (!id || !secret) return null;
    const redirect =
      this.env[`${prefix}_REDIRECT_URL`] ??
      (this.publicUrl
        ? `${this.publicUrl}/api/integrations/connectors/${definition.id}/callback`
        : null);
    if (!redirect) return null;
    return { id, secret, redirect };
  }

  // ------------------------------------------------------------------ cards

  async cards(teamId: string): Promise<ConnectorCard[]> {
    const cards: ConnectorCard[] = [];
    for (const definition of this.byId.values()) {
      const row = await this.activeRow(teamId, definition.id);
      const sealed = row ? this.unseal(row.encryptedBlob) : null;
      cards.push({
        id: definition.id,
        name: definition.name,
        blurb: definition.blurb,
        oauth: Boolean(this.client(definition)),
        key: { label: definition.key.label, fields: definition.key.fields ?? [] },
        connection: row
          ? {
              id: row.id,
              account: sealed?.account ?? definition.name,
              how: row.credentialType === "oauth" ? "oauth" : "key",
              status: row.status,
              createdAt: row.createdAt,
              lastUsedAt: row.lastUsedAt,
            }
          : null,
        manageUrl: definition.oauth?.manageUrl ?? null,
        actions: definition.actions.map((a) => ({
          name: a.name,
          level: a.level,
          ops: a.ops,
          description: a.description,
        })),
      });
    }
    return cards;
  }

  /** The team's connected services and what can be done with each, for the agents. */
  async connected(teamId: string): Promise<ConnectedService[]> {
    const out: ConnectedService[] = [];
    for (const definition of this.byId.values()) {
      const row = await this.activeRow(teamId, definition.id);
      if (!row) continue;
      const sealed = this.unseal(row.encryptedBlob);
      if (!sealed) continue;
      out.push({
        id: definition.id,
        name: definition.name,
        account: sealed.account,
        actions: definition.actions.map((a) => ({
          name: a.name,
          level: a.level,
          ops: a.ops,
          description: a.description,
          input: describeShape(a.input),
        })),
      });
    }
    return out;
  }

  // ------------------------------------------------------------------ connecting

  beginOAuth(actor: User, teamId: string, service: string): { url: string } {
    const definition = this.definition(service);
    const client = this.client(definition);
    const oauth = definition.oauth;
    if (!client || !oauth) {
      throw ZelyqError.badRequest(
        `${definition.name} has no Connect button on this server: paste a key instead.`,
      );
    }
    for (const [key, value] of this.states) {
      if (this.now() - value.at > STATE_TTL_MS) this.states.delete(key);
    }
    const state = base64url(randomBytes(24));
    const verifier = base64url(randomBytes(32));
    if (oauth.stateless) {
      // The install page will not send a state back: the connect waits for this person.
      this.states.set(`person:${actor.id}:${service}`, {
        userId: actor.id,
        teamId,
        service,
        verifier,
        at: this.now(),
      });
      return { url: oauth.stateless.installUrl({ id: client.id }) };
    }
    this.states.set(state, { userId: actor.id, teamId, service, verifier, at: this.now() });
    const url = new URL(oauth.authorizeUrl);
    url.searchParams.set("client_id", client.id);
    url.searchParams.set("redirect_uri", client.redirect);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    const scopes =
      this.env[`ZELYQ_${definition.id.toUpperCase()}_SCOPES`]?.split(/[\s,]+/).filter(Boolean) ??
      oauth.scopes;
    if (scopes.length) url.searchParams.set("scope", scopes.join(oauth.scopeSeparator ?? " "));
    if (oauth.pkce) {
      url.searchParams.set(
        "code_challenge",
        base64url(createHash("sha256").update(verifier).digest()),
      );
      url.searchParams.set("code_challenge_method", "S256");
    }
    for (const [key, value] of Object.entries(oauth.authorizeParams ?? {})) {
      url.searchParams.set(key, value);
    }
    return { url: url.toString() };
  }

  /** The team a pending connect started from, for the redirect back. */
  pendingTeam(actor: User, service: string, state: string | undefined): string | null {
    return (
      (state ? this.states.get(state)?.teamId : undefined) ??
      this.states.get(`person:${actor.id}:${service}`)?.teamId ??
      null
    );
  }

  async completeOAuth(
    actor: User,
    service: string,
    query: Record<string, string>,
  ): Promise<{ teamId: string; account: string }> {
    const definition = this.definition(service);
    const client = this.client(definition);
    const oauth = definition.oauth;
    const key = oauth?.stateless ? `person:${actor.id}:${service}` : query.state;
    const pending = key ? this.states.get(key) : undefined;
    // The state must be the one Zelyq made, for this person and this service.
    if (!pending || pending.userId !== actor.id || pending.service !== service) {
      throw ZelyqError.badRequest(
        `This ${definition.name} connection was not started here. Start it again.`,
      );
    }
    this.states.delete(key as string);
    if (this.now() - pending.at > STATE_TTL_MS || !client || !oauth) {
      throw ZelyqError.badRequest(
        `This ${definition.name} connection has expired. Start it again.`,
      );
    }
    if (!query.code) throw ZelyqError.badRequest(`${definition.name} sent no code back.`);
    const answer = await this.tokenRequest(
      oauth.tokenUrlFor ? oauth.tokenUrlFor(query) : oauth.tokenUrl,
      definition,
      client,
      {
        grant_type: "authorization_code",
        code: query.code,
        redirect_uri: client.redirect,
        ...(oauth.pkce ? { code_verifier: pending.verifier } : {}),
      },
    );
    const credential = oauth.fromToken
      ? await oauth.fromToken(answer, query, this.fetch)
      : {
          accessToken: String(answer.access_token ?? answer.token ?? ""),
          refreshToken: typeof answer.refresh_token === "string" ? answer.refresh_token : null,
        };
    if (!credential.accessToken) throw ZelyqError.badRequest(`${definition.name} gave no token.`);
    const expiresAt =
      this.expiry(answer.expires_in) ??
      (typeof answer.expiresAt === "string" ? answer.expiresAt : null);
    const account = await this.save(
      actor,
      pending.teamId,
      definition,
      "oauth",
      credential,
      expiresAt,
    );
    return { teamId: pending.teamId, account };
  }

  async connectKey(
    actor: User,
    teamId: string,
    service: string,
    key: string,
    fields: Record<string, string>,
  ): Promise<{ account: string }> {
    const definition = this.definition(service);
    const trimmed = key.trim();
    if (!trimmed) throw ZelyqError.badRequest("Paste the key.");
    for (const field of definition.key.fields ?? []) {
      if (!fields[field.name]?.trim()) throw ZelyqError.badRequest(`Fill in ${field.label}.`);
    }
    let credential: ConnectorCredential;
    try {
      credential = definition.key.toCredential(trimmed, fields);
    } catch (error) {
      throw ZelyqError.badRequest((error as Error).message);
    }
    return { account: await this.save(actor, teamId, definition, "pat", credential, null) };
  }

  private async save(
    actor: User,
    teamId: string,
    definition: ConnectorDefinition,
    how: "oauth" | "pat",
    credential: ConnectorCredential,
    expiresAt: string | null,
  ): Promise<string> {
    let account: string;
    try {
      account = await definition.identify(this.api(definition, credential));
    } catch (error) {
      throw ZelyqError.badRequest(
        `${definition.name} did not accept it${error instanceof ConnectorCallError ? ` (${error.message})` : ""}. Check the key and its permissions.`,
      );
    }
    // One connection per service per team: the new one replaces the old.
    const previous = await this.activeRow(teamId, definition.id);
    const id = newId("providerConnection");
    await this.store.providerConnections.createConnection({
      id,
      provider: definition.id,
      credentialType: how,
      encryptedBlob: this.seal({ credential, account }),
      grantedScopes: definition.oauth?.scopes.join(" ") ?? "",
      expiresAt,
      createdBy: actor.id,
      teamId,
    });
    if (previous) await this.retire(previous, definition);
    await this.store.providerConnections.recordOperation({
      id: newId("providerOperation"),
      connectionId: id,
      action: "connect",
      outcome: "ok",
      detail: { provider: definition.id, how },
      actorUserId: actor.id,
    });
    return account;
  }

  async disconnect(actor: User, teamId: string, service: string): Promise<void> {
    const definition = this.definition(service);
    const row = await this.activeRow(teamId, service);
    if (!row) return;
    await this.retire(row, definition);
    await this.store.providerConnections.recordOperation({
      id: newId("providerOperation"),
      connectionId: row.id,
      action: "delete",
      outcome: "ok",
      detail: { provider: service },
      actorUserId: actor.id,
    });
  }

  /** Marks it revoked here, and withdraws the token at the service when it can. */
  private async retire(
    row: { id: string; encryptedBlob: string; credentialType: string },
    definition: ConnectorDefinition,
  ) {
    await this.store.providerConnections.setConnectionStatus(row.id, "revoked");
    const client = this.client(definition);
    const sealed = this.unseal(row.encryptedBlob);
    if (row.credentialType === "oauth" && client && sealed && definition.oauth?.revoke) {
      await definition.oauth
        .revoke(sealed.credential.accessToken, { id: client.id, secret: client.secret }, this.fetch)
        .catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ using

  /** Runs one of the service's actions with the team's connection. */
  async run(
    teamId: string,
    service: string,
    actionName: string,
    rawInput: unknown,
    options: { allowWrite: boolean; opsOnly?: boolean },
  ): Promise<{ data: unknown; words: string; level: "read" | "write" }> {
    const definition = this.definition(service);
    const action = definition.actions.find((a) => a.name === actionName);
    if (!action) {
      throw ZelyqError.badRequest(
        `${definition.name} has no action ${actionName}. It has: ${definition.actions.map((a) => a.name).join(", ")}.`,
      );
    }
    if (options.opsOnly && !action.ops) {
      throw ZelyqError.badRequest(`${definition.name} ${actionName} is for building, not for Ops.`);
    }
    if (action.level === "write" && !options.allowWrite) {
      throw new ZelyqError(
        "forbidden",
        `${definition.name} ${actionName} changes something: it needs an editor.`,
      );
    }
    const parsed = action.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw ZelyqError.badRequest(
        `${definition.name} ${actionName}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"} ${i.message}`).join("; ")}`,
      );
    }
    const row = await this.activeRow(teamId, service);
    if (!row) {
      throw ZelyqError.badRequest(
        `${definition.name} is not connected for this team: a team admin connects it in Team settings → Integrations.`,
      );
    }
    const call = async (credential: ConnectorCredential) =>
      action.run(this.api(definition, credential), parsed.data as never);
    let credential = await this.credentialFor(row, definition);
    let data: unknown;
    try {
      data = await call(credential);
    } catch (error) {
      if (!(error instanceof ConnectorCallError) || error.status !== 401)
        throw this.plain(definition, error);
      // A token the service no longer takes: refresh once, then give up plainly.
      credential = await this.refresh(row, definition, true);
      data = await call(credential).catch((again) => {
        throw this.plain(definition, again);
      });
    }
    await this.store.providerConnections.markConnectionUsed(row.id).catch(() => undefined);
    return { data: clip(data), words: action.words(parsed.data as never), level: action.level };
  }

  /** Words for a plan, without running anything. */
  describe(
    service: string,
    actionName: string,
    input: unknown,
  ): { words: string; level: "read" | "write"; ops: boolean } | null {
    const definition = this.byId.get(service);
    const action = definition?.actions.find((a) => a.name === actionName);
    if (!definition || !action) return null;
    const parsed = action.input.safeParse(input ?? {});
    return {
      words: parsed.success
        ? `${definition.name}: ${action.words(parsed.data as never)}`
        : `${definition.name} ${actionName}`,
      level: action.level,
      ops: action.ops,
    };
  }

  private plain(definition: ConnectorDefinition, error: unknown): Error {
    if (error instanceof ZelyqError) return error;
    if (error instanceof ConnectorCallError) {
      if (error.status === 401) {
        return ZelyqError.badRequest(
          `${definition.name} no longer accepts the team's connection: a team admin reconnects it in Team settings → Integrations.`,
        );
      }
      if (error.status === 403) {
        return ZelyqError.badRequest(
          `${definition.name} refused this: the connection is not allowed to (${error.message}).`,
        );
      }
      if (error.status === 404)
        return ZelyqError.badRequest(`${definition.name} found nothing there (${error.message}).`);
      return ZelyqError.badRequest(`${definition.name} answered ${error.message}.`);
    }
    return ZelyqError.badRequest(`${definition.name}: ${(error as Error).message}`);
  }

  private async credentialFor(
    row: { id: string; encryptedBlob: string; expiresAt: string | null; credentialType: string },
    definition: ConnectorDefinition,
  ): Promise<ConnectorCredential> {
    const sealed = this.unseal(row.encryptedBlob);
    if (!sealed) {
      await this.store.providerConnections.setConnectionStatus(row.id, "expired");
      throw ZelyqError.badRequest(
        `${definition.name}'s connection can no longer be read: reconnect it.`,
      );
    }
    const expires = row.expiresAt ? Date.parse(row.expiresAt) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(expires) && this.now() > expires - REFRESH_SKEW_MS) {
      return this.refresh(row, definition, false);
    }
    return sealed.credential;
  }

  /** One refresh at a time per connection: rotating refresh tokens break on a second one. */
  private refresh(
    row: { id: string; encryptedBlob: string },
    definition: ConnectorDefinition,
    forced: boolean,
  ): Promise<ConnectorCredential> {
    const running = this.refreshing.get(row.id);
    if (running) return running;
    const work = (async () => {
      // Re-read: another call may have refreshed it a moment ago.
      const fresh = await this.store.providerConnections.getConnection(row.id);
      const sealed = fresh ? this.unseal(fresh.encryptedBlob) : null;
      if (!fresh || !sealed)
        throw ZelyqError.badRequest(`${definition.name} is not connected any more.`);
      const expires = fresh.expiresAt ? Date.parse(fresh.expiresAt) : Number.POSITIVE_INFINITY;
      if (!forced && Number.isFinite(expires) && this.now() < expires - REFRESH_SKEW_MS) {
        return sealed.credential;
      }
      const client = this.client(definition);
      const oauth = definition.oauth;
      if (!client || !oauth || !sealed.credential.refreshToken) {
        await this.store.providerConnections.setConnectionStatus(row.id, "expired");
        throw ZelyqError.badRequest(
          `${definition.name}'s connection has run out: a team admin reconnects it in Team settings → Integrations.`,
        );
      }
      let answer: Record<string, unknown>;
      try {
        answer = await this.tokenRequest(
          oauth.tokenUrlFor && sealed.credential.extra?.tokenUrl
            ? sealed.credential.extra.tokenUrl
            : oauth.tokenUrl,
          definition,
          client,
          { grant_type: "refresh_token", refresh_token: sealed.credential.refreshToken },
        );
      } catch {
        await this.store.providerConnections.setConnectionStatus(row.id, "expired");
        throw ZelyqError.badRequest(
          `${definition.name}'s connection has run out: a team admin reconnects it in Team settings → Integrations.`,
        );
      }
      const credential: ConnectorCredential = {
        ...sealed.credential,
        accessToken: String(answer.access_token ?? answer.token ?? ""),
        refreshToken:
          typeof answer.refresh_token === "string"
            ? answer.refresh_token
            : ((answer.refreshToken as string) ?? sealed.credential.refreshToken),
      };
      await this.store.providerConnections.updateConnectionCredential(row.id, {
        encryptedBlob: this.seal({ credential, account: sealed.account }),
        expiresAt:
          this.expiry(answer.expires_in) ??
          (typeof answer.expiresAt === "string" ? answer.expiresAt : null),
      });
      return credential;
    })();
    this.refreshing.set(row.id, work);
    return work.finally(() => this.refreshing.delete(row.id));
  }

  private async tokenRequest(
    url: string,
    definition: ConnectorDefinition,
    client: { id: string; secret: string },
    params: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const oauth = definition.oauth;
    const basic = oauth?.clientAuth === "basic";
    const body = basic ? params : { ...params, client_id: client.id, client_secret: client.secret };
    const response = await this.fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": oauth?.jsonBody ? "application/json" : "application/x-www-form-urlencoded",
        ...(basic
          ? {
              authorization: `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString("base64")}`,
            }
          : {}),
      },
      body: oauth?.jsonBody ? JSON.stringify(body) : new URLSearchParams(body).toString(),
    });
    const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || answer.error) {
      throw ZelyqError.badRequest(
        `${definition.name} did not give a token (${shortError(response.status, answer)}).`,
      );
    }
    return answer;
  }

  /** How calls are made with one credential. Never logged, never returned. */
  private api(definition: ConnectorDefinition, credential: ConnectorCredential): ConnectorApi {
    const base = definition.apiBase(credential).replace(/\/$/, "");
    const headers = {
      accept: "application/json",
      "content-type": "application/json",
      ...(definition.headers
        ? definition.headers(credential)
        : { authorization: `Bearer ${credential.accessToken}` }),
    };
    const request = async (method: string, path: string, body?: unknown) => {
      if (!path.startsWith("/") || /\.\.|%2e/i.test(path) || /^\/\//.test(path)) {
        throw new ConnectorCallError("not a path Zelyq calls", 400);
      }
      const response = await this.fetch(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text.slice(0, 2000);
      }
      if (!response.ok)
        throw new ConnectorCallError(shortError(response.status, parsed), response.status);
      return parsed;
    };
    const { accessToken: _a, refreshToken: _r, ...rest } = credential;
    return {
      get: (path) => request("GET", path),
      post: (path, body) => request("POST", path, body),
      put: (path, body) => request("PUT", path, body),
      patch: (path, body) => request("PATCH", path, body),
      delete: (path) => request("DELETE", path),
      graphql: async (query, variables) => {
        const answer = (await request("POST", definition.graphqlPath ?? "/graphql", {
          query,
          variables: variables ?? {},
        })) as { data?: unknown; errors?: { message: string }[] };
        if (answer?.errors?.length) {
          throw new ConnectorCallError(
            answer.errors
              .map((e) => e.message)
              .join("; ")
              .slice(0, 300),
            400,
          );
        }
        return answer?.data;
      },
      credential: rest,
    };
  }

  // ------------------------------------------------------------------ storage

  private async activeRow(teamId: string, service: string) {
    const rows = await this.store.providerConnections.listConnections(service, teamId);
    return (
      rows
        .filter((row) => row.status === "active" && row.teamId === teamId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null
    );
  }

  private expiry(seconds: unknown): string | null {
    const value = typeof seconds === "number" ? seconds : Number(seconds);
    return Number.isFinite(value) && value > 0
      ? new Date(this.now() + value * 1000).toISOString()
      : null;
  }

  private seal(value: Sealed): string {
    return this.secrets.encrypt(JSON.stringify(value));
  }

  private unseal(encrypted: string): Sealed | null {
    const plain = this.secrets.decrypt(encrypted);
    if (!plain) return null;
    try {
      const parsed = JSON.parse(plain) as Sealed;
      return parsed?.credential?.accessToken ? parsed : null;
    } catch {
      return null;
    }
  }
}

/** Long answers are cut, so one call cannot fill the agent's context. */
function clip(data: unknown): unknown {
  const text = JSON.stringify(data ?? null);
  if (text.length <= ANSWER_LIMIT) return data;
  return { note: "The answer was long and was cut.", partial: text.slice(0, ANSWER_LIMIT) };
}

/** An action's input as JSON Schema, for the agent's list of actions. */
function describeShape(schema: unknown): unknown {
  try {
    const json = z.toJSONSchema(schema as z.ZodType, { io: "input" }) as Record<string, unknown>;
    delete json.$schema;
    return json;
  } catch {
    return {};
  }
}
