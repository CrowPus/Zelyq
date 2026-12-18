/**
 * Expo's build file, eas.json, read the way `eas build` reads it, so the same
 * repository builds in Zelyq unchanged: a build profile, the profiles it
 * extends, and what that means for one platform's build (APK or bundle, debug
 * or release, store or internal, simulator). Nothing here talks to Expo.
 */

export const EXPO_PLATFORMS = ["android", "ios"] as const;
export type ExpoPlatform = (typeof EXPO_PLATFORMS)[number];

export const EXPO_DISTRIBUTIONS = ["store", "internal", "simulator"] as const;
export type ExpoDistribution = (typeof EXPO_DISTRIBUTIONS)[number];

export const ANDROID_BUILD_TYPES = ["apk", "app-bundle"] as const;
export type AndroidBuildType = (typeof ANDROID_BUILD_TYPES)[number];

export const ANDROID_ARCHITECTURES = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"] as const;

/** A profile name as eas.json and the step write it. */
export const EAS_PROFILE_NAME = /^[A-Za-z0-9_.-]{1,50}$/;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Objects merge key by key (env, android, ios); anything else, the later one wins. */
function merge(base: Json, over: Json): Json {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = out[key];
    out[key] = isObject(value) && isObject(current) ? merge(current, value) : value;
  }
  return out;
}

/**
 * eas.json's text as JSON. Comments and trailing commas, which people leave
 * in it, are let through; text inside strings is never touched.
 */
export function parseEasJson(
  text: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    // Read once more without comments and trailing commas.
  }
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      out += c;
    }
  }
  try {
    return { ok: true, value: JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) };
  } catch (error) {
    return { ok: false, error: `eas.json is not valid JSON: ${(error as Error).message}` };
  }
}

export type EasProfileResult =
  | {
      ok: true;
      /** The profile with everything it extends merged in. */
      profile: Json;
      /** The profiles read, from the one asked for to the last it extends. */
      chain: string[];
      /** `cli.appVersionSource`: who keeps the build number. */
      appVersionSource: "local" | "remote";
      /** There was no eas.json: Expo's defaults for a store build. */
      noFile: boolean;
    }
  | { ok: false; error: string };

/**
 * The build profile `name` of an eas.json (already parsed, or null when the
 * repository has none), with the profiles it extends merged in as Expo does.
 */
export function resolveEasProfile(easJson: unknown, name: string): EasProfileResult {
  if (easJson === null || easJson === undefined) {
    return { ok: true, profile: {}, chain: [], appVersionSource: "local", noFile: true };
  }
  if (!isObject(easJson)) return { ok: false, error: "eas.json is not a JSON object." };
  const cli = isObject(easJson.cli) ? easJson.cli : {};
  const appVersionSource = cli.appVersionSource === "remote" ? "remote" : "local";
  const profiles = easJson.build;
  if (!isObject(profiles)) return { ok: false, error: 'eas.json has no "build" profiles.' };
  const chain: string[] = [];
  let current: string | null = name;
  const layers: Json[] = [];
  while (current !== null) {
    if (chain.includes(current)) {
      return {
        ok: false,
        error: `The build profiles in eas.json extend each other in a circle: ${[...chain, current].join(" → ")}.`,
      };
    }
    if (chain.length >= 10) {
      return { ok: false, error: "eas.json's build profiles extend more than 10 deep." };
    }
    const layer: unknown = profiles[current];
    if (!isObject(layer)) {
      const known = Object.keys(profiles);
      return {
        ok: false,
        error:
          chain.length === 0
            ? `eas.json has no build profile "${current}"${known.length ? `; it has ${known.join(", ")}` : ""}.`
            : `The build profile "${chain[chain.length - 1]}" extends "${current}", which eas.json does not have.`,
      };
    }
    chain.push(current);
    layers.push(layer);
    current = typeof layer.extends === "string" ? layer.extends : null;
  }
  let profile: Json = {};
  for (const layer of layers.reverse()) profile = merge(profile, layer);
  delete profile.extends;
  return { ok: true, profile, chain, appVersionSource, noFile: false };
}

