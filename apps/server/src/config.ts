import path from "node:path";
import type { AccountService } from "@zelyq/core";
import { resolveFromRepoRoot } from "@zelyq/core/node";
import { type RuntimeConfig, type SandboxOptions, sandboxFromEnv } from "@zelyq/runtime";
import type { FastifyServerOptions } from "fastify";

export interface ServerConfig {
  host: string;
  port: number;
  logLevel: string;
  isProduction: boolean;
  /**
   * On SIGTERM (a deploy stopping the server), how long pipeline runs already
   * going get to finish before it stops: nothing new starts meanwhile, and the
   * app keeps answering. 0 (the default): stop at once, as Ctrl+C always does.
   */
  shutdownDrainSeconds: number;
  /**
   * Whether to believe `X-Forwarded-*` — off unless `ZELYQ_TRUST_PROXY` says
   * otherwise. It decides two things that are wrong in opposite directions
   * depending on the deployment: whether `request.protocol` reports the
   * scheme the *browser* used (so the session cookie is marked `Secure`
   * behind a TLS-terminating proxy) and whether `request.ip` is the client
   * or the proxy.
   *
   * Off by default because a directly-exposed instance must not let a caller
   * claim any IP or scheme it likes by setting a header. An operator who has
   * a proxy in front turns it on, and can name exactly which hops to believe.
   */
  trustProxy?: FastifyServerOptions["trustProxy"];
  corsOrigin: string[];
  databaseUrl: string;
  agentUrl: string;
  /**
   * URL the agent calls back on for the Supabase bridge
   * (applying migrations through the server). Defaults to loopback on the
   * server's own port; set it when the agent runs on another host.
   */
  serverInternalUrl: string;
  provider: "anthropic" | "google";
  /** After the first account exists, whether strangers may still sign up. */
  allowRegistration: boolean;
  /**
   * Managed mode: whether the server's own administrators may sign in here with a
   * password (`ZELYQ_LOCAL_SIGNIN=on`). Off by default when managed: the server is
   * run from the admin, so there is no password here to guess. Self-hosted: always on.
   */
  localSignIn?: boolean;
  sessionTtlDays: number;
  /**
   * Managed mode: the outside account service that owns sign-up, sign-in,
   * profile and billing (`ZELYQ_ACCOUNTS_URL`). Unset = self-hosted, as always.
   */
  accounts?: AccountService;
  /**
   * Where events are sent (`ZELYQ_EVENTS_URL`) and the secret they are signed
   * with (`ZELYQ_EVENTS_SECRET`). Unset: nothing is sent; a key with the
   * `events` scope can still read them.
   */
  events?: { url: string; secret: string };
  oidc?: {
    issuer: string | undefined;
    clientId: string | undefined;
    clientSecret: string | undefined;
    redirectUri: string | undefined;
  };
  /**
   * An optional Supabase OAuth app registration. When present,
   * the UI offers "Connect with Supabase" (scoped, refreshable tokens);
   * otherwise only the Personal Access Token path is available.
   */
  supabaseOAuth?: {
    clientId: string;
    clientSecret: string;
    redirectUrl: string;
  };
  /**
   * Domain for the throwaway user the backend verification
   * signs up. Supabase's email validator rejects domains with no MX records
   * (`example.com` among them), so set this to one that resolves. Defaults to
   * `example.com` when unset.
   */
  supabaseVerifyEmailDomain?: string;
  /**
   * An optional Figma OAuth app registration (proposal 068). When present and
   * `figmaEnabled`, the composer offers `/figma <link>`. Absent ⇒ the command
   * is hidden and the extraction tool refuses.
   */
  figmaOAuth?: {
    clientId: string;
    clientSecret: string;
    redirectUrl: string;
  };
  /** `ZELYQ_FIGMA_ENABLED` — default true, but inert without `figmaOAuth`. */
  figmaEnabled: boolean;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  templatesDir: string;
  /** 32-byte key for settings encryption; generated beside the data when unset. */
  secretKey: string | undefined;
  secretKeyFile: string;
  /**
   * Where uploaded prompt attachments live — beside the database, never
   * inside a project's own workspace. An uploaded image is conversation
   * data, not project data, and a project's own files are committed to git
   * automatically — an attachment landing in that history by accident is not
   * this feature's call to make.
   */
  attachmentsDir: string;
  imageAssetsDir?: string;
  videoAssetsDir?: string;
  /**
   * Where a skill uploaded through Settings is written. The agent reads this
   * same directory as its own
   * "uploaded" skills source; the default here and the agent's own default
   * are the same relative shape `ZELYQ_WORKSPACE_DIR` already establishes
   * for a directory both processes need to agree on.
   */
  uploadedSkillsDir: string;
  /** Skills each team installed (from GitHub or a folder), one folder per team. The agent is
   * handed the team's folder with every chat, so both processes must share this disk. */
  teamSkillsDir?: string;
  /** Pipeline artifacts, and the folders of runs on the host local runner. */
  pipelinesDir?: string;
  /** The address people open Zelyq at, for links sent outside it. */
  publicUrl?: string;
  /**
   * Push triggers also read their repository every minute, for a server GitHub
   * cannot reach (`ZELYQ_PIPELINE_REPO_CHECK`). On by default; off by default on a
   * managed server, which is public and has many teams: its webhooks arrive.
   */
  pipelineRepoCheck?: boolean;
  /**
   * Where Claude Code's own CLI stores its session. Always the server
   * process's own `$HOME` in a real
   * deployment, which is why nothing here reads an environment variable
   * for it; a test constructs `ServerConfig` directly and points this at a
   * fixture instead.
   */
  claudeCredentialsPath?: string;
  /** Same, for Codex's session. */
  codexCredentialsPath?: string;
  /** Built web assets to serve. Absent in development, where Vite serves them. */
  webDir: string | null;
  runtime: RuntimeConfig;
  /**
   * The strict sandbox for teams' code: always on for a managed server,
   * opt-in for a self-hosted one. Absent (tests): off. See sandbox.ts.
   */
  sandbox?: SandboxOptions;
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (Number.isNaN(value)) throw new Error(`${name} must be a number, got "${raw}"`);
  return value;
}

