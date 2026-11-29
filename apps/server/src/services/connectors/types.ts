import type { z } from "zod";

/**
 * One outside service a team connects (Linear, Jira, Sentry, Cloudflare, …),
 * described once. The framework (`service.ts`) does the rest: the Connect
 * button or a pasted key, sealing, refresh, revoking, and running its actions
 * for the build agent and Ops. Adding a service is one more file in
 * `definitions/`.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** What a connection holds, sealed. Never leaves `ConnectorService`. */
export interface ConnectorCredential {
  /** Sent as `Authorization: Bearer …` unless the definition says otherwise. */
  accessToken: string;
  refreshToken?: string | null;
  /** Anything the service needs to be called: Jira's cloud id, a pasted email, a site. */
  extra?: Record<string, string>;
}

export interface OAuthSpec {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  scopeSeparator?: string;
  /**
   * How the client authenticates at the token endpoint. Default "body";
   * "secret-basic": the client secret alone as the Basic username, empty password
   * (Stripe Apps: the developer's secret key).
   */
  clientAuth?: "body" | "basic" | "secret-basic";
  /** How long an access token lasts when the token answer does not say (Stripe: an hour). */
  defaultExpiresInSeconds?: number;
  /** Send the token request as JSON instead of a form. */
  jsonBody?: boolean;
  pkce?: boolean;
  /** Extra query parameters for the authorize URL. */
  authorizeParams?: Record<string, string>;
  /** Where people revoke it, shown on the card. */
  manageUrl?: string;
  /** Revokes the token at the service on disconnect, when it can. */
  revoke?: (
    token: string,
    client: { id: string; secret: string },
    fetch: FetchLike,
  ) => Promise<void>;
  /**
   * Builds the credential from the token answer (some services return more:
   * Sentry an installation, Slack a bot token). Default: access/refresh token.
   */
  fromToken?: (
    answer: Record<string, unknown>,
    query: Record<string, string>,
    fetch: FetchLike,
  ) => Promise<ConnectorCredential>;
  /**
   * The service's install page sends people back without our `state` (Sentry):
   * the pending connect is tied to the person who started it instead, and the
   * Connect button opens `installUrl`.
   */
  stateless?: { installUrl: (client: { id: string }) => string };
  /** A token endpoint other than `tokenUrl` for this connection (Sentry's per installation). */
  tokenUrlFor?: (query: Record<string, string>) => string;
}

export interface KeySpec {
  /** What to paste, in words: "a personal API key (Settings → API)". */
  label: string;
  /** Other fields the key needs (Jira: site and email). */
  fields?: { name: string; label: string; placeholder?: string; optional?: boolean }[];
  /** Turn what was pasted into the credential (and check its shape). */
  toCredential: (key: string, fields: Record<string, string>) => ConnectorCredential;
}

/** How a call is made with a credential; returns parsed JSON or throws `ConnectorCallError`. */
export interface ConnectorApi {
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
  put(path: string, body: unknown): Promise<unknown>;
  patch(path: string, body: unknown): Promise<unknown>;
  delete(path: string): Promise<unknown>;
  /** GraphQL services (Linear). */
  graphql(query: string, variables?: Record<string, unknown>): Promise<unknown>;
  credential: Omit<ConnectorCredential, "accessToken" | "refreshToken">;
}

export class ConnectorCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ConnectorCallError";
  }
}

export interface ConnectorAction<I = Record<string, unknown>> {
  /** Unique within the service: `list_issues`. */
  name: string;
  description: string;
  input: z.ZodType<I>;
  /** "read" looks; "write" changes something at the service. */
  level: "read" | "write";
  /** Ops may use it too (operations work), not only the build agent. */
  ops: boolean;
  /** Plain words for a plan or the activity log. */
  words: (input: I) => string;
  /**
   * The answer. An action that makes a key for the app itself (Resend's
   * sending key, Stripe's webhook secret) puts it under `forApp`: the build
   * agent's door saves each into the app's variables and the agent only hears
   * the names. Such actions are never `ops`.
   */
  run: (api: ConnectorApi, input: I) => Promise<unknown>;
}

/** What `run` may return besides plain data. */
export interface ForApp {
  forApp: Record<string, string>;
}

export interface ConnectorDefinition {
  /** Lowercase id, also the env prefix: `linear` → ZELYQ_LINEAR_CLIENT_ID. */
  id: string;
  name: string;
  /** One line on the card: what the agents do with it. */
  blurb: string;
  /** Where its developer app is registered (for the operator). */
  registerUrl: string;
  oauth?: OAuthSpec;
  key: KeySpec;
  /** The API's base URL; may depend on the credential (Jira's cloud id). */
  apiBase: (credential: ConnectorCredential) => string;
  /** Headers for a call. Default: Bearer token, JSON. */
  headers?: (credential: ConnectorCredential) => Record<string, string>;
  /** How request bodies are sent. Default JSON; Stripe takes forms. */
  bodyEncoding?: "json" | "form";
  /** GraphQL endpoint, relative to apiBase. */
  graphqlPath?: string;
  /** Who it is connected as, for the card ("Acme workspace (sam@acme.com)"). Checks the credential too. */
  identify: (api: ConnectorApi) => Promise<string>;
  actions: ConnectorAction[];
  /**
   * A git host: whether this connection may push to `repo` (its path), checked
   * before its token is handed to git for that repository.
   */
  canPush?: (api: ConnectorApi, repo: string) => Promise<boolean>;
}

/** Writes one action with its input typed from its own schema. */
export function action<I>(definition: ConnectorAction<I>): ConnectorAction {
  return definition as unknown as ConnectorAction;
}