export interface ExpoBuildPlan {
  platform: ExpoPlatform;
  profile: string;
  distribution: ExpoDistribution;
  /** expo-dev-client: a debug build that loads the app from a development server. */
  developmentClient: boolean;
  /** eas.json `withoutCredentials`: Android signs with the debug key, iOS is not signed. */
  withoutCredentials: boolean;
  /** "local": credentials.json in the repository; "remote": Zelyq's Vault (the step names them). */
  credentialsSource: "local" | "remote";
  /** The profile's environment variables, for the whole build (app config included). */
  env: Record<string, string>;
  /** The Node version the profile asks for, if any. */
  node: string | null;
  /** Instead of `npx expo prebuild`: the profile's own command. */
  prebuildCommand: string | null;
  autoIncrement: boolean;
  /** expo-updates' channel, written into the build. */
  channel: string | null;
  /** Android. */
  buildType: AndroidBuildType;
  gradleCommand: string;
  /** iOS. */
  buildConfiguration: string;
  scheme: string | null;
  /**
   * iOS internal builds: "adhoc", for the iPhones registered at Apple, or "universal", the Apple
   * Enterprise Program's in-house signing, for any device of the organization (eas.json
   * ios.enterpriseProvisioning).
   */
  enterpriseProvisioning: "adhoc" | "universal";
  /** What eas.json asks for that Zelyq does its own way, in words, for the log. */
  notes: string[];
}

const SAFE_GRADLE = /^[A-Za-z0-9:_ -]{1,200}$/;
const SAFE_NAME = /^[A-Za-z0-9 _.-]{1,100}$/;
const NODE_VERSION = /^v?\d{1,2}(\.\d{1,3}){0,2}$/;

/** Keys of a build profile that only matter on Expo's own servers. */
const EXPO_ONLY: Record<string, string> = {
  image: "image: Zelyq builds on its own Android image, or the team's Mac",
  resourceClass: "resourceClass: the machine is the pipeline's runs-on",
  environment:
    "environment: Expo's hosted variables are not read; give them as the step's env (from Vault)",
  cache: "cache: Zelyq keeps the Gradle caches itself",
  config: "config: a custom build config is Expo's own",
  bundler: "bundler: the machine's own is used",
  yarn: "yarn: the machine's own is used",
  pnpm: "pnpm: the machine's own is used",
  bun: "bun: the machine's own is used",
  ndk: "ndk: Gradle installs the NDK the app asks for",
  buildArtifactPaths: "buildArtifactPaths: the build's file is kept as the run's artifact",
  applicationArchivePath: "applicationArchivePath: Zelyq finds the built file itself",
  releaseChannel: "releaseChannel: use channel (expo-updates)",
};

export type ExpoBuildPlanResult = { ok: true; plan: ExpoBuildPlan } | { ok: false; error: string };

/**
 * What a resolved profile means for one platform. Each key may be on the
 * profile or under its `android` / `ios`, which wins (as in eas.json).
 * `override` is the step's own say, above the file's.
 */
