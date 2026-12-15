import { STORE_SECRETS, type StoreId, type StoreKit } from "@zelyq/core";

/**
 * The pipeline that builds an app for one store, written only from Zelyq's
 * own blocks (checkout, setup, expo-build): Ops can make it as an ordinary
 * change, with nothing a person has to read word for word. expo-build reads
 * the app's own eas.json (its production profile) and app config, as
 * `eas build` does; the store's ids, version and build number come from the
 * Store page.
 *
 *   App Store:   on the team's Mac, archived, signed and sent to App Store Connect.
 *   Google Play: on a Linux machine or this server, a signed .aab kept as the
 *                artifact "android-bundle", which Ops then sends to Google Play.
 */

export const ANDROID_ARTIFACT = "android-bundle";

export function storePipelineName(app: string, store: StoreId): string {
  return `${app} ${store === "appstore" ? "App Store" : "Google Play"} build`.slice(0, 100);
}

/** YAML-safe: a plain value, or a quoted one. */
function q(value: string): string {
  return /^[A-Za-z0-9._/@-]+$/.test(value) ? value : JSON.stringify(value);
}

/**
 * The pipeline's file. `machine` is where it runs: a runner's name, a list of
 * labels, or "local" (Android only).
 */
export function storePipelineSource(input: {
  app: string;
  store: StoreId;
  kit: StoreKit;
  machine: string | string[];
  /** The app has a package-lock.json: npm ci, else npm install. */
  lockfile: boolean;
}): { ok: true; source: string } | { ok: false; missing: string[] } {
  const { kit, store } = input;
  const missing: string[] = [];
  const version = kit.app.version ?? "1.0.0";
  const runsOn = Array.isArray(input.machine)
    ? `[${input.machine.map(q).join(", ")}]`
    : q(input.machine);
  const install = input.lockfile ? "npm ci" : "npm install";
  const head = [
    `name: ${q(storePipelineName(input.app, store))}`,
    `runs-on: ${runsOn}`,
    `source: {app: ${q(input.app)}}`,
    "concurrency: one-at-a-time",
    "timeout: 2h",
    "inputs:",
    `  version: {description: "The version people see", default: ${q(version)}}`,
    '  build: {description: "The build number; goes up with every upload", default: "1"}',
  ];
  if (store === "appstore") {
    if (!kit.app.bundleId) missing.push("bundleId");
    if (!kit.app.appleTeamId) missing.push("appleTeamId");
    if (!kit.app.appleKeyId) missing.push("appleKeyId");
    if (!kit.app.appleIssuerId) missing.push("appleIssuerId");
    if (input.machine === "local") missing.push("a Mac (runs-on: [macos])");
    if (missing.length) return { ok: false, missing };
    return {
      ok: true,
      source: [
        ...head,
        "stages:",
        "  - name: Build and upload",
        "    steps:",
        "      - checkout: true",
        "      - setup: node@22",
        `      - run: ${install}`,
        "      - name: Build for the App Store",
        "        timeout: 90m",
        "        expo-build:",
        "          platform: ios",
        "          profile: production",
        "          distribution: store",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: pipeline syntax, written as is.
        '          version: "${{ inputs.version }}"',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: pipeline syntax, written as is.
        '          build-number: "${{ inputs.build }}"',
        `          bundle-id: ${q(kit.app.bundleId ?? "")}`,
        `          team-id: ${q(kit.app.appleTeamId ?? "")}`,
        `          key-id: ${q(kit.app.appleKeyId ?? "")}`,
        `          issuer-id: ${q(kit.app.appleIssuerId ?? "")}`,
        `          api-key: vault://${STORE_SECRETS.appstoreKey}`,
        "",
      ].join("\n"),
    };
  }
  if (!kit.app.package) missing.push("package");
  if (missing.length) return { ok: false, missing };
  return {
    ok: true,
    source: [
      ...head,
      "stages:",
      "  - name: Build",
      "    steps:",
      "      - checkout: true",
      // The local runner's Android image has Node, Java and the SDK; another machine gets them here.
      ...(input.machine === "local" ? [] : ["      - setup: node@22", "      - setup: java@17"]),
      `      - run: ${install}`,
      "      - name: Build for Google Play",
      "        timeout: 90m",
      "        expo-build:",
      "          platform: android",
      "          profile: production",
      "          distribution: store",
      "          build-type: app-bundle",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: pipeline syntax, written as is.
      '          version: "${{ inputs.version }}"',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: pipeline syntax, written as is.
      '          build-number: "${{ inputs.build }}"',
      `          package: ${q(kit.app.package ?? "")}`,
      `          keystore: vault://${STORE_SECRETS.androidKeystore}`,
      `          keystore-password: vault://${STORE_SECRETS.androidKeystorePassword}`,
      "          key-alias: upload",
      `          key-password: vault://${STORE_SECRETS.androidKeyPassword}`,
      "artifacts:",
      `  - name: ${ANDROID_ARTIFACT}`,
      "    path: expo-build/android",
      "",
    ].join("\n"),
  };
}
