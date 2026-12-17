import { createPrivateKey, sign } from "node:crypto";
import { normalisePem } from "./apple.js";

/**
 * Google Play, through the Android Publisher API with the team's service
 * account (Play Console → Users and permissions, invited with release
 * rights). The account's key is read from Vault for each piece of work and
 * swapped here for a token that lasts an hour; it never leaves this server.
 *
 * Every change to Play is an *edit*: opened, changed, then committed in one
 * go (or thrown away). What the API cannot do (create the app, the Data
 * safety and content rating forms, the very first upload of a new app) is
 * left for a person, and said so.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface PlayServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const UPLOAD = "https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const TOKEN_URI = "https://oauth2.googleapis.com/token";

export const PLAY_TRACKS = ["internal", "alpha", "beta", "production"] as const;
export type PlayTrack = (typeof PLAY_TRACKS)[number];

export const PLAY_TRACK_WORDS: Record<string, string> = {
  internal: "Internal testing",
  alpha: "Closed testing",
  beta: "Open testing",
  production: "Production",
};

export class PlayCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PlayCallError";
  }
}

/** Reads the service account JSON as Vault holds it; a plain error when it is not one. */
export function readServiceAccount(text: string): PlayServiceAccount {
  let parsed: Partial<PlayServiceAccount> & { type?: string };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("GOOGLE_PLAY_SERVICE_ACCOUNT is not the service account's JSON file.");
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error(
      "GOOGLE_PLAY_SERVICE_ACCOUNT has no client_email or private_key: use the service account's JSON key file.",
    );
  }
  return {
    client_email: parsed.client_email,
    private_key: parsed.private_key,
    token_uri: parsed.token_uri ?? TOKEN_URI,
  };
}