export function expoBuildPlan(
  profile: Json,
  platform: ExpoPlatform,
  name: string,
  override: { buildType?: AndroidBuildType; distribution?: ExpoDistribution } = {},
): ExpoBuildPlanResult {
  const own = isObject(profile[platform]) ? (profile[platform] as Json) : {};
  const pick = (key: string): unknown => (own[key] !== undefined ? own[key] : profile[key]);
  const notes: string[] = [];
  for (const [key, words] of Object.entries(EXPO_ONLY)) {
    if (pick(key) !== undefined) notes.push(words);
  }

  const env: Record<string, string> = {};
  for (const source of [profile.env, own.env]) {
    if (!isObject(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        return { ok: false, error: `eas.json's env has a name a shell cannot use: ${key}.` };
      }
      if (value === null || value === undefined) continue;
      env[key] = typeof value === "string" ? value : JSON.stringify(value);
    }
  }

  // A store build is never a development build, whatever the profile says.
  const developmentClient = pick("developmentClient") === true && override.distribution !== "store";
  const simulator = platform === "ios" && pick("simulator") === true;
  const written = pick("distribution");
  let distribution: ExpoDistribution =
    written === "internal" ? "internal" : written === "simulator" ? "simulator" : "store";
  if (simulator) distribution = "simulator";
  if (override.distribution) distribution = override.distribution;
  if (platform === "android" && distribution === "simulator") {
    return { ok: false, error: "Android has no simulator builds: use internal or store." };
  }

  const gradleWritten = pick("gradleCommand");
  if (
    gradleWritten !== undefined &&
    (typeof gradleWritten !== "string" || !SAFE_GRADLE.test(gradleWritten))
  ) {
    return {
      ok: false,
      error: "eas.json's gradleCommand is Gradle tasks only, such as :app:assembleRelease.",
    };
  }
  const typeWritten = pick("buildType");
  if (
    typeWritten !== undefined &&
    !(ANDROID_BUILD_TYPES as readonly unknown[]).includes(typeWritten)
  ) {
    return { ok: false, error: 'eas.json\'s android.buildType is "apk" or "app-bundle".' };
  }
  const buildType: AndroidBuildType =
    override.buildType ??
    (typeWritten as AndroidBuildType | undefined) ??
    (typeof gradleWritten === "string"
      ? /bundle/i.test(gradleWritten)
        ? "app-bundle"
        : "apk"
      : developmentClient || distribution === "internal"
        ? "apk"
        : "app-bundle");
  // The step's build-type is a release of that type; otherwise the file's command, or Expo's default.
  const gradleCommand = override.buildType
    ? buildType === "apk"
      ? ":app:assembleRelease"
      : ":app:bundleRelease"
    : typeof gradleWritten === "string"
      ? gradleWritten
      : developmentClient
        ? ":app:assembleDebug"
        : buildType === "apk"
          ? ":app:assembleRelease"
          : ":app:bundleRelease";

  const configuration = pick("buildConfiguration");
  if (
    configuration !== undefined &&
    (typeof configuration !== "string" || !SAFE_NAME.test(configuration))
  ) {
    return { ok: false, error: "eas.json's ios.buildConfiguration is a name, such as Release." };
  }
  const scheme = pick("scheme");
  if (scheme !== undefined && (typeof scheme !== "string" || !SAFE_NAME.test(scheme))) {
    return { ok: false, error: "eas.json's ios.scheme is a name, such as MyApp." };
  }
  const node = pick("node");
  if (node !== undefined && (typeof node !== "string" || !NODE_VERSION.test(node))) {
    return { ok: false, error: "eas.json's node is a version, such as 22 or 22.11.0." };
  }
  const prebuild = pick("prebuildCommand");
  if (
    prebuild !== undefined &&
    (typeof prebuild !== "string" || !prebuild.trim() || prebuild.includes("\n"))
  ) {
    return { ok: false, error: "eas.json's prebuildCommand is one command line." };
  }
  const channel = pick("channel");
  if (channel !== undefined && (typeof channel !== "string" || !SAFE_NAME.test(channel))) {
    return { ok: false, error: "eas.json's channel is a name, such as production." };
  }
  const enterprise = pick("enterpriseProvisioning");
  if (enterprise !== undefined && enterprise !== "adhoc" && enterprise !== "universal") {
    return {
      ok: false,
      error: 'eas.json\'s ios.enterpriseProvisioning is "adhoc" or "universal".',
    };
  }
  if (enterprise === "universal" && distribution !== "internal") {
    notes.push(
      "enterpriseProvisioning: universal is for internal builds; this one is signed for its own distribution",
    );
  }
  const increment = pick("autoIncrement");
  if (increment === "version") {
    notes.push("autoIncrement: version — Zelyq counts the build number up, not the version");
  }

  return {
    ok: true,
    plan: {
      platform,
      profile: name,
      distribution,
      developmentClient,
      withoutCredentials: pick("withoutCredentials") === true,
      credentialsSource: pick("credentialsSource") === "local" ? "local" : "remote",
      env,
      node: typeof node === "string" ? node.replace(/^v/, "") : null,
      prebuildCommand: typeof prebuild === "string" ? prebuild.trim() : null,
      autoIncrement: Boolean(increment),
      channel: typeof channel === "string" ? channel : null,
      buildType,
      gradleCommand,
      buildConfiguration:
        typeof configuration === "string" ? configuration : developmentClient ? "Debug" : "Release",
      scheme: typeof scheme === "string" ? scheme : null,
      enterpriseProvisioning:
        platform === "ios" && distribution === "internal" && enterprise === "universal"
          ? "universal"
          : "adhoc",
      notes,
    },
  };
}