/**
 * `ZELYQ_TRUST_PROXY` in the three shapes a deployment actually needs:
 * `true` (any proxy — the common single-proxy case), a hop count, or a
 * comma-separated list of proxy addresses/subnets to believe. Anything
 * falsy, including the empty string, means "trust nothing", which is the
 * default.
 *
 * `"1"` is a hop count, not a boolean, and that is Fastify's own meaning
 * for a number. `"true"`/`"false"` are spelled out for the boolean case so
 * the two never blur together.
 */
export function trustProxyFromEnv(
  raw: string | undefined = process.env.ZELYQ_TRUST_PROXY,
): FastifyServerOptions["trustProxy"] {
  const value = raw?.trim();
  if (!value || value === "false") return false;
  if (value === "true") return true;
  if (/^\d+$/.test(value)) {
    const hops = Number.parseInt(value, 10);
    if (hops < 1) {
      throw new Error(`ZELYQ_TRUST_PROXY must be at least 1 when it is a hop count, got "${raw}"`);
    }
    // A hop count as a predicate. Fastify's own types don't accept a bare
    // number even though the underlying address parser does, and `hop < n` is
    // exactly what a number means there: trust the n proxies nearest this
    // server, and nothing beyond them.
    return (_address: string, hop: number) => hop < hops;
  }
  const addresses = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (addresses.length === 0) return false;
  return addresses;
}

/** The directory holding a SQLite database, or ./data for anything else.
 * Repo-root-anchored so it matches where `@zelyq/db` opens the file. */
function dataDirFrom(databaseUrl: string | undefined): string {
  if (databaseUrl?.startsWith("file:")) {
    return path.dirname(resolveFromRepoRoot(databaseUrl.slice(5)));
  }
  return resolveFromRepoRoot("./data");
}

const RUNTIME_KINDS = ["local", "remote", "container"] as const;

function runtimeKindFromEnv(): (typeof RUNTIME_KINDS)[number] {
  const kind = process.env.ZELYQ_RUNTIME ?? "local";
  if (!(RUNTIME_KINDS as readonly string[]).includes(kind)) {
    throw new Error(
      `ZELYQ_RUNTIME must be one of ${RUNTIME_KINDS.map((k) => `"${k}"`).join(", ")}, got "${kind}"`,
    );
  }
  return kind as (typeof RUNTIME_KINDS)[number];
}

