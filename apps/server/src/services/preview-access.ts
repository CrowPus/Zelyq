import { randomBytes, timingSafeEqual } from "node:crypto";
import { type Project, ZelyqError } from "@zelyq/core";
import type { RuntimeDriver } from "@zelyq/runtime";

/**
 * Private previews: only signed-in members of the app's team can open them.
 *
 * A preview lives on its own site (`shop-a1b2c3.previews.example`), where
 * Zelyq's session cookie never goes, so the preview proxy cannot read who is
 * asking. A visitor without a pass is sent to Zelyq, which checks their
 * session and their team, and sends them back with a ticket: signed, for one
 * app, good for a minute and for one use. The proxy trades it for a pass, a
 * cookie on the preview's own name only, and checks that pass (and that its
 * person is still in the team) on every request and every live-reload socket.
 *
 * Tickets and passes are signed with the instance's own key, so they hold
 * across restarts and between servers that share the key.
 */

/** Where the proxy trades a ticket for a pass, on the preview's own address. */
export const PREVIEW_ACCESS_PATH = "/__zelyq/preview-access";
/** The pass, on https: `__Host-` means only this exact name, over https, could have set it. */
const SECURE_COOKIE = "__Host-zelyq_preview";
/** The pass on plain http (a machine of one's own). */
const PLAIN_COOKIE = "zelyq_preview";
const TICKET_MS = 60_000;
const PASS_MS = 12 * 60 * 60_000;
/** Membership is asked again this often, so someone taken out of the team loses access within it. */
const MEMBER_CACHE_MS = 30_000;

type Signer = { sign(purpose: string, data: string): string };
type Sealed = { u: string; p: string; e: number; n?: string };

export class PreviewAccess {
  private readonly used = new Map<string, number>();
  private readonly members = new Map<string, { member: boolean; until: number }>();