/** The signed request for an access token, as Google's service accounts make it (RS256). */
export function serviceAccountAssertion(account: PlayServiceAccount, now = Date.now()): string {
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(now / 1000);
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: account.client_email,
    scope: SCOPE,
    aud: TOKEN_URI,
    iat,
    exp: iat + 3600,
  })}`;
  const signature = sign(
    "sha256",
    Buffer.from(unsigned),
    createPrivateKey(normalisePem(account.private_key)),
  );
  return `${unsigned}.${signature.toString("base64url")}`;
}

// biome-ignore lint/suspicious/noExplicitAny: Google's answers are untyped JSON
type Json = any;

export interface PlayRelease {
  name?: string;
  versionCodes?: string[];
  status: "completed" | "draft" | "inProgress" | "halted";
  userFraction?: number;
  releaseNotes?: { language: string; text: string }[];
}

export class GooglePlay {
  private token: { value: string; until: number } | null = null;

  constructor(
    private readonly account: PlayServiceAccount,
    readonly packageName: string,
    private readonly fetch: FetchLike = (url, init) => globalThis.fetch(url, init),
    private readonly now: () => number = () => Date.now(),
  ) {}

  private async bearer(): Promise<string> {
    if (this.token && this.token.until > this.now() + 60_000) return this.token.value;
    // A person pastes this JSON, so the address in it is never the one called:
    // the signed request only ever goes to Google's own.
    if ((this.account.token_uri ?? TOKEN_URI) !== TOKEN_URI) {
      throw new PlayCallError(
        "The service account names a token address that is not Google's.",
        400,
      );
    }
    const response = await this.fetch(TOKEN_URI, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: serviceAccountAssertion(this.account, this.now()),
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = (await response.json().catch(() => ({}))) as Json;
    if (!response.ok || !answer.access_token) {
      throw new PlayCallError(
        `Google did not accept the service account (${response.status}${answer.error_description ? `: ${answer.error_description}` : ""}).`,
        response.status === 200 ? 401 : response.status,
      );
    }
    this.token = {
      value: answer.access_token,
      until: this.now() + (Number(answer.expires_in) || 3600) * 1000,
    };
    return this.token.value;
  }

  private async call(
    method: string,
    url: string,
    body?: unknown,
    raw?: { bytes: Buffer; type: string },
  ): Promise<Json> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${await this.bearer()}`,
      accept: "application/json",
    };
    let payload: RequestInit["body"];
    if (raw) {
      headers["content-type"] = raw.type;
      payload = raw.bytes as unknown as RequestInit["body"];
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await this.fetch(url, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      signal: AbortSignal.timeout(raw ? 15 * 60_000 : 60_000),
    });
    const text = await response.text();
    let parsed: Json = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const message = parsed?.error?.message ?? text.slice(0, 200);
      throw new PlayCallError(
        `Google Play answered ${response.status}: ${message}`.slice(0, 600),
        response.status,
      );
    }
    return parsed;
  }

  /** Whether Google takes the service account at all (a token is given). */
  async verify(): Promise<void> {
    await this.bearer();
  }

  private app(path = ""): string {
    return `${API}/${encodeURIComponent(this.packageName)}${path}`;
  }

  // -------------------------------------------------------------- edits

  async openEdit(): Promise<string> {
    const answer = await this.call("POST", this.app("/edits"), {});
    return answer.id as string;
  }

  async discardEdit(editId: string): Promise<void> {
    await this.call("DELETE", this.app(`/edits/${editId}`)).catch(() => undefined);
  }

  /** `changesNotSentForReview`: Play keeps the changes without sending them for review. */
  async commitEdit(editId: string, changesNotSentForReview = false): Promise<void> {
    await this.call(
      "POST",
      this.app(
        `/edits/${editId}:commit${changesNotSentForReview ? "?changesNotSentForReview=true" : ""}`,
      ),
    );
  }

  /** Opens an edit, runs `work` in it, commits it; throws it away when anything fails. */
  async inEdit<T>(
    work: (editId: string) => Promise<T>,
    options: { commit?: boolean; changesNotSentForReview?: boolean } = {},
  ): Promise<T> {
    const editId = await this.openEdit();
    try {
      const result = await work(editId);
      if (options.commit === false) await this.discardEdit(editId);
      else await this.commitEdit(editId, options.changesNotSentForReview === true);
      return result;
    } catch (error) {
      await this.discardEdit(editId);
      throw error;
    }
  }

  /** Whether the app exists in Play Console and this account may reach it. */
  async reachable(): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
    try {
      const editId = await this.openEdit();
      await this.discardEdit(editId);
      return { ok: true };
    } catch (error) {
      const status = error instanceof PlayCallError ? error.status : 0;
      return { ok: false, status, message: (error as Error).message };
    }
  }

  // -------------------------------------------------------------- the listing

  async setDetails(
    editId: string,
    details: { contactEmail?: string; contactWebsite?: string; defaultLanguage?: string },
  ) {
    const body = Object.fromEntries(Object.entries(details).filter(([, v]) => v));
    if (Object.keys(body).length)
      await this.call("PATCH", this.app(`/edits/${editId}/details`), body);
  }

  async setListing(
    editId: string,
    language: string,
    listing: { title: string; shortDescription: string; fullDescription: string },
  ): Promise<void> {
    await this.call("PUT", this.app(`/edits/${editId}/listings/${encodeURIComponent(language)}`), {
      language,
      ...listing,
    });
  }

  /** Replaces every image of one kind in one language with these, in order. */
  async replaceImages(
    editId: string,
    language: string,
    imageType: string,
    files: { bytes: Buffer; type: string }[],
  ): Promise<number> {
    const base = `/edits/${editId}/listings/${encodeURIComponent(language)}/${encodeURIComponent(imageType)}`;
    await this.call("DELETE", this.app(base));
    for (const file of files) {
      await this.call(
        "POST",
        `${UPLOAD}/${encodeURIComponent(this.packageName)}${base}?uploadType=media`,
        undefined,
        file,
      );
    }
    return files.length;
  }

  // -------------------------------------------------------------- builds and tracks

  /** Uploads a signed .aab; returns the version code Google read from it. */
  async uploadBundle(editId: string, bytes: Buffer): Promise<number> {
    const answer = await this.call(
      "POST",
      `${UPLOAD}/${encodeURIComponent(this.packageName)}/edits/${editId}/bundles?uploadType=media`,
      undefined,
      { bytes, type: "application/octet-stream" },
    );
    return Number(answer.versionCode);
  }

  async track(editId: string, track: string): Promise<{ track: string; releases: Json[] }> {
    try {
      return await this.call(
        "GET",
        this.app(`/edits/${editId}/tracks/${encodeURIComponent(track)}`),
      );
    } catch (error) {
      if (error instanceof PlayCallError && error.status === 404) return { track, releases: [] };
      throw error;
    }
  }

  async tracks(editId: string): Promise<{ track: string; releases: Json[] }[]> {
    const answer = await this.call("GET", this.app(`/edits/${editId}/tracks`));
    return answer?.tracks ?? [];
  }

  async setTrack(editId: string, track: string, releases: PlayRelease[]): Promise<void> {
    await this.call("PUT", this.app(`/edits/${editId}/tracks/${encodeURIComponent(track)}`), {
      track,
      releases,
    });
  }

  /** The highest version code in any track, 0 when none. */
  async highestVersionCode(): Promise<number> {
    return this.inEdit(
      async (editId) => {
        let max = 0;
        for (const track of await this.tracks(editId)) {
          for (const release of track.releases ?? []) {
            for (const code of release.versionCodes ?? []) max = Math.max(max, Number(code) || 0);
          }
        }
        const bundles = await this.call("GET", this.app(`/edits/${editId}/bundles`)).catch(
          () => null,
        );
        for (const bundle of bundles?.bundles ?? [])
          max = Math.max(max, Number(bundle.versionCode) || 0);
        return max;
      },
      { commit: false },
    );
  }

  /** Newest reviews, for a look. */
  async reviews(limit = 10): Promise<{ rating: number; body: string; at: string }[]> {
    const answer = await this.call("GET", `${this.app("/reviews")}?maxResults=${limit}`).catch(
      () => null,
    );
    return (answer?.reviews ?? []).map((review: Json) => {
      const comment = review.comments?.[0]?.userComment ?? {};
      return {
        rating: comment.starRating ?? 0,
        body: String(comment.text ?? "").slice(0, 500),
        at: comment.lastModified?.seconds
          ? new Date(Number(comment.lastModified.seconds) * 1000).toISOString()
          : "",
      };
    });
  }
}