/** Image, limits and engine for `ZELYQ_RUNTIME=container`. */
function containerOptionsFromEnv() {
  return {
    ...(process.env.ZELYQ_CONTAINER_IMAGE ? { image: process.env.ZELYQ_CONTAINER_IMAGE } : {}),
    ...(process.env.ZELYQ_CONTAINER_MEMORY ? { memory: process.env.ZELYQ_CONTAINER_MEMORY } : {}),
    ...(process.env.ZELYQ_CONTAINER_CPUS ? { cpus: process.env.ZELYQ_CONTAINER_CPUS } : {}),
    ...(process.env.ZELYQ_PREVIEW_DATABASE_MEMORY
      ? { databaseMemory: process.env.ZELYQ_PREVIEW_DATABASE_MEMORY }
      : {}),
    ...(process.env.ZELYQ_CONTAINER_ENGINE ? { engine: process.env.ZELYQ_CONTAINER_ENGINE } : {}),
    // Off inside the driver, which is right for one person's machine; a server
    // other people use turns it on so a deploy does not take every preview down.
    ...(process.env.ZELYQ_PREVIEWS_SURVIVE_RESTART === "true"
      ? { keepPreviewsOnShutdown: true }
      : {}),
    // Defaults on inside the driver itself; this is only how to turn it off.
    ...(process.env.ZELYQ_CONTAINER_BLOCK_METADATA === "false"
      ? { blockMetadataEndpoint: false }
      : {}),
    // Defaults off inside the driver itself, and stays off unless an operator
    // names hosts here — there is no Zelyq-maintained default list.
    ...(process.env.ZELYQ_CONTAINER_EGRESS_ALLOWLIST
      ? {
          egressAllowlist: process.env.ZELYQ_CONTAINER_EGRESS_ALLOWLIST.split(",")
            .map((hostname) => hostname.trim())
            .filter(Boolean),
        }
      : {}),
  };
}

