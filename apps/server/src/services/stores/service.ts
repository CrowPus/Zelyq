import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  applyStoreKitPatch,
  checkStoreKit,
  type Preview,
  playLocale,
  STORE_NAMES,
  STORE_SECRETS,
  type StoreId,
  type StoreKit,
  type StoreKitPatch,
  type StoreReadiness,
  type StoreShot,
  type StoreStatusView,
  shotSpec,
  shotSpecsFor,
  storeKitApprovalBasis,
} from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { RuntimeDriver } from "@zelyq/runtime";
import sharp from "sharp";
import { readTarGzStream } from "../tar-reader.js";
import {
  APPLE_STATE_WORDS,
  AppleCallError,
  AppStoreConnect,
  appleLocalesFor,
  type FetchLike,
  versionState,
} from "./apple.js";
import type { StoreKitFiles } from "./kit-files.js";
import { ANDROID_ARTIFACT } from "./pipelines.js";
import {
  GooglePlay,
  isDraftAppRefusal,
  PLAY_TRACK_WORDS,
  PlayCallError,
  readServiceAccount,
} from "./play.js";

/**
 * Everything Zelyq does with the App Store and Google Play for one app, in
 * one place: the store kit, whether the app is ready, where each store has
 * it, the screenshots, and every step from the listing to the release. Ops's
 * store actions call this, behind its gate; the Store page reads it.
 *
 * Store credentials are read from the team's Vault for each piece of work and
 * never returned. Nothing goes to a store that a person has not approved:
 * the listing and screenshots carry the approval of the exact version sent.
 */

export interface StoreProject {
  id: string;
  name: string;
  teamId: string;
  template: string;
}

export interface StoreAgent {
  storeScreen(
    projectId: string,
    input: {
      path: string;
      steps: unknown[];
      device: string;
      viewport: { width: number; height: number; scale: number };
      settleMs?: number;
    },
  ): Promise<{ png: Buffer; topColor: string; topDark: boolean; problems: string[] }>;
  /** Several screens in one browser, signed in once when signIn is given. */
  storeScreens(projectId: string, input: StoreScreensInput): Promise<StoreScreensTaken>;
  storeArt(projectId: string, input: Record<string, unknown>): Promise<Buffer>;
}

export interface StoreScreensInput {
  screens: { path: string; steps: unknown[] }[];
  device: string;
  viewport: { width: number; height: number; scale: number };
  locale?: string;
  signIn?: {
    path: string;
    user: string;
    password: string;
    userField?: string;
    passwordField?: string;
    submit?: string;
    done?: string;
  };
}

export interface StoreScreensTaken {
  /** What went wrong signing in, or null. */
  signIn: string | null;
  screens: { png: Buffer; topColor: string; topDark: boolean; problems: string[]; text: string }[];
}