/** The plan in one line, for the run's log. */
export function describeExpoPlan(plan: ExpoBuildPlan): string {
  const what =
    plan.platform === "android"
      ? `${plan.buildType === "apk" ? "an APK" : "an app bundle (.aab)"} (${plan.gradleCommand})`
      : plan.distribution === "simulator"
        ? `a simulator build (${plan.buildConfiguration})`
        : `an .ipa (${plan.buildConfiguration})`;
  const where =
    plan.distribution === "store"
      ? "for the store"
      : plan.distribution === "internal"
        ? plan.enterpriseProvisioning === "universal"
          ? "for internal testing, signed in-house (Apple Enterprise)"
          : "for internal testing"
        : "for the simulator";
  return `${what} ${where}${plan.developmentClient ? ", development build" : ""}`;
}

/** Google Play's tracks, as eas.json and the step name them. */
export const PLAY_SUBMIT_TRACKS = ["internal", "alpha", "beta", "production"] as const;
export type PlaySubmitTrack = (typeof PLAY_SUBMIT_TRACKS)[number];
export const PLAY_RELEASE_STATUSES = ["completed", "draft", "inProgress", "halted"] as const;
export type PlayReleaseStatus = (typeof PLAY_RELEASE_STATUSES)[number];

export interface AndroidSubmitPlan {
  track: PlaySubmitTrack;
  releaseStatus: PlayReleaseStatus;
  /** The share of people who get it, 0–1: inProgress and halted releases only. */
  rollout: number | null;
  /** Commit without sending the changes for review (Play's own option). */
  changesNotSentForReview: boolean;
  /** The submit profiles read, from the one asked for to the last it extends; empty: defaults. */
  chain: string[];
  /** eas.json names a key file: Zelyq takes the key from Vault instead, and says so. */
  keyFile: string | null;
}

/**
 * What `eas submit --platform android` would do with the submit profile `name`
 * (with the profiles it extends merged in): which Google Play track, and how the
 * release goes out. No submit profile, or no eas.json: Internal testing, completed.
 */
export function androidSubmitPlan(
  easJson: unknown,
  name: string,
): { ok: true; plan: AndroidSubmitPlan } | { ok: false; error: string } {
  const defaults: AndroidSubmitPlan = {
    track: "internal",
    releaseStatus: "completed",
    rollout: null,
    changesNotSentForReview: false,
    chain: [],
    keyFile: null,
  };
  if (!isObject(easJson) || !isObject(easJson.submit)) return { ok: true, plan: defaults };
  const profiles = easJson.submit;
  const chain: string[] = [];
  const layers: Json[] = [];
  let current: string | null = isObject(profiles[name]) ? name : null;
  while (current !== null) {
    if (chain.includes(current) || chain.length >= 10) {
      return {
        ok: false,
        error: `The submit profiles in eas.json extend each other in a circle, or too deep: ${[...chain, current].join(" → ")}.`,
      };
    }
    const layer: unknown = profiles[current];
    if (!isObject(layer)) {
      return {
        ok: false,
        error: `The submit profile "${chain[chain.length - 1]}" extends "${current}", which eas.json does not have.`,
      };
    }
    chain.push(current);
    layers.push(layer);
    current = typeof layer.extends === "string" ? layer.extends : null;
  }
  let merged: Json = {};
  for (const layer of layers.reverse()) merged = merge(merged, layer);
  const android = isObject(merged.android) ? merged.android : {};

  const track = android.track ?? defaults.track;
  if (!(PLAY_SUBMIT_TRACKS as readonly unknown[]).includes(track)) {
    return {
      ok: false,
      error: `eas.json's submit profile "${name}" has track ${JSON.stringify(track)}: use ${PLAY_SUBMIT_TRACKS.join(", ")}.`,
    };
  }
  const releaseStatus = android.releaseStatus ?? defaults.releaseStatus;
  if (!(PLAY_RELEASE_STATUSES as readonly unknown[]).includes(releaseStatus)) {
    return {
      ok: false,
      error: `eas.json's submit profile "${name}" has releaseStatus ${JSON.stringify(releaseStatus)}: use ${PLAY_RELEASE_STATUSES.join(", ")}.`,
    };
  }
  let rollout: number | null = null;
  if (android.rollout !== undefined) {
    const value = Number(android.rollout);
    if (!(value > 0 && value <= 1)) {
      return {
        ok: false,
        error: `eas.json's submit profile "${name}" has rollout ${JSON.stringify(android.rollout)}: use a share above 0 and up to 1, such as 0.1.`,
      };
    }
    rollout = value;
  }
  if (releaseStatus === "inProgress" && rollout === null) {
    return {
      ok: false,
      error: `eas.json's submit profile "${name}" releases inProgress (a staged rollout): give rollout, the share of people who get it, such as 0.1.`,
    };
  }
  if (rollout !== null && releaseStatus !== "inProgress" && releaseStatus !== "halted") {
    rollout = null;
  }
  return {
    ok: true,
    plan: {
      track: track as PlaySubmitTrack,
      releaseStatus: releaseStatus as PlayReleaseStatus,
      rollout,
      changesNotSentForReview: android.changesNotSentForReview === true,
      chain,
      keyFile:
        typeof android.serviceAccountKeyPath === "string" ? android.serviceAccountKeyPath : null,
    },
  };
}

