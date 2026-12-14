import { createHash, createPrivateKey, sign } from "node:crypto";

/**
 * App Store Connect, through Apple's own API with the team's API key
 * (Users and Access → Integrations → App Store Connect API). The key is read
 * from Vault for each piece of work and never leaves this server: every call
 * carries a token signed with it that lasts a few minutes.
 *
 * Only what Ops needs: find the app, its versions and builds, write the
 * listing, upload screenshots, put a build into TestFlight, submit for
 * review, release. What Apple's API cannot do (create the app record, answer
 * App Privacy) is left for a person, and said so.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AppleKey {
  keyId: string;
  issuerId: string;
  /** The .p8 file's text. */
  privateKey: string;
}

const BASE = "https://api.appstoreconnect.apple.com";
const TOKEN_SECONDS = 15 * 60;

export class AppleCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "AppleCallError";
  }
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

/** An App Store Connect token (ES256), as Apple describes it. */
export function appleToken(key: AppleKey, now = Date.now()): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: key.keyId, typ: "JWT" }));
  const iat = Math.floor(now / 1000);
  const payload = base64url(
    JSON.stringify({
      iss: key.issuerId,
      iat,
      exp: iat + TOKEN_SECONDS,
      aud: "appstoreconnect-v1",
    }),
  );
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: createPrivateKey(normalisePem(key.privateKey)),
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${payload}.${base64url(signature)}`;
}

/** A key pasted into Vault without its line breaks still reads. */
export function normalisePem(text: string): string {
  const trimmed = text.trim().replace(/\\n/g, "\n");
  if (trimmed.includes("\n")) return `${trimmed}\n`;
  const match = /^-----BEGIN ([A-Z ]+)-----\s*(.+?)\s*-----END \1-----$/.exec(trimmed);
  if (!match) return trimmed;
  const body =
    (match[2] ?? "")
      .replace(/\s+/g, "")
      .match(/.{1,64}/g)
      ?.join("\n") ?? "";
  return `-----BEGIN ${match[1]}-----\n${body}\n-----END ${match[1]}-----\n`;
}

// biome-ignore lint/suspicious/noExplicitAny: Apple's answers are JSON:API documents
type Json = any;

/**
 * Which App Store Connect language each of the kit's languages goes into. The kit's primary
 * listing goes into the app's own primary language (the one App Store Connect shows first), so
 * an English (U.S.) kit and an English (U.K.) app do not end with the listing hidden under a
 * second language. Another kit language that lands on the same one is skipped.
 */
export function appleLocalesFor(
  kitLocales: string[],
  kitPrimary: string,
  appPrimary: string | null,
): { kit: string; apple: string }[] {
  const plan: { kit: string; apple: string }[] = [];
  const order = [kitPrimary, ...kitLocales.filter((locale) => locale !== kitPrimary)];
  for (const locale of order) {
    const apple = locale === kitPrimary && appPrimary ? appPrimary : locale;
    if (plan.some((one) => one.apple === apple)) continue;
    plan.push({ kit: locale, apple });
  }
  return plan;
}

interface Resource {
  id: string;
  type: string;
  // biome-ignore lint/suspicious/noExplicitAny: per resource type
  attributes: Record<string, any>;
}

/** App Store version states, in words a person reads. */
export const APPLE_STATE_WORDS: Record<string, string> = {
  PREPARE_FOR_SUBMISSION: "Being prepared",
  READY_FOR_REVIEW: "Ready to submit",
  WAITING_FOR_REVIEW: "Waiting for review",
  IN_REVIEW: "In review",
  PENDING_DEVELOPER_RELEASE: "Approved: waiting for you to release",
  PENDING_APPLE_RELEASE: "Approved: Apple is releasing it",
  PROCESSING_FOR_APP_STORE: "Approved: being prepared for sale",
  PROCESSING_FOR_DISTRIBUTION: "Approved: being prepared for sale",
  READY_FOR_SALE: "On the App Store",
  READY_FOR_DISTRIBUTION: "On the App Store",
  ACCEPTED: "Approved",
  REJECTED: "Rejected by App Review",
  METADATA_REJECTED: "Listing rejected by App Review",
  INVALID_BINARY: "The build was refused",
  DEVELOPER_REJECTED: "Taken back from review",
  WAITING_FOR_EXPORT_COMPLIANCE: "Waiting for export compliance",
  REPLACED_WITH_NEW_VERSION: "Replaced by a newer version",
  REMOVED_FROM_SALE: "Removed from sale",
  DEVELOPER_REMOVED_FROM_SALE: "Removed from sale",
};

/** States in which Apple accepts changes to the version's listing. */
const EDITABLE = new Set([
  "PREPARE_FOR_SUBMISSION",
  "READY_FOR_REVIEW",
  "REJECTED",
  "METADATA_REJECTED",
  "DEVELOPER_REJECTED",
  "INVALID_BINARY",
]);

export function versionState(version: Resource | null): string | null {
  if (!version) return null;
  return version.attributes.appVersionState ?? version.attributes.appStoreState ?? null;
}

export class AppStoreConnect {
  private token: { value: string; until: number } | null = null;

  constructor(
    private readonly key: AppleKey,
    private readonly fetch: FetchLike = (url, init) => globalThis.fetch(url, init),
    private readonly now: () => number = () => Date.now(),
  ) {}

  private bearer(): string {
    if (!this.token || this.token.until < this.now() + 60_000) {
      this.token = {
        value: appleToken(this.key, this.now()),
        until: this.now() + TOKEN_SECONDS * 1000,
      };
    }
    return this.token.value;
  }

  async request(method: string, path: string, body?: unknown): Promise<Json> {
    if (!path.startsWith("/v1/") && !path.startsWith("/v2/"))
      throw new Error("Not an App Store Connect path.");
    const response = await this.fetch(`${BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.bearer()}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    let parsed: Json = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const first = parsed?.errors?.[0];
      const words = first
        ? `${first.title ?? first.code ?? ""}${first.detail ? `: ${first.detail}` : ""}`
        : text.slice(0, 200);
      throw new AppleCallError(
        `App Store Connect answered ${response.status}: ${words}`.slice(0, 600),
        response.status,
      );
    }
    return parsed;
  }

  private async list(path: string): Promise<Resource[]> {
    const answer = await this.request("GET", path);
    return (answer?.data ?? []) as Resource[];
  }

  private async one(path: string): Promise<Resource | null> {
    try {
      const answer = await this.request("GET", path);
      return (answer?.data ?? null) as Resource | null;
    } catch (error) {
      if (error instanceof AppleCallError && error.status === 404) return null;
      throw error;
    }
  }

  // -------------------------------------------------------------- the app

  /** The app record, found by its bundle id; null when nobody created it in App Store Connect yet. */
  async findApp(bundleId: string): Promise<Resource | null> {
    const apps = await this.list(
      `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=2`,
    );
    return apps.find((app) => app.attributes.bundleId === bundleId) ?? null;
  }

  /** Every app in the account: its id, name, bundle id and primary language. */
  async listApps(): Promise<
    { id: string; name: string; bundleId: string; primaryLocale: string | null }[]
  > {
    const apps = await this.list("/v1/apps?limit=200&fields[apps]=name,bundleId,primaryLocale");
    return apps.map((app) => ({
      id: app.id,
      name: String(app.attributes.name ?? ""),
      bundleId: String(app.attributes.bundleId ?? ""),
      primaryLocale:
        typeof app.attributes.primaryLocale === "string" ? app.attributes.primaryLocale : null,
    }));
  }

  /** Whether Apple has the bundle id registered (a look only). */
  async hasBundleId(bundleId: string): Promise<boolean> {
    const found = await this.list(
      `/v1/bundleIds?filter[identifier]=${encodeURIComponent(bundleId)}&limit=5`,
    );
    return found.some((row) => row.attributes.identifier === bundleId);
  }

  /** Registers the bundle id with Apple when it is not yet, so a person can pick it when creating the app. */
  async ensureBundleId(bundleId: string, name: string): Promise<{ id: string; created: boolean }> {
    const found = await this.list(
      `/v1/bundleIds?filter[identifier]=${encodeURIComponent(bundleId)}&limit=5`,
    );
    const exact = found.find((row) => row.attributes.identifier === bundleId);
    if (exact) return { id: exact.id, created: false };
    const answer = await this.request("POST", "/v1/bundleIds", {
      data: {
        type: "bundleIds",
        attributes: {
          identifier: bundleId,
          name:
            name
              .replace(/[^A-Za-z0-9 ]/g, " ")
              .trim()
              .slice(0, 60) || "App",
          platform: "IOS",
        },
      },
    });
    return { id: answer.data.id, created: true };
  }

  async versions(appId: string): Promise<Resource[]> {
    return this.list(`/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=10`);
  }

  /** The version being worked on (not yet on sale), else the newest. */
  async currentVersion(appId: string): Promise<{ open: Resource | null; live: Resource | null }> {
    const versions = await this.versions(appId);
    const live =
      versions.find((v) =>
        ["READY_FOR_SALE", "READY_FOR_DISTRIBUTION"].includes(versionState(v) ?? ""),
      ) ?? null;
    const open =
      versions.find(
        (v) =>
          ![
            "READY_FOR_SALE",
            "READY_FOR_DISTRIBUTION",
            "REPLACED_WITH_NEW_VERSION",
            "REMOVED_FROM_SALE",
            "DEVELOPER_REMOVED_FROM_SALE",
          ].includes(versionState(v) ?? ""),
      ) ?? null;
    return { open, live };
  }

  /** The version to prepare: the open one (its number changed when needed), or a new one. */
  async prepareVersion(
    appId: string,
    versionString: string,
    copyright?: string,
  ): Promise<Resource> {
    const { open } = await this.currentVersion(appId);
    if (open) {
      const state = versionState(open) ?? "";
      if (!EDITABLE.has(state)) {
        throw new AppleCallError(
          `Version ${open.attributes.versionString} is ${APPLE_STATE_WORDS[state] ?? state}: it cannot be changed now.`,
          409,
        );
      }
      const attributes: Record<string, unknown> = {};
      if (open.attributes.versionString !== versionString) attributes.versionString = versionString;
      if (copyright && open.attributes.copyright !== copyright) attributes.copyright = copyright;
      if (Object.keys(attributes).length) {
        const answer = await this.request("PATCH", `/v1/appStoreVersions/${open.id}`, {
          data: { type: "appStoreVersions", id: open.id, attributes },
        });
        return answer.data as Resource;
      }
      return open;
    }
    const answer = await this.request("POST", "/v1/appStoreVersions", {
      data: {
        type: "appStoreVersions",
        attributes: {
          platform: "IOS",
          versionString,
          releaseType: "MANUAL",
          ...(copyright ? { copyright } : {}),
        },
        relationships: { app: { data: { type: "apps", id: appId } } },
      },
    });
    return answer.data as Resource;
  }

  // -------------------------------------------------------------- the listing

  /** The app info Apple lets you edit now (name, subtitle, privacy, category, age rating). */
  async editableAppInfo(appId: string): Promise<Resource | null> {
    const infos = await this.list(`/v1/apps/${appId}/appInfos?limit=5`);
    const live = new Set(["READY_FOR_SALE", "READY_FOR_DISTRIBUTION", "REPLACED_WITH_NEW_VERSION"]);
    return (
      infos.find(
        (info) => !live.has(info.attributes.state ?? info.attributes.appStoreState ?? ""),
      ) ??
      infos[0] ??
      null
    );
  }

  /** The app's name in each language, as App Store Connect has it now. */
  async appNames(appInfoId: string): Promise<Record<string, string>> {
    const names: Record<string, string> = {};
    for (const row of await this.list(`/v1/appInfos/${appInfoId}/appInfoLocalizations?limit=50`)) {
      const locale = row.attributes.locale;
      const name = row.attributes.name;
      if (typeof locale === "string" && typeof name === "string" && name) names[locale] = name;
    }
    return names;
  }

  async setAppInfoLocalization(
    appInfoId: string,
    locale: string,
    fields: { name?: string; subtitle?: string; privacyPolicyUrl?: string },
  ): Promise<void> {
    const attributes = Object.fromEntries(Object.entries(fields).filter(([, v]) => v));
    if (!Object.keys(attributes).length) return;
    const existing = (
      await this.list(`/v1/appInfos/${appInfoId}/appInfoLocalizations?limit=50`)
    ).find((row) => row.attributes.locale === locale);
    if (existing) {
      await this.request("PATCH", `/v1/appInfoLocalizations/${existing.id}`, {
        data: { type: "appInfoLocalizations", id: existing.id, attributes },
      });
    } else {
      await this.request("POST", "/v1/appInfoLocalizations", {
        data: {
          type: "appInfoLocalizations",
          attributes: { locale, ...attributes },
          relationships: { appInfo: { data: { type: "appInfos", id: appInfoId } } },
        },
      });
    }
  }

  async setCategories(appInfoId: string, primary: string, secondary?: string): Promise<void> {
    await this.request("PATCH", `/v1/appInfos/${appInfoId}`, {
      data: {
        type: "appInfos",
        id: appInfoId,
        relationships: {
          primaryCategory: { data: { type: "appCategories", id: primary } },
          ...(secondary
            ? { secondaryCategory: { data: { type: "appCategories", id: secondary } } }
            : {}),
        },
      },
    });
  }

  /** Apple's age rating questions: every one not given is answered "none" / "no". */
  async setAgeRating(appInfoId: string, answers: Record<string, string | boolean>): Promise<void> {
    const declaration = await this.one(`/v1/appInfos/${appInfoId}/ageRatingDeclaration`);
    if (!declaration)
      throw new AppleCallError("Apple has no age rating questions for this app yet.", 404);
    const none = "NONE";
    const defaults: Record<string, string | boolean> = {
      alcoholTobaccoOrDrugUseOrReferences: none,
      contests: none,
      gamblingSimulated: none,
      horrorOrFearThemes: none,
      matureOrSuggestiveThemes: none,
      medicalOrTreatmentInformation: none,
      profanityOrCrudeHumor: none,
      sexualContentGraphicAndNudity: none,
      sexualContentOrNudity: none,
      violenceCartoonOrFantasy: none,
      violenceRealistic: none,
      violenceRealisticProlongedGraphicOrSadistic: none,
      gambling: false,
      unrestrictedWebAccess: false,
      // The questions Apple added in 2025: required on every change since.
      advertising: false,
      ageAssurance: false,
      gunsOrOtherWeapons: none,
      healthOrWellnessTopics: false,
      lootBox: false,
      messagingAndChat: false,
      parentalControls: false,
      userGeneratedContent: false,
    };
    const attributes: Record<string, string | boolean> = { ...defaults, ...answers };
    // Apple adds questions now and then and refuses the change until each is answered: an
    // unknown one is answered "no" (or "none"), the same as every question left unset.
    for (let tries = 0; ; tries++) {
      try {
        await this.request("PATCH", `/v1/ageRatingDeclarations/${declaration.id}`, {
          data: { type: "ageRatingDeclarations", id: declaration.id, attributes },
        });
        return;
      } catch (error) {
        const missing =
          error instanceof AppleCallError && error.status === 409
            ? /required attribute[^']*'([A-Za-z]+)'/.exec(error.message)?.[1]
            : undefined;
        if (!missing || tries >= 8) throw error;
        const wrongType = attributes[missing] === false;
        if (missing in attributes && !wrongType) throw error;
        attributes[missing] = wrongType ? none : false;
      }
    }
  }

  async versionLocalizations(versionId: string): Promise<Resource[]> {
    return this.list(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?limit=50`);
  }

  /** The version's text in one locale; made when it does not exist. Returns its id. */
  async setVersionLocalization(
    versionId: string,
    locale: string,
    fields: {
      description?: string;
      keywords?: string;
      promotionalText?: string;
      whatsNew?: string;
      supportUrl?: string;
      marketingUrl?: string;
    },
  ): Promise<string> {
    const attributes = Object.fromEntries(Object.entries(fields).filter(([, v]) => v));
    const existing = (await this.versionLocalizations(versionId)).find(
      (row) => row.attributes.locale === locale,
    );
    if (existing) {
      if (Object.keys(attributes).length) {
        await this.request("PATCH", `/v1/appStoreVersionLocalizations/${existing.id}`, {
          data: { type: "appStoreVersionLocalizations", id: existing.id, attributes },
        });
      }
      return existing.id;
    }
    const answer = await this.request("POST", "/v1/appStoreVersionLocalizations", {
      data: {
        type: "appStoreVersionLocalizations",
        attributes: { locale, ...attributes },
        relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: versionId } } },
      },
    });
    return answer.data.id as string;
  }

  async setReviewDetail(
    versionId: string,
    detail: {
      contactFirstName?: string;
      contactLastName?: string;
      contactPhone?: string;
      contactEmail?: string;
      demoAccountName?: string;
      demoAccountPassword?: string;
      demoAccountRequired?: boolean;
      notes?: string;
    },
  ): Promise<void> {
    const attributes = Object.fromEntries(
      Object.entries(detail).filter(([, v]) => v !== undefined && v !== ""),
    );
    const existing = await this.one(`/v1/appStoreVersions/${versionId}/appStoreReviewDetail`);
    if (existing) {
      await this.request("PATCH", `/v1/appStoreReviewDetails/${existing.id}`, {
        data: { type: "appStoreReviewDetails", id: existing.id, attributes },
      });
    } else {
      await this.request("POST", "/v1/appStoreReviewDetails", {
        data: {
          type: "appStoreReviewDetails",
          attributes,
          relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: versionId } } },
        },
      });
    }
  }

  // -------------------------------------------------------------- screenshots

  /**
   * Replaces the screenshots of one display size in one locale with these,
   * in this order. Each file is reserved, sent in the parts Apple asks for,
   * then committed with its checksum, as Apple's upload works.
   */
  async replaceScreenshots(
    localizationId: string,
    displayType: string,
    files: { name: string; bytes: Buffer }[],
  ): Promise<{ id: string; name: string }[]> {
    const sets = await this.list(
      `/v1/appStoreVersionLocalizations/${localizationId}/appScreenshotSets?limit=50`,
    );
    let set = sets.find((row) => row.attributes.screenshotDisplayType === displayType) ?? null;
    if (!set) {
      const answer = await this.request("POST", "/v1/appScreenshotSets", {
        data: {
          type: "appScreenshotSets",
          attributes: { screenshotDisplayType: displayType },
          relationships: {
            appStoreVersionLocalization: {
              data: { type: "appStoreVersionLocalizations", id: localizationId },
            },
          },
        },
      });
      set = answer.data as Resource;
    }
    for (const old of await this.list(`/v1/appScreenshotSets/${set.id}/appScreenshots?limit=50`)) {
      await this.request("DELETE", `/v1/appScreenshots/${old.id}`);
    }
    const ids: string[] = [];
    const sent: { id: string; name: string }[] = [];
    for (const file of files) {
      const reserved = await this.request("POST", "/v1/appScreenshots", {
        data: {
          type: "appScreenshots",
          attributes: { fileName: file.name, fileSize: file.bytes.length },
          relationships: { appScreenshotSet: { data: { type: "appScreenshotSets", id: set.id } } },
        },
      });
      const id = reserved.data.id as string;
      await this.sendParts(reserved.data.attributes.uploadOperations ?? [], file.bytes);
      await this.request("PATCH", `/v1/appScreenshots/${id}`, {
        data: {
          type: "appScreenshots",
          id,
          attributes: {
            uploaded: true,
            sourceFileChecksum: createHash("md5").update(file.bytes).digest("hex"),
          },
        },
      });
      ids.push(id);
      sent.push({ id, name: file.name });
    }
    // In the order given.
    if (ids.length > 1) {
      await this.request("PATCH", `/v1/appScreenshotSets/${set.id}/relationships/appScreenshots`, {
        data: ids.map((id) => ({ type: "appScreenshots", id })),
      });
    }
    return sent;
  }

  /**
   * What Apple made of uploaded screenshots. Apple processes each after it is committed; one it
   * refuses (a wrong size, a file it cannot read) never shows in App Store Connect, though every
   * request was accepted. Waits up to `waitMs` for the ones still processing.
   */
  async screenshotResults(
    shots: { id: string; name: string }[],
    options: { waitMs?: number; pollMs?: number } = {},
  ): Promise<{ done: number; failed: { name: string; reason: string }[]; pending: string[] }> {
    const pollMs = options.pollMs ?? 5_000;
    const deadline = Date.now() + (options.waitMs ?? 120_000);
    const failed: { name: string; reason: string }[] = [];
    let done = 0;
    let left = shots;
    for (;;) {
      const still: typeof shots = [];
      for (const shot of left) {
        const row = await this.one(`/v1/appScreenshots/${shot.id}`);
        const delivery = row?.attributes.assetDeliveryState as
          | { state?: string; errors?: { code?: string; description?: string }[] }
          | undefined;
        const state = delivery?.state ?? "";
        if (state === "COMPLETE") done += 1;
        else if (!row || state === "FAILED") {
          const reason = row
            ? (delivery?.errors ?? [])
                .map((error) => error.description ?? error.code)
                .filter(Boolean)
                .join("; ") || "Apple did not say why"
            : "Apple no longer has it";
          failed.push({ name: shot.name, reason });
        } else still.push(shot);
      }
      left = still;
      if (left.length === 0 || Date.now() + pollMs > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return { done, failed, pending: left.map((shot) => shot.name) };
  }

  /** Apple's upload operations: only ever to Apple's own hosts. */
  private async sendParts(
    operations: {
      method: string;
      url: string;
      length: number;
      offset: number;
      requestHeaders?: { name: string; value: string }[];
    }[],
    bytes: Buffer,
  ): Promise<void> {
    for (const operation of operations) {
      const host = new URL(operation.url).hostname;
      if (
        new URL(operation.url).protocol !== "https:" ||
        !(host === "apple.com" || host.endsWith(".apple.com"))
      ) {
        throw new AppleCallError(
          `Apple asked for an upload to ${host}, which is not Apple's.`,
          400,
        );
      }
      const headers: Record<string, string> = {};
      for (const header of operation.requestHeaders ?? []) headers[header.name] = header.value;
      const part = bytes.subarray(operation.offset, operation.offset + operation.length);
      const response = await this.fetch(operation.url, {
        method: operation.method || "PUT",
        headers,
        body: part,
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok)
        throw new AppleCallError(`Apple's upload answered ${response.status}.`, response.status);
    }
  }

  // -------------------------------------------------------------- builds

  /** Builds of the app, newest first; with a build number, only that one. */
  async builds(
    appId: string,
    options: { version?: string; build?: string } = {},
  ): Promise<Resource[]> {
    const filters = [`filter[app]=${appId}`, "sort=-uploadedDate", "limit=10"];
    if (options.build) filters.push(`filter[version]=${encodeURIComponent(options.build)}`);
    if (options.version)
      filters.push(`filter[preReleaseVersion.version]=${encodeURIComponent(options.version)}`);
    return this.list(`/v1/builds?${filters.join("&")}`);
  }

  /** The highest build number Apple has seen for the app, 0 when none. */
  async highestBuildNumber(appId: string): Promise<number> {
    const builds = await this.list(`/v1/builds?filter[app]=${appId}&sort=-uploadedDate&limit=50`);
    return builds.reduce(
      (max, build) => Math.max(max, Number.parseInt(String(build.attributes.version), 10) || 0),
      0,
    );
  }

  async declareEncryption(buildId: string, usesNonExempt: boolean): Promise<void> {
    await this.request("PATCH", `/v1/builds/${buildId}`, {
      data: { type: "builds", id: buildId, attributes: { usesNonExemptEncryption: usesNonExempt } },
    });
  }

  /** Puts a build in the app's internal TestFlight group (made when there is none). */
  async toInternalTesting(
    appId: string,
    buildId: string,
  ): Promise<{ group: string; made: boolean }> {
    const groups = await this.list(`/v1/betaGroups?filter[app]=${appId}&limit=50`);
    let group = groups.find((row) => row.attributes.isInternalGroup) ?? null;
    let made = false;
    if (!group) {
      const answer = await this.request("POST", "/v1/betaGroups", {
        data: {
          type: "betaGroups",
          attributes: { name: "Team testers", isInternalGroup: true, hasAccessToAllBuilds: true },
          relationships: { app: { data: { type: "apps", id: appId } } },
        },
      });
      group = answer.data as Resource;
      made = true;
    }
    if (!group.attributes.hasAccessToAllBuilds) {
      await this.request("POST", `/v1/betaGroups/${group.id}/relationships/builds`, {
        data: [{ type: "builds", id: buildId }],
      });
    }
    return { group: group.attributes.name ?? "Internal", made };
  }

  async attachBuild(versionId: string, buildId: string): Promise<void> {
    await this.request("PATCH", `/v1/appStoreVersions/${versionId}/relationships/build`, {
      data: { type: "builds", id: buildId },
    });
  }

  async versionBuild(versionId: string): Promise<Resource | null> {
    return this.one(`/v1/appStoreVersions/${versionId}/build`);
  }

  // -------------------------------------------------------------- review and release

  /** Sends the version to App Review: one review submission holding it, then submitted. */
  async submitForReview(appId: string, versionId: string): Promise<string> {
    const open = await this.list(
      `/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES&limit=5`,
    );
    let submission = open[0] ?? null;
    if (!submission) {
      const answer = await this.request("POST", "/v1/reviewSubmissions", {
        data: {
          type: "reviewSubmissions",
          attributes: { platform: "IOS" },
          relationships: { app: { data: { type: "apps", id: appId } } },
        },
      });
      submission = answer.data as Resource;
    }
    const items = await this.list(`/v1/reviewSubmissions/${submission.id}/items?limit=50`).catch(
      () => [],
    );
    if (items.length === 0) {
      await this.request("POST", "/v1/reviewSubmissionItems", {
        data: {
          type: "reviewSubmissionItems",
          relationships: {
            reviewSubmission: { data: { type: "reviewSubmissions", id: submission.id } },
            appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
          },
        },
      });
    }
    await this.request("PATCH", `/v1/reviewSubmissions/${submission.id}`, {
      data: { type: "reviewSubmissions", id: submission.id, attributes: { submitted: true } },
    });
    return submission.id;
  }

  /** Releases a version Apple approved and that waits for the developer. */
  async release(versionId: string): Promise<void> {
    await this.request("POST", "/v1/appStoreVersionReleaseRequests", {
      data: {
        type: "appStoreVersionReleaseRequests",
        relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: versionId } } },
      },
    });
  }

  /** Over seven days, to more people each day, instead of everyone at once. */
  async phasedRelease(versionId: string): Promise<void> {
    const existing = await this.one(
      `/v1/appStoreVersions/${versionId}/appStoreVersionPhasedRelease`,
    );
    if (existing) return;
    await this.request("POST", "/v1/appStoreVersionPhasedReleases", {
      data: {
        type: "appStoreVersionPhasedReleases",
        attributes: { phasedReleaseState: "ACTIVE" },
        relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: versionId } } },
      },
    });
  }

  async version(versionId: string): Promise<Resource | null> {
    return this.one(`/v1/appStoreVersions/${versionId}`);
  }

  /** The newest customer reviews, for a look. */
  async reviews(
    appId: string,
    limit = 10,
  ): Promise<{ rating: number; title: string; body: string; at: string }[]> {
    const rows = await this.list(
      `/v1/apps/${appId}/customerReviews?sort=-createdDate&limit=${limit}`,
    );
    return rows.map((row) => ({
      rating: row.attributes.rating,
      title: row.attributes.title ?? "",
      body: String(row.attributes.body ?? "").slice(0, 500),
      at: row.attributes.createdDate,
    }));
  }
}