export interface StoreServiceDeps {
  store: Store;
  files: StoreKitFiles;
  runtime: Pick<RuntimeDriver, "readFile" | "previewStatus" | "listFiles">;
  agent: StoreAgent;
  /** Reads secret values for this server's own use (never returned). */
  resolveSecrets(teamId: string, names: string[]): Promise<Map<string, string>>;
  startPreview(projectId: string): Promise<Preview>;
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class StoreStepError extends Error {}

const PREVIEW_WAIT_MS = 180_000;
/** The most one run of drawing screenshots may take, every store and language together. */
const SHOTS_BUDGET_MS = 30 * 60_000;
const PROCESSING_WAIT_MS = 25 * 60_000;
/** Google Play takes at most 8 MB per image. */
const MAX_IMAGE_BYTES = 7_500_000;

export class StoreService {
  /** How long a push waits for Apple to process its screenshots before saying some still are. */
  appleShotsWaitMs = 120_000;
  private readonly fetch: FetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: StoreServiceDeps) {
    this.fetch = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get files(): StoreKitFiles {
    return this.deps.files;
  }

  /** Whether an app can go to the stores at all: an Expo app. */
  isMobile(project: StoreProject): boolean {
    return project.template === "expo-react-native";
  }

  // -------------------------------------------------------------- the kit

  kit(projectId: string): Promise<StoreKit> {
    return this.deps.files.read(projectId);
  }

  /** Changes the kit; an approval no longer matches what it approved, so it is cleared. */
  async patch(project: StoreProject, patch: StoreKitPatch): Promise<StoreKit> {
    const password = await this.demoPassword(project.teamId);
    if (password && password.length >= 4 && JSON.stringify(patch).includes(password)) {
      throw new StoreStepError(
        "That holds the demo account's password. It is never written into the kit: App Review and the screenshots read it from Vault.",
      );
    }
    return this.deps.files.update(project.id, (kit) => {
      const before = storeKitApprovalBasis(kit);
      const next = applyStoreKitPatch(kit, patch, new Date(this.now()).toISOString());
      if (!next.listings[next.app.primaryLocale] && !kit.listings[next.app.primaryLocale]) {
        next.listings[next.app.primaryLocale] = { name: project.name.slice(0, 30) };
      }
      if (storeKitApprovalBasis(next) !== before) next.approved = null;
      return next;
    });
  }

  /** The demo account's password, from Vault; undefined when it is not there. */
  private async demoPassword(teamId: string): Promise<string | undefined> {
    const value = (
      await this.deps
        .resolveSecrets(teamId, [STORE_SECRETS.reviewDemoPassword])
        .catch(() => new Map<string, string>())
    ).get(STORE_SECRETS.reviewDemoPassword);
    return value?.trim() ? value : undefined;
  }

  /** How the screens sign in, with the password from Vault; undefined when they need not. */
  private async signInFor(
    project: StoreProject,
    kit: StoreKit,
  ): Promise<StoreScreensInput["signIn"]> {
    if (!kit.signIn) return undefined;
    if (!kit.review.demoUser) {
      throw new StoreStepError(
        "The screenshots sign in with the demo account, but it has no email yet (review demoUser).",
      );
    }
    const password = await this.demoPassword(project.teamId);
    if (!password) {
      throw new StoreStepError(
        `The demo account's password is not in Vault (${STORE_SECRETS.reviewDemoPassword}). A person sets it on the Store page, under Demo account; never in a message.`,
      );
    }
    return {
      path: kit.signIn.path,
      user: kit.review.demoUser,
      password,
      ...(kit.signIn.userField ? { userField: kit.signIn.userField } : {}),
      ...(kit.signIn.passwordField ? { passwordField: kit.signIn.passwordField } : {}),
      ...(kit.signIn.submit ? { submit: kit.signIn.submit } : {}),
      ...(kit.signIn.done ? { done: kit.signIn.done } : {}),
    };
  }

  /**
   * What store work depends on beyond its inputs: the kit and the keys a person keeps in Vault.
   * When either changed since a step failed, trying it again is a new attempt.
   */
  async storeState(project: StoreProject): Promise<string> {
    const kit = await this.kit(project.id);
    const secrets = await Promise.all(
      Object.values(STORE_SECRETS).map((name) =>
        this.deps.store.vault.findByName(project.teamId, name).catch(() => null),
      ),
    );
    return [kit.updatedAt, ...secrets.map((row) => row?.updatedAt ?? "-")].join("|");
  }

  /** A person says the kit may go out as it is now. */
  async approve(projectId: string, userId: string, stores: StoreId[]): Promise<StoreKit> {
    return this.deps.files.update(projectId, (kit) => {
      const problems = checkStoreKit(kit, stores);
      if (problems.length) {
        throw new StoreStepError(
          `It is not ready yet: ${problems
            .slice(0, 3)
            .map((p) => `${p.where}: ${p.message}`)
            .join(" ")}`,
        );
      }
      return {
        ...kit,
        approved: { by: userId, at: new Date(this.now()).toISOString(), hash: approvalHash(kit) },
      };
    });
  }

  approvedNow(kit: StoreKit): boolean {
    return kit.approved !== null && kit.approved.hash === approvalHash(kit);
  }

  // -------------------------------------------------------------- credentials

  private async secretNames(teamId: string): Promise<Set<string>> {
    const rows = await this.deps.store.vault.findByNames(teamId, Object.values(STORE_SECRETS));
    return new Set(rows.map((row) => row.name));
  }

  private async apple(teamId: string, kit: StoreKit): Promise<AppStoreConnect> {
    if (!kit.app.appleKeyId || !kit.app.appleIssuerId) {
      throw new StoreStepError(
        "The App Store Connect key's id and issuer id are not set (set_store_details).",
      );
    }
    const key = (await this.deps.resolveSecrets(teamId, [STORE_SECRETS.appstoreKey])).get(
      STORE_SECRETS.appstoreKey,
    );
    if (!key) {
      throw new StoreStepError(
        `${STORE_SECRETS.appstoreKey} is not in the team's Vault: a person adds the App Store Connect API key (.p8) there.`,
      );
    }
    return new AppStoreConnect(
      { keyId: kit.app.appleKeyId, issuerId: kit.app.appleIssuerId, privateKey: key },
      this.fetch,
      this.now,
    );
  }

  private async play(teamId: string, kit: StoreKit): Promise<GooglePlay> {
    if (!kit.app.package)
      throw new StoreStepError("The Android package name is not set (set_store_details).");
    const json = (await this.deps.resolveSecrets(teamId, [STORE_SECRETS.playServiceAccount])).get(
      STORE_SECRETS.playServiceAccount,
    );
    if (!json) {
      throw new StoreStepError(
        `${STORE_SECRETS.playServiceAccount} is not in the team's Vault: a person adds the Google Play service account's JSON key there.`,
      );
    }
    return new GooglePlay(readServiceAccount(json), kit.app.package, this.fetch, this.now);
  }

  // -------------------------------------------------------------- the app's own files

  private async appJson(projectId: string): Promise<Record<string, unknown> | null> {
    try {
      const file = await this.deps.runtime.readFile(projectId, "app.json");
      const text =
        file.encoding === "base64"
          ? Buffer.from(file.content, "base64").toString("utf8")
          : file.content;
      const parsed = JSON.parse(text) as { expo?: Record<string, unknown> };
      return parsed.expo ?? null;
    } catch {
      return null;
    }
  }

  /** The app's icon file (app.json → expo.icon), or null. */
  async appIcon(projectId: string): Promise<{ path: string; bytes: Buffer } | null> {
    const expo = await this.appJson(projectId);
    const icon = typeof expo?.icon === "string" ? expo.icon.replace(/^\.\//, "") : null;
    if (!icon) return null;
    try {
      const file = await this.deps.runtime.readFile(projectId, icon);
      const bytes = Buffer.from(file.content, file.encoding === "base64" ? "base64" : "binary");
      return { path: icon, bytes };
    } catch {
      return null;
    }
  }

  private async hasLockfile(projectId: string): Promise<boolean> {
    return this.deps.runtime
      .readFile(projectId, "package-lock.json")
      .then(() => true)
      .catch(() => false);
  }

  /** The app's own code under app/, src/ and components/, joined, to look for what it does (sign-in, a demo mode). */
  private async appCode(projectId: string): Promise<string> {
    const parts: string[] = [];
    let bytes = 0;
    for (const folder of ["app", "src", "components"]) {
      const entries = await this.deps.runtime
        .listFiles(projectId, { path: folder, depth: 6 })
        .catch(() => []);
      for (const entry of entries) {
        if (entry.type !== "file" || !/\.(tsx?|jsx?)$/.test(entry.path)) continue;
        if (parts.length >= 200 || bytes > 3_000_000) return parts.join("\n");
        const file = await this.deps.runtime.readFile(projectId, entry.path).catch(() => null);
        const text = (file?.content ?? "").slice(0, 300_000);
        bytes += text.length;
        parts.push(text);
      }
    }
    return parts.join("\n");
  }

  lockfile(projectId: string): Promise<boolean> {
    return this.hasLockfile(projectId);
  }

  // -------------------------------------------------------------- readiness

  /** Every check before an app can go to a store, passed or not, and who fixes each. */
  async readiness(
    project: StoreProject,
    stores: StoreId[] = ["appstore", "googleplay"],
  ): Promise<StoreReadiness[]> {
    const kit = await this.kit(project.id);
    const expo = await this.appJson(project.id);
    const icon = await this.appIcon(project.id);
    let iconOk = false;
    let iconWords = "The app has no icon (app.json → expo.icon).";
    if (icon) {
      const meta = await sharp(icon.bytes)
        .metadata()
        .catch(() => null);
      iconOk = meta?.width === 1024 && meta.height === 1024;
      iconWords = iconOk
        ? `Icon ${icon.path} is 1024×1024.`
        : `Icon ${icon.path} is ${meta?.width ?? "?"}×${meta?.height ?? "?"}; the stores need 1024×1024.`;
      if (iconOk && meta?.hasAlpha) {
        const stats = await sharp(icon.bytes)
          .stats()
          .catch(() => null);
        if (stats && !stats.isOpaque) {
          iconOk = false;
          iconWords = `Icon ${icon.path} has see-through parts; Apple refuses icons with transparency.`;
        }
      }
    }
    const secrets = await this.secretNames(project.teamId);
    const code = await this.appCode(project.id);
    const hasSignIn =
      /secureTextEntry|type=["']password["']|autoComplete=["'](current-)?password/.test(code);
    const hasDemo = code.includes("store-demo");
    const pastSignIn = kit.shotsBy === "person" || !hasSignIn || hasDemo || kit.signIn !== null;
    const demoPasswordSet = secrets.has(STORE_SECRETS.reviewDemoPassword);
    const runners = await this.deps.store.pipelines.runners.listForTeam(project.teamId);
    const mac = runners.find((row) => row.os === "macos") ?? null;
    const agentFix =
      'Ask the app\'s agent: "Make this app store-ready" (icon, splash, privacy page, demo mode for screenshots).';
    const out: StoreReadiness[] = [];
    for (const store of stores) {
      const problems = checkStoreKit(kit, [store]);
      const listingProblems = problems.filter(
        (p) =>
          p.where.startsWith("listing") ||
          p.where.startsWith("app") ||
          p.where.startsWith("review"),
      );
      const shotProblems = problems.filter(
        (p) => p.where.startsWith("screens") || p.where.startsWith("screenshots"),
      );
      const checks: StoreReadiness["checks"] = [
        {
          id: "expo",
          ok: expo !== null,
          words: expo
            ? "An Expo app (app.json)."
            : "Not an Expo app: there is no app.json with expo in it.",
          fix: expo ? null : "Only Expo apps can be sent to the stores from Zelyq for now.",
          who: "person",
        },
        { id: "icon", ok: iconOk, words: iconWords, fix: iconOk ? null : agentFix, who: "agent" },
        {
          id: "screens-sign-in",
          ok: pastSignIn,
          words:
            kit.shotsBy === "person"
              ? "The person brings their own screenshots."
              : !hasSignIn
                ? "The app shows its screens without signing in."
                : hasDemo
                  ? "The app has a demo mode for screenshots (?store-demo=1)."
                  : kit.signIn
                    ? "The screenshots sign in with the demo account."
                    : "The app asks to sign in, and the screenshots have no way past it: they would all show the sign-in or splash screen.",
          fix: pastSignIn
            ? null
            : "On the Store page, under Demo account: give the demo account and its password (kept in Vault), and how the sign-in screen looks. Or ask the app's agent for a demo mode.",
          who: "person",
        },
      ];
      if (kit.review.demoUser || kit.signIn) {
        checks.push({
          id: "demo-password",
          ok: demoPasswordSet,
          words: demoPasswordSet
            ? "The demo account's password is in Vault."
            : "The demo account's password is not in Vault.",
          fix: demoPasswordSet
            ? null
            : "Set it on the Store page, under Demo account. Never send a password in a message.",
          who: "person",
        });
      }
      if (store === "appstore") {
        checks.push(
          {
            id: "apple-key",
            ok:
              secrets.has(STORE_SECRETS.appstoreKey) &&
              Boolean(kit.app.appleKeyId && kit.app.appleIssuerId),
            words: secrets.has(STORE_SECRETS.appstoreKey)
              ? "The App Store Connect API key is in Vault."
              : "The App Store Connect API key is not in Vault.",
            fix: "In App Store Connect → Users and Access → Integrations, make a key with the Admin role; add it on the Store page (Key ID, Issuer ID and the .p8 file).",
            who: "person",
          },
          {
            id: "mac",
            ok: mac !== null,
            words: mac
              ? "A Mac is connected to build iOS apps."
              : "No Mac is connected to build iOS apps.",
            fix: mac
              ? null
              : "Connect the team's Mac in Pipelines → Machines (with Xcode, CocoaPods and Node). On a self-hosted Zelyq, the admin team provides it.",
            who: "person",
          },
        );
      } else {
        const keystore = [
          STORE_SECRETS.androidKeystore,
          STORE_SECRETS.androidKeystorePassword,
          STORE_SECRETS.androidKeyPassword,
        ].every((name) => secrets.has(name));
        checks.push(
          {
            id: "play-account",
            ok: secrets.has(STORE_SECRETS.playServiceAccount),
            words: secrets.has(STORE_SECRETS.playServiceAccount)
              ? "The Google Play service account is in Vault."
              : "The Google Play service account is not in Vault.",
            fix: "Make a service account in Google Cloud, invite its email in Play Console → Users and permissions (release rights), and add its JSON key on the Store page.",
            who: "person",
          },
          {
            id: "upload-key",
            ok: keystore,
            words: keystore
              ? "The Android upload key is in Vault."
              : "There is no Android upload key yet.",
            fix: keystore
              ? null
              : 'Press "Make an upload key" on the Store page: Zelyq makes one and keeps it in Vault.',
            who: "person",
          },
        );
      }
      checks.push(
        {
          id: "listing",
          ok: listingProblems.length === 0,
          words: listingProblems.length
            ? `The listing is not complete: ${listingProblems.length} thing${listingProblems.length === 1 ? "" : "s"} to fill in.`
            : "The listing is complete.",
          fix: listingProblems.length
            ? listingProblems.map((p) => `${p.where}: ${p.message}`).join(" ")
            : null,
          who: "ops",
        },
        {
          id: "screenshots",
          ok: shotProblems.length === 0,
          words: shotProblems.length
            ? "The screenshots are not all drawn."
            : "Every screenshot the store needs is drawn.",
          fix: shotProblems.length
            ? shotProblems.map((p) => `${p.where}: ${p.message}`).join(" ")
            : null,
          who: "ops",
        },
        {
          id: "approved",
          ok: this.approvedNow(kit),
          words: this.approvedNow(kit)
            ? "A person approved the listing and screenshots."
            : "A person has not approved the listing and screenshots as they are now.",
          fix: this.approvedNow(kit) ? null : "Look them over on the Store page and press Approve.",
          who: "person",
        },
      );
      out.push({ store, ready: checks.every((check) => check.ok), checks });
    }
    return out;
  }

  // -------------------------------------------------------------- status

  /** Where a store has the app now. Never throws: a store that cannot be asked says why. */
  async status(project: StoreProject, store: StoreId): Promise<StoreStatusView> {
    const kit = await this.kit(project.id);
    const base: StoreStatusView = {
      store,
      connected: false,
      found: false,
      state: "Not connected",
      raw: null,
      version: null,
      build: null,
      testing: null,
      todo: [],
      checkedAt: new Date(this.now()).toISOString(),
      error: null,
    };
    try {
      return store === "appstore"
        ? await this.appleStatus(project, kit, base)
        : await this.playStatus(project, kit, base);
    } catch (error) {
      return { ...base, error: (error as Error).message.slice(0, 400) };
    }
  }

  // -------------------------------------------------------------- the watch

  /** The team's mobile apps a store has had something from: those the watch looks at. */
  async watchedApps(
    teamId: string,
  ): Promise<{ projectId: string; name: string; store: StoreId }[]> {
    const out: { projectId: string; name: string; store: StoreId }[] = [];
    for (const project of await this.deps.store.projects.listForTeams([teamId], 500)) {
      if (!this.isMobile(project) || !(await this.deps.files.exists(project.id))) continue;
      const kit = await this.kit(project.id);
      for (const store of ["appstore", "googleplay"] as const) {
        if (kit.builds[store]) out.push({ projectId: project.id, name: project.name, store });
      }
    }
    return out;
  }

  /**
   * One look for the watch. Failing only for what a person must act on:
   * App Review said no, or a release was halted. Null when the store could not
   * be asked (unknown, never "fine").
   */
  async watchLook(
    projectId: string,
    store: StoreId,
  ): Promise<{ ok: boolean; ms: number; detail: string } | null> {
    const row = await this.deps.store.projects.findById(projectId);
    if (!row) return null;
    const started = this.now();
    const status = await this.status(row, store);
    if (status.error || !status.found) return null;
    const failing = ["REJECTED", "METADATA_REJECTED", "INVALID_BINARY", "halted"].includes(
      status.raw ?? "",
    );
    const detail = `${status.state}${status.version ? ` (version ${status.version})` : ""}${status.todo[0] && failing ? `: ${status.todo[0]}` : ""}`;
    return { ok: !failing, ms: this.now() - started, detail: detail.slice(0, 400) };
  }

  private async appleStatus(
    project: StoreProject,
    kit: StoreKit,
    base: StoreStatusView,
  ): Promise<StoreStatusView> {
    if (!kit.app.bundleId) return { ...base, todo: ["Give the app a bundle id."] };
    const apple = await this.apple(project.teamId, kit);
    const app = await apple.findApp(kit.app.bundleId);
    if (!app) {
      return {
        ...base,
        connected: true,
        state: "Not created in App Store Connect",
        todo: [
          `Create the app in App Store Connect (Apps → + → New App) with bundle id ${kit.app.bundleId}. Apple's API cannot create it; Zelyq registers the bundle id so it can be picked.`,
        ],
      };
    }
    const { open, live } = await apple.currentVersion(app.id);
    const current = open ?? live;
    const raw = versionState(current);
    const builds = await apple.builds(app.id).catch(() => []);
    const newest = builds[0] ?? null;
    const todo: string[] = [];
    if (open && ["PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW"].includes(raw ?? "")) {
      todo.push(
        "Answer App Privacy in App Store Connect (App Privacy → Get Started) if not done: Apple's API cannot. Ops can say what to answer.",
      );
    }
    if (raw === "PENDING_DEVELOPER_RELEASE")
      todo.push(
        "Apple approved it: release it (release_app), or press Release in App Store Connect.",
      );
    if (raw === "REJECTED" || raw === "METADATA_REJECTED")
      todo.push(
        "Read App Review's message in App Store Connect (Resolution Center), then fix and submit again.",
      );
    return {
      ...base,
      connected: true,
      found: true,
      state: raw ? (APPLE_STATE_WORDS[raw] ?? raw) : "No version yet",
      raw,
      version: current?.attributes.versionString ?? null,
      build: null,
      testing: newest
        ? {
            version: null,
            build: String(newest.attributes.version ?? ""),
            state:
              newest.attributes.processingState === "VALID"
                ? "Ready in TestFlight"
                : newest.attributes.processingState === "PROCESSING"
                  ? "Apple is processing it"
                  : `Build ${String(newest.attributes.processingState ?? "").toLowerCase()}`,
          }
        : null,
      todo,
    };
  }

  private async playStatus(
    project: StoreProject,
    kit: StoreKit,
    base: StoreStatusView,
  ): Promise<StoreStatusView> {
    if (!kit.app.package) return { ...base, todo: ["Give the app an Android package name."] };
    const play = await this.play(project.teamId, kit);
    const reach = await play.reachable();
    if (!reach.ok) {
      if (reach.status === 404 || /not found/i.test(reach.message)) {
        return {
          ...base,
          connected: true,
          state: "Not created in Play Console",
          todo: [
            `Create the app in Play Console (Create app) with package ${kit.app.package}, then upload the first .aab by hand (Testing → Internal testing → Create release). Google's API cannot do these two; the .aab is on the Store page once built.`,
          ],
        };
      }
      return {
        ...base,
        connected: reach.status !== 401 && reach.status !== 403,
        error: reach.message,
      };
    }
    const tracks = await play.inEdit((editId) => play.tracks(editId), { commit: false });
    const describe = (name: string) => {
      const track = tracks.find((row) => row.track === name);
      const release = track?.releases?.[0];
      if (!release) return null;
      const status: string = release.status ?? "";
      const words =
        status === "completed"
          ? "Released"
          : status === "inProgress"
            ? `Rolling out to ${Math.round((release.userFraction ?? 0) * 100)}%`
            : status === "draft"
              ? "Draft (finish it in Play Console)"
              : status === "halted"
                ? "Halted"
                : status;
      return {
        version: release.name ?? null,
        build: (release.versionCodes ?? []).join(", ") || null,
        state: words,
        raw: status,
      };
    };
    const production = describe("production");
    const testing = describe("internal") ?? describe("alpha") ?? describe("beta");
    const todo: string[] = [];
    if (!production) {
      todo.push(
        "In Play Console → App content, answer the forms Google's API cannot: Privacy policy, Data safety, Content rating, Target audience, Ads, and App access (the demo login). Ops can say what to answer.",
        "New personal developer accounts must run a closed test with at least 12 testers for 14 days before production.",
      );
    }
    return {
      ...base,
      connected: true,
      found: true,
      state: production
        ? `${PLAY_TRACK_WORDS.production}: ${production.state}`
        : testing
          ? `${PLAY_TRACK_WORDS.internal}: ${testing.state}`
          : "No release yet",
      raw: production?.raw ?? testing?.raw ?? null,
      version: production?.version ?? null,
      build: production?.build ?? null,
      testing: testing
        ? { version: testing.version, build: testing.build, state: testing.state }
        : null,
      todo,
    };
  }

  // -------------------------------------------------------------- screenshots

  /**
   * Asks the app for its first page once, before any screenshot, and waits for it: a dev server
   * builds its first bundle on that request (minutes, for a cold Expo app), longer than the
   * screenshot browser waits for one page.
   */
  private async warmPreview(projectId: string): Promise<void> {
    const status = await this.deps.runtime.previewStatus(projectId).catch(() => null);
    if (!status?.url) return;
    await globalThis
      .fetch(status.url, { signal: AbortSignal.timeout(PREVIEW_WAIT_MS) })
      .then((response) => response.arrayBuffer())
      .catch(() => undefined);
  }

  private async ensurePreview(projectId: string): Promise<void> {
    const status = await this.deps.runtime.previewStatus(projectId);
    if (status.status === "running" && status.url) return;
    await this.deps.startPreview(projectId);
    const deadline = this.now() + PREVIEW_WAIT_MS;
    for (;;) {
      const now = await this.deps.runtime.previewStatus(projectId);
      if (now.status === "running" && now.url) return;
      if (now.status === "crashed") {
        throw new StoreStepError(
          `The app's preview did not start${now.lastError ? `: ${now.lastError.slice(0, 200)}` : ""}. Fix the app first.`,
        );
      }
      if (this.now() > deadline)
        throw new StoreStepError("The app's preview did not start within 3 minutes.");
      await this.sleep(2000);
    }
  }

  /**
   * Draws every screenshot the stores need: each screen of the kit is opened
   * in the app's preview at each device's size, then drawn into the kit's
   * design with its caption, in every locale. Google Play also gets its
   * feature graphic.
   */
  async makeScreenshots(
    project: StoreProject,
    options: { stores?: StoreId[]; locales?: string[] } = {},
  ): Promise<{
    drawn: number;
    problems: string[];
    seen: { screen: string; on: string; locale: string; words: string }[];
    /** Sets left as they are: a person's own screenshots are in them. */
    kept: string[];
  }> {
    const kit = await this.kit(project.id);
    if (kit.shotsBy === "person") {
      throw new StoreStepError(
        "The person brings their own screenshots for this app (Store page → Screenshots): Ops does not draw them. Tell them which sets still need images.",
      );
    }
    const stores = options.stores ?? ["appstore", "googleplay"];
    const locales = (options.locales ?? [kit.app.primaryLocale, ...kit.app.locales]).filter(
      (locale, i, all) => all.indexOf(locale) === i,
    );
    // A set a person filled with their own screenshots is theirs: never drawn over, never added to.
    const yours = (set: string, locale: string) =>
      (kit.shots[set]?.[locale] ?? []).some((shot) => shot.own);
    const kept: string[] = [];
    const wanted = stores.flatMap((store) =>
      shotSpecsFor(store, kit.app.tablet).flatMap((spec) =>
        locales.map((locale) => ({ spec, locale })),
      ),
    );
    for (const { spec, locale } of wanted) {
      if (yours(spec.id, locale)) kept.push(`${spec.label} (${locale})`);
    }
    if (kept.length === wanted.length) return { drawn: 0, problems: [], seen: [], kept };
    if (kit.screens.length === 0) {
      throw new StoreStepError(
        "The kit has no screens yet: choose them first (set_store_details with screens).",
      );
    }
    const signIn = await this.signInFor(project, kit);
    await this.ensurePreview(project.id);
    await this.warmPreview(project.id);
    const problems: string[] = [];
    const said = (problem: string) => {
      if (!problems.includes(problem)) problems.push(problem);
    };
    /** What each screen shows, in words, for Ops (which cannot see the pictures). */
    const seen: { screen: string; on: string; locale: string; words: string }[] = [];
    const shots: StoreKit["shots"] = {};
    let drawn = 0;
    // The first Android screen, for the feature graphic.
    const firstAndroid: ({ png: Buffer; topColor: string; topDark: boolean } | null)[] = [null];
    // One run never takes hours: past the budget it stops with nothing half-saved.
    const deadline = this.now() + SHOTS_BUDGET_MS;
    const take = async (
      device: string,
      viewport: StoreScreensInput["viewport"],
      locale: string,
      screens: StoreKit["screens"],
    ) => {
      if (this.now() > deadline) {
        throw new StoreStepError(
          `Drawing the screenshots took longer than ${SHOTS_BUDGET_MS / 60_000} minutes, so it stopped; nothing was saved. Draw one store or a few languages at a time (stores, locales), and check that the app's preview opens quickly.`,
        );
      }
      return this.deps.agent.storeScreens(project.id, {
        screens: screens.map((screen) => ({ path: screen.path, steps: screen.steps })),
        device,
        viewport,
        locale: browserLocale(locale),
        ...(signIn ? { signIn } : {}),
      });
    };

    for (const store of stores) {
      for (const spec of shotSpecsFor(store, kit.app.tablet)) {
        if (spec.kind !== "screens" || !spec.device) continue;
        const chosen = kit.screens.slice(0, spec.max);
        for (const locale of locales) {
          if (yours(spec.id, locale)) continue;
          // Taken in each language: an app that follows the phone's language shows it.
          const taken = await take(spec.device, spec.viewport, locale, chosen);
          if (taken.signIn) said(`Sign-in on ${spec.label}: ${taken.signIn}`);
          const captures: { screenId: string; png: Buffer; topColor: string; topDark: boolean }[] =
            [];
          for (const [index, shot] of taken.screens.entries()) {
            const screen = chosen[index];
            if (!screen) continue;
            for (const problem of shot.problems) said(`${screen.id} on ${spec.label}: ${problem}`);
            if (await looksBlank(shot.png))
              said(`${screen.id} on ${spec.label}: the screen looks empty.`);
            if (locale === locales[0])
              seen.push({
                screen: screen.id,
                on: spec.label,
                locale,
                words: shot.text.slice(0, 200),
              });
            captures.push({ screenId: screen.id, ...shot });
          }
          // Screens that look the same tell the story once: most often each stopped at the same splash or sign-in.
          for (let i = 0; i < captures.length; i++) {
            for (let j = i + 1; j < captures.length; j++) {
              const a = captures[i];
              const b = captures[j];
              if (a && b && (await nearlySame(a.png, b.png)))
                said(
                  `${a.screenId} and ${b.screenId} on ${spec.label} look the same: each should show a different part of the app.`,
                );
            }
          }
          if (spec.device === "android-phone" && locale === locales[0] && captures[0])
            firstAndroid[0] = captures[0];
          await this.deps.files.clearShots(project.id, spec.id, locale);
          const set: StoreShot[] = [];
          for (const [index, capture] of captures.entries()) {
            const screen = kit.screens.find((row) => row.id === capture.screenId);
            const caption = screen?.caption[locale] ?? screen?.caption[kit.app.primaryLocale];
            if (!caption) {
              said(`${capture.screenId}: no caption in ${locale}.`);
              continue;
            }
            const art = await this.deps.agent.storeArt(project.id, {
              kind: "screens",
              width: spec.width,
              height: spec.height,
              device: spec.device,
              design: kit.design,
              title: caption.title,
              ...(caption.subtitle ? { subtitle: caption.subtitle } : {}),
              screen: capture.png,
              screenPoints: { width: spec.viewport.width, height: spec.viewport.height },
              statusColor: capture.topColor,
              statusLight: capture.topDark,
            });
            const image = await finish(art, spec.width, spec.height, kit.design.background);
            set.push(
              await this.deps.files.saveShot(
                project.id,
                spec.id,
                locale,
                index,
                capture.screenId,
                image,
              ),
            );
            drawn += 1;
          }
          shots[spec.id] = { ...shots[spec.id], [locale]: set };
        }
      }
    }

    if (stores.includes("googleplay")) {
      const spec = shotSpec("android-feature");
      if (spec) {
        let icon = (await this.appIcon(project.id))?.bytes ?? null;
        if (icon)
          icon = await sharp(icon)
            .resize(512, 512)
            .png()
            .toBuffer()
            .catch(() => null);
        const drawFeature = locales.some((locale) => !yours(spec.id, locale));
        if (drawFeature && !firstAndroid[0] && kit.screens[0]) {
          const androidPhone = shotSpec("android-phone");
          if (androidPhone) {
            const taken = await take(
              "android-phone",
              androidPhone.viewport,
              locales[0] ?? kit.app.primaryLocale,
              [kit.screens[0]],
            );
            firstAndroid[0] = taken.screens[0] ?? null;
          }
        }
        const screen = firstAndroid[0];
        const androidPhone = shotSpec("android-phone");
        for (const locale of locales) {
          if (yours(spec.id, locale)) continue;
          const listing = kit.listings[locale] ?? kit.listings[kit.app.primaryLocale] ?? {};
          const tagline =
            listing.shortDescription ??
            kit.screens[0]?.caption[locale]?.title ??
            kit.screens[0]?.caption[kit.app.primaryLocale]?.title ??
            "";
          await this.deps.files.clearShots(project.id, spec.id, locale);
          const art = await this.deps.agent.storeArt(project.id, {
            kind: "feature",
            width: spec.width,
            height: spec.height,
            design: kit.design,
            appName: (listing.title ?? listing.name ?? project.name).slice(0, 60),
            tagline: tagline.replaceAll("*", "").slice(0, 200),
            icon,
            screen: screen?.png ?? null,
            screenPoints: {
              width: androidPhone?.viewport.width ?? 360,
              height: androidPhone?.viewport.height ?? 800,
            },
            statusColor: screen?.topColor ?? "#ffffff",
            statusLight: screen?.topDark ?? false,
          });
          const image = await finish(art, spec.width, spec.height, kit.design.background);
          shots[spec.id] = {
            ...shots[spec.id],
            [locale]: [
              await this.deps.files.saveShot(project.id, spec.id, locale, 0, "feature", image),
            ],
          };
          drawn += 1;
        }
      }
    }

    await this.deps.files.update(project.id, (current) => {
      const merged = { ...current.shots };
      // Only sets that are not a person's were drawn; one they filled meanwhile stays theirs.
      for (const [set, byLocale] of Object.entries(shots)) {
        const next: Record<string, StoreShot[]> = { ...merged[set] };
        for (const [locale, drawnSet] of Object.entries(byLocale)) {
          if ((current.shots[set]?.[locale] ?? []).some((shot) => shot.own)) continue;
          next[locale] = drawnSet;
        }
        merged[set] = next;
      }
      const next = {
        ...current,
        shots: merged,
        shotsAt: new Date(this.now()).toISOString(),
        // Until they are drawn again with nothing wrong, the screenshots are not ready.
        shotProblems: problems.slice(0, 50),
      };
      // New pictures: what a person approved is no longer what would be sent.
      if (storeKitApprovalBasis(next) !== storeKitApprovalBasis(current)) next.approved = null;
      return next;
    });
    return { drawn, problems, seen, kept };
  }

  /**
   * A screenshot a person adds themselves, to one set in one language. `exact`: their image is the
   * store's size, or the same shape (then resized). `design`: a plain screen of the app, put in the
   * kit's design (device, background, caption) like the drawn ones. Kept first, never redrawn.
   */
  async addOwnShot(
    project: StoreProject,
    input: {
      set: string;
      locale: string;
      bytes: Buffer;
      mode: "exact" | "design";
      title?: string;
      subtitle?: string;
    },
  ): Promise<StoreKit> {
    const spec = shotSpec(input.set);
    if (!spec) throw new StoreStepError(`There is no screenshot set ${input.set}.`);
    const meta = await sharp(input.bytes)
      .metadata()
      .catch(() => null);
    if (!meta?.width || !meta.height || !["png", "jpeg", "webp"].includes(meta.format ?? "")) {
      throw new StoreStepError("That is not a PNG, JPEG or WebP image.");
    }
    const kit = await this.kit(project.id);
    const existing = kit.shots[spec.id]?.[input.locale] ?? [];
    if (existing.filter((shot) => shot.own).length >= spec.max) {
      throw new StoreStepError(`${spec.label} takes at most ${spec.max} images: remove one first.`);
    }
    let image: Awaited<ReturnType<typeof finish>>;
    if (input.mode === "exact") {
      const ratio = meta.width / meta.height;
      const wanted = spec.width / spec.height;
      if (Math.abs(ratio - wanted) / wanted > 0.01) {
        throw new StoreStepError(
          `This image is ${meta.width}×${meta.height}; ${spec.label} must be ${spec.width}×${spec.height} (or the same shape, which is resized). Choose "Put it in the design" to frame a screen of any size.`,
        );
      }
      if (meta.width < spec.width * 0.5) {
        throw new StoreStepError(
          `This image is ${meta.width}×${meta.height}: too small to make ${spec.width}×${spec.height} sharp.`,
        );
      }
      image = await finish(input.bytes, spec.width, spec.height, "#ffffff");
    } else {
      if (spec.kind !== "screens" || !spec.device) {
        throw new StoreStepError(`${spec.label} is not a phone screen: add it at its exact size.`);
      }
      const title = input.title?.trim();
      if (!title) throw new StoreStepError("Give the caption the screenshot shows.");
      await this.ensurePreview(project.id);
      // The screen at the device's size, and the colour of its top for the status bar.
      const screen = await sharp(input.bytes)
        .resize(
          Math.round(spec.viewport.width * spec.viewport.scale),
          Math.round(spec.viewport.height * spec.viewport.scale),
          { fit: "cover", position: "top" },
        )
        .png()
        .toBuffer();
      const top = await sharp(screen)
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .removeAlpha()
        .raw()
        .toBuffer();
      const statusColor = `#${[...top.subarray(0, 3)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
      const light =
        (0.2126 * (top[0] ?? 255) + 0.7152 * (top[1] ?? 255) + 0.0722 * (top[2] ?? 255)) / 255;
      const art = await this.deps.agent.storeArt(project.id, {
        kind: "screens",
        width: spec.width,
        height: spec.height,
        device: spec.device,
        design: kit.design,
        title: title.slice(0, 60),
        ...(input.subtitle?.trim() ? { subtitle: input.subtitle.trim().slice(0, 120) } : {}),
        screen,
        screenPoints: { width: spec.viewport.width, height: spec.viewport.height },
        statusColor,
        statusLight: light < 0.5,
      });
      image = await finish(art, spec.width, spec.height, kit.design.background);
    }
    const id = `own-${randomBytes(4).toString("hex")}`;
    const saved = await this.deps.files.saveShot(
      project.id,
      spec.id,
      input.locale,
      existing.length,
      id,
      image,
    );
    let replaced: StoreShot[] = [];
    const kitAfter = await this.deps.files.update(project.id, (current) => {
      const set = current.shots[spec.id]?.[input.locale] ?? [];
      const own = set.filter((shot) => shot.own);
      replaced = set.filter((shot) => !shot.own);
      const next = {
        ...current,
        // What looked wrong in the drawn ones of this set no longer applies.
        shotProblems: current.shotProblems.filter(
          (problem) => !problem.includes(` on ${spec.label}`),
        ),
        shots: {
          ...current.shots,
          [spec.id]: {
            ...current.shots[spec.id],
            // The set is the person's now: what Ops drew in it goes.
            [input.locale]: [...own, { ...saved, own: true }].slice(0, spec.max),
          },
        },
      };
      if (storeKitApprovalBasis(next) !== storeKitApprovalBasis(current)) next.approved = null;
      return next;
    });
    for (const shot of replaced) {
      await this.deps.files
        .removeShot(project.id, spec.id, input.locale, shot.file)
        .catch(() => undefined);
    }
    return kitAfter;
  }

  /** Takes one screenshot out of a set, drawn or a person's own. */
  async removeShot(
    project: StoreProject,
    set: string,
    locale: string,
    file: string,
  ): Promise<StoreKit> {
    const kit = await this.deps.files.update(project.id, (current) => {
      const list = current.shots[set]?.[locale];
      if (!list?.some((shot) => shot.file === file)) {
        throw new StoreStepError("That screenshot is not in the kit.");
      }
      const next = {
        ...current,
        shots: {
          ...current.shots,
          [set]: { ...current.shots[set], [locale]: list.filter((shot) => shot.file !== file) },
        },
      };
      if (storeKitApprovalBasis(next) !== storeKitApprovalBasis(current)) next.approved = null;
      return next;
    });
    await this.deps.files.removeShot(project.id, set, locale, file).catch(() => undefined);
    return kit;
  }

  // -------------------------------------------------------------- the listing

  private requireApproved(kit: StoreKit, store: StoreId): void {
    const problems = checkStoreKit(kit, [store]);
    if (problems.length) {
      throw new StoreStepError(
        `The ${STORE_NAMES[store]} listing is not complete: ${problems
          .slice(0, 4)
          .map((p) => `${p.where}: ${p.message}`)
          .join(" ")}`,
      );
    }
    if (!this.approvedNow(kit)) {
      throw new StoreStepError(
        "A person has not approved the listing and screenshots as they are now: they press Approve on the Store page first.",
      );
    }
  }

  private locales(kit: StoreKit): string[] {
    return [kit.app.primaryLocale, ...kit.app.locales].filter(
      (locale, i, all) => all.indexOf(locale) === i,
    );
  }

  /** Sends the approved listing and screenshots to the store. */
  async pushListing(project: StoreProject, store: StoreId): Promise<string> {
    const kit = await this.kit(project.id);
    this.requireApproved(kit, store);
    return store === "appstore" ? this.pushApple(project, kit) : this.pushPlay(project, kit);
  }

  private async pushApple(project: StoreProject, kit: StoreKit): Promise<string> {
    const apple = await this.apple(project.teamId, kit);
    const app = await apple.findApp(kit.app.bundleId ?? "");
    if (!app) {
      await apple.ensureBundleId(kit.app.bundleId ?? "", project.name).catch(() => undefined);
      const theirs = await apple.listApps().catch(() => []);
      throw new StoreStepError(
        theirs.length
          ? `App Store Connect has no app with bundle id ${kit.app.bundleId}. The account has: ${theirs
              .slice(0, 10)
              .map((one) => `"${one.name}" (${one.bundleId})`)
              .join(
                ", ",
              )}. If one of them is this app, set its bundle id in the kit (or the person picks it on the Store page); never ask for a new app.`
          : `App Store Connect has no app with bundle id ${kit.app.bundleId}. A person creates it (Apps → + → New App); Apple's API cannot.`,
      );
    }
    const version = await apple.prepareVersion(
      app.id,
      kit.app.version ?? "1.0.0",
      kit.app.copyright,
    );
    const info = await apple.editableAppInfo(app.id);
    const { live } = await apple.currentVersion(app.id);
    // The app the person made in App Store Connect keeps its name unless the listing changes it,
    // and a name Apple refuses (another developer has it) leaves theirs as it is.
    const names = info ? await apple.appNames(info.id) : {};
    // The kit's main listing goes into the app's own primary language: the one App Store Connect
    // shows first. Sent under the kit's language instead (English (U.S.) for an English (U.K.)
    // app), it landed as a second language nobody saw.
    const appPrimary =
      typeof app.attributes.primaryLocale === "string" ? app.attributes.primaryLocale : null;
    const plan = appleLocalesFor(this.locales(kit), kit.app.primaryLocale, appPrimary);
    const skipped = this.locales(kit).filter((locale) => !plan.some((one) => one.kit === locale));
    const someName = names[appPrimary ?? kit.app.primaryLocale] ?? Object.values(names)[0];
    const before = new Set(
      (await apple.versionLocalizations(version.id)).map((row) => row.attributes.locale),
    );
    const notes: string[] = [];
    const sent: { id: string; name: string }[] = [];
    for (const { kit: locale, apple: appleLocale } of plan) {
      const listing = kit.listings[locale] ?? {};
      if (info) {
        const current = names[appleLocale];
        const name = listing.name?.trim() || current || someName || project.name.slice(0, 30);
        const fields = {
          ...(listing.subtitle ? { subtitle: listing.subtitle } : {}),
          ...(kit.app.privacyPolicyUrl ? { privacyPolicyUrl: kit.app.privacyPolicyUrl } : {}),
        };
        try {
          await apple.setAppInfoLocalization(info.id, appleLocale, {
            ...(name === current ? {} : { name }),
            ...fields,
          });
        } catch (error) {
          const keep = current ?? someName;
          const taken =
            error instanceof AppleCallError && error.status === 409 && /name/i.test(error.message);
          if (!taken || !keep || keep === name) throw error;
          await apple.setAppInfoLocalization(info.id, appleLocale, {
            ...(current ? {} : { name: keep }),
            ...fields,
          });
          notes.push(
            `Apple refused the name "${name}" (${appleLocale}): another developer uses it, so it stays "${keep}". To change it, put a free name in the listing on the Store page.`,
          );
        }
      }
      const localizationId = await apple.setVersionLocalization(version.id, appleLocale, {
        ...(listing.description ? { description: listing.description } : {}),
        ...(listing.keywords ? { keywords: listing.keywords } : {}),
        ...(listing.promotionalText ? { promotionalText: listing.promotionalText } : {}),
        // "What's new" exists only from the second version on.
        ...(live && listing.whatsNew ? { whatsNew: listing.whatsNew } : {}),
        ...(kit.app.supportUrl ? { supportUrl: kit.app.supportUrl } : {}),
        ...(kit.app.marketingUrl ? { marketingUrl: kit.app.marketingUrl } : {}),
      });
      for (const spec of shotSpecsFor("appstore", kit.app.tablet)) {
        // The kit keeps its screenshots under its own language.
        const files = kit.shots[spec.id]?.[locale] ?? [];
        if (!spec.appleDisplayType || files.length === 0) continue;
        const loaded = await Promise.all(
          files.map(async (shot) => ({
            name: shot.file,
            bytes: await this.deps.files.readShot(project.id, spec.id, locale, shot.file),
          })),
        );
        sent.push(
          ...(await apple.replaceScreenshots(localizationId, spec.appleDisplayType, loaded)),
        );
      }
    }
    if (info && kit.app.appleCategory) {
      await apple.setCategories(info.id, kit.app.appleCategory, kit.app.appleSecondaryCategory);
    }
    if (info) await apple.setAgeRating(info.id, kit.ageRating);
    const demoPassword = kit.review.demoUser
      ? (await this.deps.resolveSecrets(project.teamId, [STORE_SECRETS.reviewDemoPassword])).get(
          STORE_SECRETS.reviewDemoPassword,
        )
      : undefined;
    if (kit.review.demoUser && !demoPassword) {
      throw new StoreStepError(
        `The demo account needs its password in Vault as ${STORE_SECRETS.reviewDemoPassword}, so App Review can sign in.`,
      );
    }
    if (demoPassword && demoPassword.length >= 4 && kit.review.notes?.includes(demoPassword)) {
      throw new StoreStepError(
        "The notes for App Review hold the demo password: take it out. Apple gets it in its own field.",
      );
    }
    await apple.setReviewDetail(version.id, {
      contactFirstName: kit.review.firstName,
      contactLastName: kit.review.lastName,
      contactPhone: kit.review.phone,
      contactEmail: kit.review.email,
      notes: kit.review.notes,
      demoAccountRequired: Boolean(kit.review.demoUser),
      ...(kit.review.demoUser
        ? { demoAccountName: kit.review.demoUser, demoAccountPassword: demoPassword }
        : {}),
    });

    // Where it went, in App Store Connect's words, and what Apple made of the screenshots: an
    // accepted request is not a screenshot Apple shows.
    const said = plan.map(({ kit: locale, apple: appleLocale }) => {
      const where = `${languageName(appleLocale)} (${appleLocale})`;
      if (appleLocale === appPrimary)
        return locale === appleLocale
          ? `${where}, the app's primary language`
          : `${where}, the app's primary language (the Store page's ${locale} listing)`;
      return where;
    });
    const added = plan.filter(
      ({ apple: appleLocale }) => appleLocale !== appPrimary && !before.has(appleLocale),
    );
    const shots = sent.length
      ? await apple.screenshotResults(sent, { waitMs: this.appleShotsWaitMs })
      : { done: 0, failed: [], pending: [] };
    const title = `Version ${version.attributes.versionString} of "${someName ?? app.attributes.name ?? project.name}"`;
    const lines = [
      `${title} in App Store Connect: the listing is in ${said.join(", ")}.`,
      ...(added.length
        ? [
            `${added.map(({ apple: one }) => `${languageName(one)} (${one})`).join(", ")} was added as a new language: in App Store Connect it is under the language menu at the top right of the version page.`,
          ]
        : []),
      ...(skipped.length
        ? [
            `Not sent: the Store page's ${skipped.join(", ")} listing, because it would go into the same language as another.`,
          ]
        : []),
      `Screenshots: ${sent.length} sent, ${shots.done} processed by Apple and shown in App Store Connect.`,
      ...(shots.pending.length
        ? [
            `${shots.pending.length} still being processed by Apple: they show once Apple is done; look again in a few minutes.`,
          ]
        : []),
      ...notes,
    ];
    if (shots.failed.length) {
      throw new StoreStepError(
        [
          ...lines,
          `Apple refused ${shots.failed.length} screenshot(s), so they do not show: ${shots.failed
            .map((one) => `${one.name} (${one.reason})`)
            .join("; ")}. Replace them on the Store page and push again.`,
        ].join(" "),
      );
    }
    return lines.join(" ");
  }

  private async pushPlay(project: StoreProject, kit: StoreKit): Promise<string> {
    const play = await this.play(project.teamId, kit);
    const icon = await this.appIcon(project.id);
    const icon512 = icon ? await sharp(icon.bytes).resize(512, 512).png().toBuffer() : null;
    let images = 0;
    await play.inEdit(async (editId) => {
      await play.setDetails(editId, {
        contactEmail: kit.app.contactEmail,
        contactWebsite: kit.app.marketingUrl ?? kit.app.supportUrl,
        defaultLanguage: playLocale(kit.app.primaryLocale),
      });
      for (const locale of this.locales(kit)) {
        const listing = kit.listings[locale] ?? {};
        const language = playLocale(locale);
        await play.setListing(editId, language, {
          title: (listing.title ?? listing.name ?? project.name).slice(0, 30),
          shortDescription: listing.shortDescription ?? "",
          fullDescription: listing.fullDescription ?? listing.description ?? "",
        });
        for (const spec of shotSpecsFor("googleplay", false)) {
          const files = kit.shots[spec.id]?.[locale] ?? [];
          if (!spec.playImageType || files.length === 0) continue;
          const loaded = await Promise.all(
            files.map(async (shot) => ({
              bytes: await this.deps.files.readShot(project.id, spec.id, locale, shot.file),
              type: shot.file.endsWith(".jpg") ? "image/jpeg" : "image/png",
            })),
          );
          images += await play.replaceImages(editId, language, spec.playImageType, loaded);
        }
        if (icon512)
          images += await play.replaceImages(editId, language, "icon", [
            { bytes: icon512, type: "image/png" },
          ]);
      }
    });
    return `Google Play now has the listing in ${this.locales(kit).length} language(s) and ${images} image(s).`;
  }

  /** Registers the bundle id with Apple so a person can pick it when they create the app. */
  async registerBundleId(project: StoreProject): Promise<string> {
    const kit = await this.kit(project.id);
    if (!kit.app.bundleId)
      throw new StoreStepError("The app has no bundle id yet (set_store_details).");
    const apple = await this.apple(project.teamId, kit);
    const result = await apple.ensureBundleId(kit.app.bundleId, project.name);
    return result.created
      ? `Registered ${kit.app.bundleId} with Apple. A person now creates the app in App Store Connect (Apps → + → New App) and picks it.`
      : `Apple already has ${kit.app.bundleId}.`;
  }

  /**
   * The app in App Store Connect that Zelyq sends to (found by the kit's bundle id), and every
   * app in the account, so a person can pick the one they made.
   */
  async appleApps(project: StoreProject): Promise<{
    using: { id: string; name: string; bundleId: string; primaryLocale: string | null } | null;
    apps: { id: string; name: string; bundleId: string; primaryLocale: string | null }[];
  }> {
    const kit = await this.kit(project.id);
    const apple = await this.apple(project.teamId, kit);
    const apps = await apple.listApps().catch((error: Error) => {
      throw new StoreStepError(`App Store Connect did not list the apps: ${error.message}`);
    });
    return {
      using: apps.find((app) => app.bundleId && app.bundleId === kit.app.bundleId) ?? null,
      apps,
    };
  }

  async bundleIdRegistered(project: StoreProject): Promise<boolean> {
    const kit = await this.kit(project.id);
    if (!kit.app.bundleId) return false;
    const apple = await this.apple(project.teamId, kit);
    return apple.hasBundleId(kit.app.bundleId).catch(() => false);
  }

  async reviews(project: StoreProject, store: StoreId) {
    const kit = await this.kit(project.id);
    if (store === "appstore") {
      const apple = await this.apple(project.teamId, kit);
      const app = await apple.findApp(kit.app.bundleId ?? "");
      return app ? apple.reviews(app.id) : [];
    }
    return (await this.play(project.teamId, kit)).reviews();
  }

  // -------------------------------------------------------------- builds

  /** The next build number: above anything the store or Zelyq has seen. */
  async nextBuild(
    project: StoreProject,
    store: StoreId,
  ): Promise<{ version: string; build: number }> {
    const kit = await this.kit(project.id);
    let highest = kit.builds[store]?.build ?? 0;
    if (store === "appstore") {
      const apple = await this.apple(project.teamId, kit);
      const app = kit.app.bundleId ? await apple.findApp(kit.app.bundleId) : null;
      if (app) highest = Math.max(highest, await apple.highestBuildNumber(app.id));
    } else {
      const play = await this.play(project.teamId, kit);
      highest = Math.max(highest, await play.highestVersionCode().catch(() => 0));
    }
    return { version: kit.app.version ?? "1.0.0", build: highest + 1 };
  }

  async recordBuild(
    projectId: string,
    store: StoreId,
    build: { version: string; build: number; runId: string | null },
  ) {
    await this.deps.files.update(projectId, (kit) => ({
      ...kit,
      builds: { ...kit.builds, [store]: { ...build, at: new Date(this.now()).toISOString() } },
    }));
  }

  /** The signed .aab a pipeline run kept, read from its artifact. */
  async androidBundle(runId: string): Promise<Buffer> {
    const artifacts = await this.deps.store.pipelines.artifacts.listForRuns([runId]);
    const artifact = artifacts.find((row) => row.name === ANDROID_ARTIFACT);
    if (!artifact) throw new StoreStepError(`The build run kept no ${ANDROID_ARTIFACT} artifact.`);
    const files = await readTarGzStream(
      createReadStream(artifact.storagePath),
      (path) => path.endsWith(".aab"),
      { maxDownloadBytes: 1_500_000_000, maxUnpackedBytes: 1_500_000_000 },
    );
    const bundle = files.find((file) => file.path.endsWith(".aab"));
    if (!bundle) throw new StoreStepError("The build's artifact holds no .aab.");
    return bundle.bytes;
  }

  // -------------------------------------------------------------- testing

  /**
   * The newest build reaches the store's testers: on Apple, once it is
   * processed, into TestFlight's internal group; on Google Play, uploaded
   * from the build's artifact into Internal testing.
   */
  async releaseToTesting(project: StoreProject, store: StoreId): Promise<string> {
    const kit = await this.kit(project.id);
    const built = kit.builds[store];
    if (!built)
      throw new StoreStepError(
        `Nothing was built for ${STORE_NAMES[store]} yet: run the build first.`,
      );
    if (store === "appstore") {
      const apple = await this.apple(project.teamId, kit);
      const app = await apple.findApp(kit.app.bundleId ?? "");
      if (!app)
        throw new StoreStepError("App Store Connect has no such app: a person creates it first.");
      const deadline = this.now() + PROCESSING_WAIT_MS;
      for (;;) {
        const build =
          (await apple.builds(app.id, { build: String(built.build), version: built.version }))[0] ??
          null;
        const state = build?.attributes.processingState ?? null;
        if (build && state === "VALID") {
          if (
            build.attributes.usesNonExemptEncryption === null ||
            build.attributes.usesNonExemptEncryption === undefined
          ) {
            await apple.declareEncryption(build.id, !kit.app.exemptEncryption);
          }
          const group = await apple.toInternalTesting(app.id, build.id);
          return `Build ${built.version} (${built.build}) is ready in TestFlight for "${group.group}"${group.made ? " (a group Zelyq made: add testers in App Store Connect → TestFlight)" : ""}.`;
        }
        if (state === "FAILED" || state === "INVALID") {
          throw new StoreStepError(
            `Apple refused build ${built.build} (${state}). The email Apple sent the account holder says why.`,
          );
        }
        if (this.now() > deadline) {
          throw new StoreStepError(
            build
              ? `Apple is still processing build ${built.build} after 25 minutes. Try this step again later.`
              : `Build ${built.build} has not reached App Store Connect after 25 minutes. Check the build run's last lines.`,
          );
        }
        await this.sleep(30_000);
      }
    }
    if (!built.runId) throw new StoreStepError("The build run is not known: run the build again.");
    const bytes = await this.androidBundle(built.runId);
    const play = await this.play(project.teamId, kit);
    const notes = this.releaseNotes(kit);
    const send = (status: "completed" | "draft") =>
      play.inEdit(async (editId) => {
        const code = await play.uploadBundle(editId, bytes);
        await play.setTrack(editId, "internal", [
          {
            name: `${built.version} (${code})`,
            versionCodes: [String(code)],
            status,
            ...(notes.length ? { releaseNotes: notes } : {}),
          },
        ]);
        return code;
      });
    try {
      const code = await send("completed");
      return `Version code ${code} is in Google Play's Internal testing.`;
    } catch (error) {
      if (isDraftAppRefusal(error)) {
        const code = await send("draft");
        return `Version code ${code} is in Internal testing as a draft: the app was never published, so a person rolls it out once in Play Console.`;
      }
      if (error instanceof PlayCallError && error.status === 404) {
        throw new StoreStepError(
          `Google Play does not have the app ${kit.app.package} yet: a person creates it in Play Console and uploads this first .aab by hand (download it from the Store page).`,
        );
      }
      throw error;
    }
  }

  private releaseNotes(kit: StoreKit): { language: string; text: string }[] {
    return this.locales(kit)
      .map((locale) => ({
        language: playLocale(locale),
        text: kit.listings[locale]?.releaseNotes ?? "",
      }))
      .filter((note) => note.text);
  }

  // -------------------------------------------------------------- review and release

  /**
   * Sends the app for review: the approved listing first (so what goes out
   * is exactly what was approved), then the build. Apple: a review
   * submission. Google Play: the build from internal testing promoted to
   * production, which Google reviews.
   */
  async submitForReview(
    project: StoreProject,
    store: StoreId,
    options: { phased?: boolean; rollout?: number } = {},
  ): Promise<string> {
    const kit = await this.kit(project.id);
    this.requireApproved(kit, store);
    const listing = await this.pushListing(project, store);
    if (store === "appstore") {
      const built = kit.builds.appstore;
      if (!built) throw new StoreStepError("Nothing was built for the App Store yet.");
      const apple = await this.apple(project.teamId, kit);
      const app = await apple.findApp(kit.app.bundleId ?? "");
      if (!app) throw new StoreStepError("App Store Connect has no such app.");
      const version = await apple.prepareVersion(
        app.id,
        kit.app.version ?? built.version,
        kit.app.copyright,
      );
      const build = (
        await apple.builds(app.id, { build: String(built.build), version: built.version })
      )[0];
      if (build?.attributes.processingState !== "VALID") {
        throw new StoreStepError(
          `Build ${built.build} is not processed yet: put it in testing first (release_to_testing).`,
        );
      }
      await apple.attachBuild(version.id, build.id);
      if (options.phased) await apple.phasedRelease(version.id);
      await apple.submitForReview(app.id, version.id);
      return `${listing} Version ${version.attributes.versionString} (${built.build}) is submitted to App Review${options.phased ? ", released over 7 days once approved" : ""}.`;
    }
    const play = await this.play(project.teamId, kit);
    const notes = this.releaseNotes(kit);
    const fraction = options.rollout !== undefined && options.rollout < 1 ? options.rollout : null;
    const promote = (draft: boolean) =>
      play.inEdit(async (editId) => {
        const internal = await play.track(editId, "internal");
        const release = internal.releases?.[0];
        const codes: string[] = release?.versionCodes ?? [];
        if (codes.length === 0)
          throw new StoreStepError(
            "Nothing is in Internal testing to promote: put the build there first.",
          );
        await play.setTrack(editId, "production", [
          {
            name: release?.name ?? codes.join(", "),
            versionCodes: codes,
            status: draft ? "draft" : fraction !== null ? "inProgress" : "completed",
            ...(fraction !== null && !draft ? { userFraction: fraction } : {}),
            ...(notes.length ? { releaseNotes: notes } : {}),
          },
        ]);
        return codes;
      });
    try {
      const codes = await promote(false);
      return `${listing} Version code ${codes.join(", ")} is sent to production; Google reviews it before people get it${fraction !== null ? ` (then to ${Math.round(fraction * 100)}% of people)` : ""}.`;
    } catch (error) {
      if (isDraftAppRefusal(error)) {
        const codes = await promote(true);
        return `${listing} Version code ${codes.join(", ")} is a production draft: the app was never published, so a person presses "Send for review" once in Play Console.`;
      }
      throw error;
    }
  }

  /** Puts an approved version in people's hands: Apple's "Release", Google's rollout. */
  async release(
    project: StoreProject,
    store: StoreId,
    options: { rollout?: number } = {},
  ): Promise<string> {
    const kit = await this.kit(project.id);
    if (store === "appstore") {
      const apple = await this.apple(project.teamId, kit);
      const app = await apple.findApp(kit.app.bundleId ?? "");
      if (!app) throw new StoreStepError("App Store Connect has no such app.");
      const { open } = await apple.currentVersion(app.id);
      const state = versionState(open);
      if (!open || state !== "PENDING_DEVELOPER_RELEASE") {
        throw new StoreStepError(
          `There is nothing approved waiting to be released (the version is ${state ? (APPLE_STATE_WORDS[state] ?? state) : "not there"}).`,
        );
      }
      await apple.release(open.id);
      return `Version ${open.attributes.versionString} is being released on the App Store.`;
    }
    const play = await this.play(project.teamId, kit);
    const fraction = options.rollout ?? 1;
    return play.inEdit(async (editId) => {
      const production = await play.track(editId, "production");
      const release = production.releases?.[0];
      if (!release?.versionCodes?.length)
        throw new StoreStepError("Nothing is in production to roll out.");
      await play.setTrack(editId, "production", [
        {
          ...release,
          status: fraction >= 1 ? "completed" : "inProgress",
          ...(fraction < 1 ? { userFraction: fraction } : { userFraction: undefined }),
        },
      ]);
      return fraction >= 1
        ? `Version code ${release.versionCodes.join(", ")} is now going to everyone on Google Play.`
        : `Version code ${release.versionCodes.join(", ")} now goes to ${Math.round(fraction * 100)}% of people on Google Play.`;
    });
  }
}

/** A language as App Store Connect's menu names it, near enough: "British English" for en-GB. */
function languageName(locale: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(locale) ?? locale;
  } catch {
    return locale;
  }
}