export function loadServerConfig(): ServerConfig {
  const runtimeKind = runtimeKindFromEnv();
  // Refused here, at start, when teams' code could run outside the sandbox.
  const sandbox = sandboxFromEnv(process.env, runtimeKind);

  if (runtimeKind === "remote" && !process.env.ZELYQ_RUNTIME_URL) {
    throw new Error("ZELYQ_RUNTIME=remote requires ZELYQ_RUNTIME_URL");
  }

  const oidc = {
    issuer: process.env.ZELYQ_OIDC_ISSUER,
    clientId: process.env.ZELYQ_OIDC_CLIENT_ID,
    clientSecret: process.env.ZELYQ_OIDC_CLIENT_SECRET,
    redirectUri: process.env.ZELYQ_OIDC_REDIRECT_URI,
  };

  return {
    accounts: accountServiceFromEnv(process.env, oidc),
    events: eventsFromEnv(process.env),
    host: process.env.ZELYQ_SERVER_HOST ?? "127.0.0.1",
    port: intFromEnv("ZELYQ_SERVER_PORT", 8787),
    logLevel: process.env.LOG_LEVEL ?? "info",
    isProduction: process.env.NODE_ENV === "production",
    shutdownDrainSeconds: Math.max(0, intFromEnv("ZELYQ_SHUTDOWN_DRAIN_SECONDS", 0)),
    trustProxy: trustProxyFromEnv(),
    corsOrigin: (process.env.ZELYQ_CORS_ORIGIN ?? "http://localhost:5173")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    databaseUrl: process.env.DATABASE_URL ?? "file:./data/zelyq.db",
    agentUrl: process.env.ZELYQ_AGENT_URL ?? "http://127.0.0.1:8788",
    serverInternalUrl:
      process.env.ZELYQ_SERVER_INTERNAL_URL ??
      `http://127.0.0.1:${intFromEnv("ZELYQ_SERVER_PORT", 8787)}`,
    // The agent owns provider defaults; the server only records what a session
    // was created with. An empty model means "let the agent decide".
    provider: (process.env.ZELYQ_PROVIDER ?? "anthropic") as ServerConfig["provider"],
    allowRegistration: (process.env.ZELYQ_ALLOW_REGISTRATION ?? "true") !== "false",
    localSignIn: process.env.ZELYQ_LOCAL_SIGNIN === "on",
    sessionTtlDays: intFromEnv("ZELYQ_SESSION_TTL_DAYS", 30),
    oidc,
    supabaseOAuth:
      process.env.ZELYQ_SUPABASE_OAUTH_CLIENT_ID && process.env.ZELYQ_SUPABASE_OAUTH_CLIENT_SECRET
        ? {
            clientId: process.env.ZELYQ_SUPABASE_OAUTH_CLIENT_ID,
            clientSecret: process.env.ZELYQ_SUPABASE_OAUTH_CLIENT_SECRET,
            redirectUrl:
              process.env.ZELYQ_SUPABASE_OAUTH_REDIRECT_URL ??
              `${(process.env.ZELYQ_PUBLIC_URL ?? "http://localhost:5173").replace(/\/$/, "")}/api/integrations/supabase/oauth/callback`,
          }
        : undefined,
    supabaseVerifyEmailDomain:
      process.env.ZELYQ_SUPABASE_VERIFY_EMAIL_DOMAIN?.trim() || "example.com",
    figmaOAuth:
      process.env.ZELYQ_FIGMA_CLIENT_ID && process.env.ZELYQ_FIGMA_CLIENT_SECRET
        ? {
            clientId: process.env.ZELYQ_FIGMA_CLIENT_ID,
            clientSecret: process.env.ZELYQ_FIGMA_CLIENT_SECRET,
            redirectUrl:
              process.env.ZELYQ_FIGMA_REDIRECT_URL ??
              `${(process.env.ZELYQ_PUBLIC_URL ?? "http://localhost:5173").replace(/\/$/, "")}/api/integrations/figma/oauth/callback`,
          }
        : undefined,
    figmaEnabled: process.env.ZELYQ_FIGMA_ENABLED !== "false",
    model: process.env.ZELYQ_MODEL ?? "",
    effort: (process.env.ZELYQ_EFFORT ?? "high") as ServerConfig["effort"],
    templatesDir: resolveFromRepoRoot(process.env.ZELYQ_TEMPLATES_DIR ?? "templates"),
    secretKey: process.env.ZELYQ_SECRET_KEY,
    // Beside the database, so backing up one takes the other.
    secretKeyFile: resolveFromRepoRoot(
      process.env.ZELYQ_SECRET_KEY_FILE ??
        path.join(dataDirFrom(process.env.DATABASE_URL), "secret.key"),
    ),
    videoAssetsDir: resolveFromRepoRoot(
      process.env.ZELYQ_VIDEO_ASSETS_DIR ??
        path.join(dataDirFrom(process.env.DATABASE_URL), "videos"),
    ),
    imageAssetsDir: resolveFromRepoRoot(
      process.env.ZELYQ_IMAGE_ASSETS_DIR ??
        path.join(dataDirFrom(process.env.DATABASE_URL), "images"),
    ),
    attachmentsDir: resolveFromRepoRoot(
      process.env.ZELYQ_ATTACHMENTS_DIR ??
        path.join(dataDirFrom(process.env.DATABASE_URL), "attachments"),
    ),
    uploadedSkillsDir: resolveFromRepoRoot(
      process.env.ZELYQ_SKILLS_UPLOAD_DIR ??
        path.join(dataDirFrom(process.env.DATABASE_URL), "skills"),
    ),
    // The agent must read it too. Beside a file database (data/, or /data in Docker); with
    // Postgres there is no such folder, so beside the workspace both processes share.
    teamSkillsDir: resolveFromRepoRoot(
      process.env.ZELYQ_TEAM_SKILLS_DIR ??
        (process.env.ZELYQ_WORKSPACE_DIR && /^postgres/i.test(process.env.DATABASE_URL ?? "")
          ? path.join(
              path.dirname(resolveFromRepoRoot(process.env.ZELYQ_WORKSPACE_DIR)),
              "team-skills",
            )
          : path.join(dataDirFrom(process.env.DATABASE_URL), "team-skills")),
    ),
    pipelinesDir: resolveFromRepoRoot(
      process.env.ZELYQ_PIPELINES_DIR ??
        path.join(dataDirFrom(process.env.DATABASE_URL), "pipelines"),
    ),
    publicUrl: process.env.ZELYQ_PUBLIC_URL || undefined,
    pipelineRepoCheck: repoCheckFromEnv(
      process.env.ZELYQ_PIPELINE_REPO_CHECK,
      Boolean(process.env.ZELYQ_ACCOUNTS_URL?.trim()),
    ),
    webDir: process.env.ZELYQ_WEB_DIR
      ? resolveFromRepoRoot(process.env.ZELYQ_WEB_DIR)
      : process.env.NODE_ENV === "production"
        ? resolveFromRepoRoot("apps/web/dist")
        : null,
    runtime: {
      kind: runtimeKind,
      workspaceDir: resolveFromRepoRoot(process.env.ZELYQ_WORKSPACE_DIR ?? "workspace"),
      url: process.env.ZELYQ_RUNTIME_URL,
      token: process.env.ZELYQ_RUNTIME_TOKEN,
      execTimeoutMs: intFromEnv("ZELYQ_EXEC_TIMEOUT_MS", 120_000),
      previewPortRange: [
        intFromEnv("ZELYQ_PREVIEW_PORT_MIN", 4300),
        intFromEnv("ZELYQ_PREVIEW_PORT_MAX", 4399),
      ],
      previewHost: process.env.ZELYQ_PREVIEW_HOST ?? "127.0.0.1",
      previewUrlTemplate: process.env.ZELYQ_PREVIEW_URL_TEMPLATE || undefined,
      container: { ...containerOptionsFromEnv(), sandbox },
    },
    sandbox,
  };
}