/**
 * The build number (Android versionCode, iOS CFBundleVersion), decided as
 * `eas build` decides it, with Zelyq keeping the count Expo keeps on its
 * servers. `keep` is what to remember for next time (null: nothing).
 */
export function decideBuildNumber(input: {
  source: "local" | "remote";
  autoIncrement: boolean;
  /** What the app config says (versionCode / buildNumber), if a whole number. */
  configured: number | null;
  /** What Zelyq counted last time for this app and platform. */
  stored: number | null;
  /** The step's build-number: a number, or "auto" to count up whatever the file says. */
  override: number | "auto" | null;
}): { build: number; keep: number | null; how: string } {
  const { stored, configured } = input;
  if (typeof input.override === "number") {
    return {
      build: input.override,
      keep: Math.max(stored ?? 0, input.override),
      how: "given by the step",
    };
  }
  if (input.override === "auto") {
    const build = Math.max(stored ?? 0, configured ?? 0) + 1;
    return { build, keep: build, how: "counted up by Zelyq" };
  }
  if (input.source === "remote") {
    const base = stored ?? configured ?? (input.autoIncrement ? 0 : 1);
    const build = input.autoIncrement ? base + 1 : base;
    return {
      build,
      keep: build,
      how: input.autoIncrement
        ? "counted up by Zelyq (eas.json: appVersionSource remote, autoIncrement)"
        : "Zelyq's count (eas.json: appVersionSource remote)",
    };
  }
  if (input.autoIncrement) {
    const build = Math.max(stored ?? 0, configured ?? 0) + 1;
    return {
      build,
      keep: build,
      how: "counted up by Zelyq (eas.json: autoIncrement); the app config keeps its own number",
    };
  }
  return { build: configured ?? 1, keep: null, how: "from the app config" };
}

export interface ExpoAppFacts {
  name: string | null;
  slug: string | null;
  version: string | null;
  sdkVersion: string | null;
  androidPackage: string | null;
  androidVersionCode: number | null;
  iosBundleId: string | null;
  iosBuildNumber: number | null;
  /** expo-updates is set up (an updates URL): the channel is written into the build. */
  updatesUrl: string | null;
}

function whole(value: unknown): number | null {
  const n =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isInteger(n) && n >= 1 && n <= 2_100_000_000 ? n : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** What `npx expo config --json --type public` printed, as the facts a build needs. */
export function expoAppFacts(printed: string): ExpoAppFacts | null {
  const start = printed.indexOf("{");
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(printed.slice(start));
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const config = isObject(parsed.expo) ? parsed.expo : parsed;
  const android = isObject(config.android) ? config.android : {};
  const ios = isObject(config.ios) ? config.ios : {};
  const updates = isObject(config.updates) ? config.updates : {};
  return {
    name: str(config.name),
    slug: str(config.slug),
    version: str(config.version),
    sdkVersion: str(config.sdkVersion),
    androidPackage: str(android.package),
    androidVersionCode: whole(android.versionCode),
    iosBundleId: str(ios.bundleIdentifier),
    iosBuildNumber: whole(ios.buildNumber),
    updatesUrl: str(updates.url),
  };
}