function approvalHash(kit: StoreKit): string {
  // A short, stable fingerprint: the approval holds for exactly this content.
  let hash = 0;
  const text = storeKitApprovalBasis(kit);
  for (let i = 0; i < text.length; i++) hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

/** A screen that is one flat colour: nothing was drawn. */
/** Two screens that differ in barely a pixel: compared small and grey, as a person glancing would. */
export async function nearlySame(a: Buffer, b: Buffer): Promise<boolean> {
  const small = (png: Buffer) =>
    sharp(png)
      .resize(24, 48, { fit: "fill" })
      .greyscale()
      .raw()
      .toBuffer()
      .catch(() => null);
  const [x, y] = await Promise.all([small(a), small(b)]);
  if (!x || !y || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff += Math.abs((x[i] ?? 0) - (y[i] ?? 0));
  return diff / x.length < 3;
}

/** A store's locale (de-DE, en-US, ja) as a browser's language. */
export function browserLocale(locale: string): string {
  return /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(locale) ? locale : "en-US";
}

async function looksBlank(png: Buffer): Promise<boolean> {
  const stats = await sharp(png)
    .stats()
    .catch(() => null);
  if (!stats) return false;
  return stats.channels.slice(0, 3).every((channel) => channel.stdev < 2);
}

/**
 * The stores' file: exactly width × height, no transparency (Google refuses
 * it, Apple rejects it on icons), as PNG; as a fine JPEG if a PNG would be
 * larger than Google Play takes.
 */
export async function finish(
  art: Buffer,
  width: number,
  height: number,
  background: string,
): Promise<{ bytes: Buffer; width: number; height: number; ext: "png" | "jpg" }> {
  const base = sharp(art)
    .resize(width, height, { fit: "cover" })
    .flatten({ background })
    .removeAlpha();
  const png = await base.clone().png({ compressionLevel: 9 }).toBuffer();
  if (png.length <= MAX_IMAGE_BYTES) return { bytes: png, width, height, ext: "png" };
  const jpg = await base.clone().jpeg({ quality: 92, mozjpeg: true }).toBuffer();
  return { bytes: jpg, width, height, ext: "jpg" };
}