/**
 * `ZELYQ_ACCOUNTS_URL` (+ `ZELYQ_ACCOUNTS_NAME`) turns managed mode on. People
 * then sign in through the account service, so single sign-on must be set up
 * too: a managed server nobody could sign in to is refused at start, not
 * discovered by its first visitor.
 */
export function accountServiceFromEnv(
  env: NodeJS.ProcessEnv,
  oidc: { issuer?: string; clientId?: string; clientSecret?: string; redirectUri?: string },
): AccountService | undefined {
  const raw = env.ZELYQ_ACCOUNTS_URL?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`ZELYQ_ACCOUNTS_URL is not an address: ${raw}`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("ZELYQ_ACCOUNTS_URL must start with https:// (http:// only for localhost)");
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error("ZELYQ_ACCOUNTS_URL must be a plain address, without ?, # or a user name");
  }
  if (!(oidc.issuer && oidc.clientId && oidc.clientSecret && oidc.redirectUri)) {
    throw new Error(
      "ZELYQ_ACCOUNTS_URL needs single sign-on with the account service: set ZELYQ_OIDC_ISSUER, ZELYQ_OIDC_CLIENT_ID, ZELYQ_OIDC_CLIENT_SECRET and ZELYQ_OIDC_REDIRECT_URI",
    );
  }
  return {
    name: env.ZELYQ_ACCOUNTS_NAME?.trim().slice(0, 60) || url.hostname,
    url: `${url.origin}${url.pathname}`.replace(/\/+$/, ""),
  };
}

/** `ZELYQ_EVENTS_URL` + `ZELYQ_EVENTS_SECRET`: both, or neither. */
export function eventsFromEnv(env: NodeJS.ProcessEnv): { url: string; secret: string } | undefined {
  const raw = env.ZELYQ_EVENTS_URL?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`ZELYQ_EVENTS_URL is not an address: ${raw}`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("ZELYQ_EVENTS_URL must start with https:// (http:// only for localhost)");
  }
  const secret = env.ZELYQ_EVENTS_SECRET?.trim() ?? "";
  if (secret.length < 24) {
    throw new Error(
      "ZELYQ_EVENTS_URL needs ZELYQ_EVENTS_SECRET (at least 24 characters) to sign what it sends",
    );
  }
  return { url: url.toString(), secret };
}

/** on/off, or empty for the default: on, except on a managed server. */
export function repoCheckFromEnv(raw: string | undefined, managed: boolean): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value) return !managed;
  if (["on", "1", "true", "yes"].includes(value)) return true;
  if (["off", "0", "false", "no"].includes(value)) return false;
  throw new Error(`ZELYQ_PIPELINE_REPO_CHECK must be on or off, not ${raw}`);
}