/** A message from Play that means the app was never published: releases there must be drafts. */
export function isDraftAppRefusal(error: unknown): boolean {
  return /draft app|only releases with status draft/i.test((error as Error)?.message ?? "");
}

export interface BundleSubmission {
  track: string;
  status: PlayRelease["status"];
  /** inProgress and halted: the share of people who get it. */
  userFraction?: number | null;
  /** The release's name, from the version code Google read out of the bundle. */
  name: (versionCode: number) => string;
  releaseNotes?: { language: string; text: string }[];
  changesNotSentForReview?: boolean;
}

export interface BundleSent {
  versionCode: number;
  /** The app was never published, so Play took the release only as a draft. */
  draft: boolean;
}

/**
 * One signed .aab into one track, in one edit: what the Store, a pipeline's
 * expo-build and the run page's Submit all do. A never-published app takes only
 * drafts, so a refused release is sent again as a draft (and said so).
 */
export async function sendBundle(
  play: GooglePlay,
  bytes: Buffer,
  submission: BundleSubmission,
): Promise<BundleSent> {
  const send = (status: PlayRelease["status"]) =>
    play.inEdit(
      async (editId) => {
        const versionCode = await play.uploadBundle(editId, bytes);
        await play.setTrack(editId, submission.track, [
          {
            name: submission.name(versionCode),
            versionCodes: [String(versionCode)],
            status,
            ...(submission.userFraction && (status === "inProgress" || status === "halted")
              ? { userFraction: submission.userFraction }
              : {}),
            ...(submission.releaseNotes?.length ? { releaseNotes: submission.releaseNotes } : {}),
          },
        ]);
        return versionCode;
      },
      { changesNotSentForReview: submission.changesNotSentForReview === true },
    );
  try {
    return { versionCode: await send(submission.status), draft: submission.status === "draft" };
  } catch (error) {
    if (submission.status !== "draft" && isDraftAppRefusal(error)) {
      return { versionCode: await send("draft"), draft: true };
    }
    throw error;
  }
}

/**
 * What a person does about a refusal from Google Play while sending a build, in
 * plain words; null when Google's own message says it best.
 */
export function bundleRefusal(error: unknown, packageName: string): string | null {
  if (!(error instanceof PlayCallError)) return null;
  if (error.status === 404)
    return `Google Play does not have the app ${packageName} yet. Create it in Play Console, and upload this first .aab by hand (Testing → Internal testing → Create release): Google lets no tool make an app's first upload.`;
  if (error.status === 401 || /did not accept the service account/.test(error.message))
    return `Google did not accept the service account: put the account's JSON key, as downloaded from Google Cloud, in Vault. ${error.message}`;
  // Google answers a used version code with 403 too: read the words first.
  if (/already been used/i.test(error.message))
    return `Google Play already has this build number: build again with a higher build-number (or build-number: auto). ${error.message}`;
  if (error.status === 403)
    return `The service account may not release ${packageName}: in Play Console → Users and permissions, invite its email with the release permissions for this app. ${error.message}`;
  return null;
}