  constructor(
    private readonly signer: Signer,
    private readonly deps: {
      /** Whether this person is in this app's team now. */
      isMember(userId: string, projectId: string): Promise<boolean>;
      /** Zelyq's own address, where a visitor signs in; null when it has none. */
      appAddress(): Promise<string | null>;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Where to send a visitor without a pass: Zelyq, which sends them back with a ticket. */
  async signInAddress(projectId: string, path: string): Promise<string | null> {
    const app = await this.deps.appAddress();
    if (!app) return null;
    return `${app}/api/projects/${encodeURIComponent(projectId)}/preview/access?to=${encodeURIComponent(safePath(path))}`;
  }

  /** A ticket for a person Zelyq has checked: one use, one app, one minute. */
  ticket(userId: string, projectId: string): string {
    return this.seal("preview-ticket", {
      u: userId,
      p: projectId,
      e: this.now() + TICKET_MS,
      n: randomBytes(12).toString("base64url"),
    });
  }

  /** The pass for a ticket, once; null for one that is forged, old, used, or for another app. */
  redeem(ticket: string, projectId: string): { cookie: (secure: boolean) => string } | null {
    const sealed = this.open("preview-ticket", ticket);
    if (!sealed || sealed.p !== projectId || !sealed.n) return null;
    for (const [nonce, until] of this.used) if (until < this.now()) this.used.delete(nonce);
    if (this.used.has(sealed.n)) return null;
    this.used.set(sealed.n, sealed.e);
    const pass = this.seal("preview-pass", { u: sealed.u, p: projectId, e: this.now() + PASS_MS });
    return {
      cookie: (secure) =>
        secure
          ? // Partitioned: the editor shows the preview in a frame on another site, where a
            // browser keeps a cookie only in that frame's own jar.
            `${SECURE_COOKIE}=${pass}; Path=/; Max-Age=${PASS_MS / 1000}; HttpOnly; Secure; SameSite=None; Partitioned`
          : `${PLAIN_COOKIE}=${pass}; Path=/; Max-Age=${PASS_MS / 1000}; HttpOnly; SameSite=Lax`,
    };
  }

  /**
   * Whether a request's cookies carry a pass for this app whose person is
   * still in its team. Every pass is tried: a neighbouring preview may set a
   * cookie of the same plain name for the whole preview domain, and that
   * must not hide a good one.
   */
  async admits(cookieHeader: string | string[] | undefined, projectId: string): Promise<boolean> {
    for (const value of passesIn(cookieHeader)) {
      const sealed = this.open("preview-pass", value);
      if (sealed && sealed.p === projectId && (await this.member(sealed.u, projectId))) {
        return true;
      }
    }
    return false;
  }

  private async member(userId: string, projectId: string): Promise<boolean> {
    const key = `${userId} ${projectId}`;
    const known = this.members.get(key);
    if (known && known.until > this.now()) return known.member;
    const member = await this.deps.isMember(userId, projectId).catch(() => false);
    if (this.members.size > 5_000) this.members.clear();
    this.members.set(key, { member, until: this.now() + MEMBER_CACHE_MS });
    return member;
  }

  private seal(purpose: string, value: Sealed): string {
    const data = Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${data}.${this.signer.sign(purpose, data)}`;
  }

  private open(purpose: string, token: string): Sealed | null {
    const [data, signature, extra] = token.split(".");
    if (!data || !signature || extra !== undefined) return null;
    const expected = Buffer.from(this.signer.sign(purpose, data));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const value = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as Sealed;
      if (typeof value.u !== "string" || typeof value.p !== "string") return null;
      if (typeof value.e !== "number" || value.e < this.now()) return null;
      return value;
    } catch {
      return null;
    }
  }
}

/** The pass values in a Cookie header, under either name. */
function passesIn(header: string | string[] | undefined): string[] {
  const lines = Array.isArray(header) ? header : header ? [header] : [];
  const found: string[] = [];
  for (const line of lines) {
    for (const part of line.split(";")) {
      const at = part.indexOf("=");
      if (at === -1) continue;
      const name = part.slice(0, at).trim();
      if (name === SECURE_COOKIE || name === PLAIN_COOKIE) found.push(part.slice(at + 1).trim());
    }
  }
  return found.slice(0, 10);
}

/** A Cookie header without the pass: the app's own code never sees it. */
export function withoutPass(header: string | undefined): string | undefined {
  if (!header) return header;
  const kept = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      const name = part.slice(0, Math.max(0, part.indexOf("="))).trim();
      return part && name !== SECURE_COOKIE && name !== PLAIN_COOKIE;
    });
  return kept.length > 0 ? kept.join("; ") : undefined;
}

/** A path on the preview's own address: never another site (`//evil`, `/\evil`, `https:`). */
export function safePath(value: string | undefined): string {
  if (!value?.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "/";
  return /[\r\n]/.test(value) ? "/" : value;
}

/**
 * Why this server cannot keep a private preview private, or null when it can.
 *
 * The proxy checks every visitor, but a dev server's port must not be
 * reachable around it. It is the one way in only when previews listen on
 * loopback alone and are served by name, through Zelyq (or not served to
 * other machines at all). A `{port}` address is answered by a web server of
 * the machine's own, straight from the port; a remote runtime host serves its
 * previews itself.
 */
export function privatePreviewProblem(
  runtime: { kind: string; previewHost: string },
  /** The preview address template now (the preview domain's, or ZELYQ_PREVIEW_URL_TEMPLATE). */
  template: string | undefined,
  /** Zelyq's own address, where a visitor is sent to sign in; null when it is not set. */
  appAddress: string | null,
): string | null {
  const intro =
    "This app's preview is private (only signed-in members of its team can open it), so it does not start on this server:";
  const meanwhile =
    "Until then, a team admin can make the preview public: the app's page, Preview, Team members only.";
  if (runtime.kind === "remote") {
    return `${intro} previews run on a remote runtime host (ZELYQ_RUNTIME=remote), which cannot check who opens them. To fix it, a server admin runs previews on the Zelyq server itself (ZELYQ_RUNTIME=container) and restarts Zelyq. ${meanwhile}`;
  }
  const host = runtime.previewHost || "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    return `${intro} previews listen on ${host}, so anyone who can reach the machine could open them without signing in. To fix it, a server admin sets Server settings, Preview, Preview host to 127.0.0.1 (ZELYQ_PREVIEW_HOST=127.0.0.1) and restarts Zelyq. ${meanwhile}`;
  }
  // No address for other machines at all: only this machine can open it.
  if (!template) return null;
  if (!template.includes("{name}")) {
    return `${intro} previews are opened by port (${template}), which does not go through Zelyq's sign-in check. To fix it, a server admin sets Server settings, Preview, Preview domain (ZELYQ_PREVIEW_DOMAIN): a domain of its own with a wildcard DNS record and certificate (deploy/enable-named-previews.sh sets up both). ${meanwhile}`;
  }
  if (!appAddress) {
    return `${intro} Zelyq's own web address is not set, so a person who opens the preview cannot be sent to sign in. To fix it, a server admin sets Server settings, Email, Public web address (ZELYQ_PUBLIC_URL). ${meanwhile}`;
  }
  return null;
}

/**
 * The runtime, with one rule added: a private preview does not start where it
 * could be opened around the proxy. Every way a preview starts (the editor,
 * the agent, a visit, a store build) goes through here.
 */
export function guardPrivatePreviews(
  driver: RuntimeDriver,
  rule: {
    project(projectId: string): Promise<Pick<Project, "previewAccess"> | null>;
    /** Asked at each start: the preview domain can change at any time. */
    problem(): Promise<string | null> | string | null;
  },
): RuntimeDriver {
  return new Proxy(driver, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (property !== "startPreview") return value.bind(target);
      return async (projectId: string, ...rest: unknown[]) => {
        const problem = await rule.problem();
        const project = problem ? await rule.project(projectId) : null;
        if (problem && project?.previewAccess === "team") throw ZelyqError.badRequest(problem);
        return await (value as (...a: unknown[]) => Promise<unknown>).call(
          target,
          projectId,
          ...rest,
        );
      };
    },
  });
}
