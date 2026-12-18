import assert from "node:assert/strict";
import { test } from "node:test";
import {
  androidSubmitPlan,
  decideBuildNumber,
  describeExpoPlan,
  expoAppFacts,
  expoBuildPlan,
  parseEasJson,
  resolveEasProfile,
} from "../src/eas.js";
import { parsePipelineFile, pipelineVaultNames, stepLabel } from "../src/pipelines.js";

/** eas.json as `eas build:configure` writes it, with a shared base. */
const EAS = {
  cli: { version: ">= 16.0.0", appVersionSource: "remote" },
  build: {
    base: { node: "22.11.0", env: { API_URL: "https://api.example.com", SHARED: "base" } },
    development: { extends: "base", developmentClient: true, distribution: "internal" },
    preview: {
      extends: "base",
      distribution: "internal",
      env: { SHARED: "preview" },
      channel: "preview",
    },
    production: { extends: "base", autoIncrement: true, android: { env: { ONLY_ANDROID: "1" } } },
  },
};

function plan(profileName: string, platform: "android" | "ios", eas: unknown = EAS, override = {}) {
  const resolved = resolveEasProfile(eas, profileName);
  assert.ok(resolved.ok, resolved.ok ? "" : resolved.error);
  if (!resolved.ok) throw new Error("unreachable");
  const made = expoBuildPlan(resolved.profile, platform, profileName, override);
  assert.ok(made.ok, made.ok ? "" : made.error);
  if (!made.ok) throw new Error("unreachable");
  return made.plan;
}

test("a profile is read with everything it extends, as eas build reads it", () => {
  const resolved = resolveEasProfile(EAS, "preview");
  assert.ok(resolved.ok);
  if (!resolved.ok) return;
  assert.deepEqual(resolved.chain, ["preview", "base"]);
  assert.equal(resolved.appVersionSource, "remote");
  assert.equal(resolved.profile.extends, undefined);
  // env merges key by key; the profile's own value wins over the one it extends.
  assert.deepEqual(resolved.profile.env, { API_URL: "https://api.example.com", SHARED: "preview" });
  assert.equal(resolved.profile.node, "22.11.0");
});

test("a profile that is not there, or profiles that extend each other in a circle, say so", () => {
  const missing = resolveEasProfile(EAS, "staging");
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.error, /no build profile "staging".*preview/);
  const circle = resolveEasProfile({ build: { a: { extends: "b" }, b: { extends: "a" } } }, "a");
  assert.equal(circle.ok, false);
  assert.match(circle.ok ? "" : circle.error, /a → b → a/);
  const broken = resolveEasProfile({ build: { a: { extends: "gone" } } }, "a");
  assert.match(broken.ok ? "" : broken.error, /extends "gone"/);
});

test("without eas.json, Expo's defaults: a store build, the build number from the app config", () => {
  const resolved = resolveEasProfile(null, "production");
  assert.ok(resolved.ok && resolved.noFile);
  const android = plan("production", "android", null);
  assert.equal(android.distribution, "store");
  assert.equal(android.buildType, "app-bundle");
  assert.equal(android.gradleCommand, ":app:bundleRelease");
});

test("the profile decides what Gradle and Xcode make", () => {
  const preview = plan("preview", "android");
  assert.equal(preview.distribution, "internal");
  assert.equal(preview.buildType, "apk", "internal distribution is an APK, as Expo builds it");
  assert.equal(preview.gradleCommand, ":app:assembleRelease");
  assert.equal(preview.channel, "preview");
  assert.equal(preview.node, "22.11.0");
  assert.match(describeExpoPlan(preview), /an APK .* for internal testing/);

  const development = plan("development", "android");
  assert.equal(development.developmentClient, true);
  assert.equal(development.gradleCommand, ":app:assembleDebug");

  const production = plan("production", "android");
  assert.equal(production.buildType, "app-bundle");
  assert.equal(production.autoIncrement, true);
  assert.equal(production.env.ONLY_ANDROID, "1", "the platform's own env is added");
  assert.equal(plan("production", "ios").env.ONLY_ANDROID, undefined);

  const ios = plan("development", "ios");
  assert.equal(ios.buildConfiguration, "Debug");
  assert.equal(plan("production", "ios").buildConfiguration, "Release");

  const simulator = plan("x", "ios", { build: { x: { ios: { simulator: true } } } });
  assert.equal(simulator.distribution, "simulator");
});

test("enterpriseProvisioning: universal signs an internal iOS build in-house, as eas build does", () => {
  const inHouse = plan("x", "ios", {
    build: { x: { distribution: "internal", ios: { enterpriseProvisioning: "universal" } } },
  });
  assert.equal(inHouse.enterpriseProvisioning, "universal");
  assert.match(describeExpoPlan(inHouse), /in-house \(Apple Enterprise\)/);
  assert.equal(inHouse.notes.length, 0, "it is read, not passed over");

  assert.equal(plan("preview", "ios").enterpriseProvisioning, "adhoc", "ad hoc by default");
  const store = plan("x", "ios", {
    build: { x: { ios: { enterpriseProvisioning: "universal" } } },
  });
  assert.equal(store.enterpriseProvisioning, "adhoc", "a store build is signed for the store");
  assert.match(store.notes.join(" "), /universal is for internal builds/);

  const wrong = resolveEasProfile(
    { build: { x: { ios: { enterpriseProvisioning: "all" } } } },
    "x",
  );
  assert.ok(wrong.ok);
  if (wrong.ok) assert.equal(expoBuildPlan(wrong.profile, "ios", "x").ok, false);
});

test("a gradleCommand of its own decides the kind; the step's build-type overrides the file", () => {
  const custom = plan("x", "android", {
    build: { x: { android: { gradleCommand: ":app:bundleStagingRelease" } } },
  });
  assert.equal(custom.buildType, "app-bundle");
  assert.equal(custom.gradleCommand, ":app:bundleStagingRelease");
  const forced = plan("preview", "android", EAS, {
    buildType: "app-bundle",
    distribution: "store",
  });
  assert.equal(forced.buildType, "app-bundle");
  assert.equal(forced.gradleCommand, ":app:bundleRelease");
  const store = plan("development", "android", EAS, { distribution: "store" });
  assert.equal(store.developmentClient, false, "a store build is never a development build");
});

test("what only Expo's servers use is named, and what is not safe to run is refused", () => {
  const noted = plan("x", "android", {
    build: { x: { image: "latest", resourceClass: "large", environment: "preview" } },
  });
  assert.equal(noted.notes.length, 3);
  assert.match(noted.notes.join(" "), /Vault/);
  for (const bad of [
    { android: { gradleCommand: ":app:assembleRelease; rm -rf /" } },
    { android: { buildType: "exe" } },
    { node: "latest; curl evil" },
    { env: { "BAD NAME": "x" } },
    { prebuildCommand: "one\ntwo" },
  ]) {
    const resolved = resolveEasProfile({ build: { x: bad } }, "x");
    assert.ok(resolved.ok);
    if (!resolved.ok) continue;
    assert.equal(expoBuildPlan(resolved.profile, "android", "x").ok, false, JSON.stringify(bad));
  }
  const simulatorAndroid = resolveEasProfile({ build: { x: {} } }, "x");
  if (simulatorAndroid.ok) {
    assert.equal(
      expoBuildPlan(simulatorAndroid.profile, "android", "x", { distribution: "simulator" }).ok,
      false,
    );
  }
});

test("the build number is decided as eas build decides it, with Zelyq keeping Expo's count", () => {
  // remote + autoIncrement: one above what was kept, or the app config's number to start.
  assert.deepEqual(
    decideBuildNumber({
      source: "remote",
      autoIncrement: true,
      configured: 7,
      stored: null,
      override: null,
    }).build,
    8,
  );
  assert.equal(
    decideBuildNumber({
      source: "remote",
      autoIncrement: true,
      configured: 7,
      stored: 93,
      override: null,
    }).build,
    94,
  );
  // remote without autoIncrement: the kept number as it is.
  assert.equal(
    decideBuildNumber({
      source: "remote",
      autoIncrement: false,
      configured: 1,
      stored: 93,
      override: null,
    }).build,
    93,
  );
  // local without autoIncrement: the app config's, nothing kept.
  const local = decideBuildNumber({
    source: "local",
    autoIncrement: false,
    configured: 12,
    stored: 40,
    override: null,
  });
  assert.deepEqual([local.build, local.keep], [12, null]);
  // local + autoIncrement: never below either.
  assert.equal(
    decideBuildNumber({
      source: "local",
      autoIncrement: true,
      configured: 12,
      stored: 40,
      override: null,
    }).build,
    41,
  );
  // The step's own: a number as given (kept as the high mark), or auto.
  const given = decideBuildNumber({
    source: "remote",
    autoIncrement: true,
    configured: 1,
    stored: 50,
    override: 20,
  });
  assert.deepEqual([given.build, given.keep], [20, 50]);
  assert.equal(
    decideBuildNumber({
      source: "local",
      autoIncrement: false,
      configured: 3,
      stored: null,
      override: "auto",
    }).build,
    4,
  );
});

test("the app config is read from what npx expo config printed, warnings and all", () => {
  const printed = `Some warning first\n${JSON.stringify({
    name: "Lalapinta",
    slug: "lalapinta",
    version: "1.0.18",
    sdkVersion: "56.0.0",
    android: { package: "com.lalapinta.app", versionCode: 93 },
    ios: { bundleIdentifier: "com.lalapinta.app", buildNumber: "197" },
    updates: { url: "https://u.expo.dev/x" },
  })}`;
  const facts = expoAppFacts(printed);
  assert.ok(facts);
  assert.equal(facts?.version, "1.0.18");
  assert.equal(facts?.androidVersionCode, 93);
  assert.equal(facts?.iosBuildNumber, 197, "a build number written as text is still a number");
  assert.equal(facts?.sdkVersion, "56.0.0");
  assert.equal(expoAppFacts("no json here"), null);
  assert.equal(expoAppFacts(JSON.stringify({ expo: { version: "2.0.0" } }))?.version, "2.0.0");
});

test("eas.json with comments and trailing commas is read; text inside strings is kept", () => {
  const read = parseEasJson(`{
    // the profiles
    "build": {
      "preview": { "env": { "URL": "https://example.com/a//b" }, }, /* internal */
    },
  }`);
  assert.ok(read.ok);
  if (read.ok) {
    const value = read.value as { build: { preview: { env: { URL: string } } } };
    assert.equal(value.build.preview.env.URL, "https://example.com/a//b");
  }
  assert.equal(parseEasJson("{ not json").ok, false);
});

const ANDROID = `
name: Android
runs-on: local
source:
  app: Shop
stages:
  - name: Build
    steps:
      - checkout: true
      - expo-build:
          platform: android
          profile: preview
`;

test("an expo-build step: a profile, keys from Vault only, and each platform's own fields", () => {
  const parsed = parsePipelineFile(ANDROID);
  assert.ok(parsed.ok, JSON.stringify(parsed.issues));
  if (!parsed.ok || !parsed.file) return;
  const step = parsed.file.stages[0]?.steps[1];
  assert.equal(step?.["expo-build"]?.profile, "preview");
  assert.equal(stepLabel(step as never), "Build Android with eas.json (preview)");

  const defaults = parsePipelineFile(ANDROID.replace("          profile: preview\n", ""));
  assert.ok(defaults.ok && defaults.file);
  if (defaults.ok && defaults.file)
    assert.equal(defaults.file.stages[0]?.steps[1]?.["expo-build"]?.profile, "production");

  const signed = parsePipelineFile(
    `${ANDROID}          keystore: vault://ANDROID_UPLOAD_KEYSTORE\n          keystore-password: vault://ANDROID_UPLOAD_KEYSTORE_PASSWORD\n          key-password: vault://ANDROID_UPLOAD_KEY_PASSWORD\n          build-number: auto\n          architectures: [arm64-v8a]\n`,
  );
  assert.ok(signed.ok, JSON.stringify(signed.issues));
  if (signed.ok && signed.file)
    assert.deepEqual(pipelineVaultNames(signed.file), [
      "ANDROID_UPLOAD_KEYSTORE",
      "ANDROID_UPLOAD_KEYSTORE_PASSWORD",
      "ANDROID_UPLOAD_KEY_PASSWORD",
    ]);

  // iOS with the team's certificate: no team-id (it is the certificate's).
  const IOS = ANDROID.replace("platform: android", "platform: ios");
  const certificate = parsePipelineFile(
    `${IOS}          certificate: vault://IOS_CERT_P12_BASE64\n          certificate-password: vault://IOS_CERT_PASSWORD\n          api-key: vault://APPSTORE_CONNECT_API_KEY\n          key-id: ABC123DEF4\n          issuer-id: 6a1b2c3d-1234-4abc-8def-0123456789ab\n`,
  );
  assert.ok(certificate.ok, JSON.stringify(certificate.issues));
  if (certificate.ok && certificate.file)
    assert.deepEqual(pipelineVaultNames(certificate.file), [
      "APPSTORE_CONNECT_API_KEY",
      "IOS_CERT_P12_BASE64",
      "IOS_CERT_PASSWORD",
    ]);

  // The team's own profiles, one per bundle id (the app and its extension): no key needed.
  const profiles = parsePipelineFile(
    `${IOS}          certificate: vault://IOS_CERT_P12_BASE64\n          certificate-password: vault://IOS_CERT_PASSWORD\n          provisioning-profiles:\n            com.acme.shop: vault://SHOP_PROFILE\n            com.acme.shop.share: vault://SHOP_SHARE_PROFILE\n`,
  );
  assert.ok(profiles.ok, JSON.stringify(profiles.issues));
  if (profiles.ok && profiles.file)
    assert.deepEqual(pipelineVaultNames(profiles.file), [
      "IOS_CERT_P12_BASE64",
      "IOS_CERT_PASSWORD",
      "SHOP_PROFILE",
      "SHOP_SHARE_PROFILE",
    ]);

  for (const [bad, why] of [
    [
      `${IOS}          provisioning-profiles:\n            com.acme.shop: vault://SHOP_PROFILE\n`,
      "profiles without the certificate they are for",
    ],
    [
      `${IOS}          certificate: vault://C\n          certificate-password: vault://P\n          provisioning-profiles:\n            com.acme.shop: plain-text\n`,
      "a profile written into the file",
    ],
    [
      `${IOS}          certificate: vault://C\n          certificate-password: vault://P\n          provisioning-profiles:\n            not an id: vault://X\n`,
      "a profile for something that is not a bundle id",
    ],
    [
      `${IOS}          certificate: vault://C\n          certificate-password: vault://P\n          provisioning-profiles:\n            com.acme.shop: vault://X\n          key-id: ABC123DEF4\n`,
      "half an App Store Connect key beside the profiles",
    ],
    [
      `${ANDROID}          provisioning-profiles:\n            com.acme.shop: vault://X\n`,
      "iOS profiles on Android",
    ],
    [`${IOS}          certificate: vault://IOS_CERT_P12_BASE64\n`, "a certificate without its key"],
    [`${IOS}          certificate: plain-text\n`, "a certificate written into the file"],
    [
      `${ANDROID}          certificate: vault://IOS_CERT_P12_BASE64\n`,
      "an iOS certificate on Android",
    ],
    [`${ANDROID}          keystore: plain-text-key\n`, "a key written into the file"],
    [`${ANDROID}          keystore: vault://KS\n`, "half an upload key"],
    [`${ANDROID}          bundle-id: com.acme.shop\n`, "an iOS field on Android"],
    [`${ANDROID}          distribution: simulator\n`, "an Android simulator"],
    [`${ANDROID}          build-number: soon\n`, "a build number that is not one"],
    [
      ANDROID.replace("profile: preview", 'profile: "pre view; rm"'),
      "a profile name a file cannot have",
    ],
    [
      ANDROID.replace("platform: android", "platform: ios").replace(
        "profile: preview",
        "profile: preview\n          key-id: ABC123DEF4",
      ),
      "half an App Store Connect key",
    ],
  ] as const) {
    assert.equal(parsePipelineFile(bad).ok, false, why);
  }
});

test("eas.json's submit profile says where Google Play puts the build, as eas submit reads it", () => {
  // No eas.json, or no submit profile: Internal testing, released.
  for (const eas of [null, EAS, { ...EAS, submit: { other: {} } }]) {
    const read = androidSubmitPlan(eas, "production");
    assert.ok(read.ok);
    if (read.ok) {
      assert.equal(read.plan.track, "internal");
      assert.equal(read.plan.releaseStatus, "completed");
      assert.deepEqual(read.plan.chain, []);
    }
  }

  const submit = {
    base: { android: { track: "beta", changesNotSentForReview: true } },
    production: {
      extends: "base",
      android: {
        track: "production",
        releaseStatus: "inProgress",
        rollout: 0.1,
        serviceAccountKeyPath: "./play.json",
      },
    },
    staged: { android: { releaseStatus: "inProgress" } },
    loop: { extends: "loop" },
  };
  const read = androidSubmitPlan({ ...EAS, submit }, "production");
  assert.ok(read.ok, read.ok ? "" : read.error);
  if (read.ok) {
    assert.deepEqual(read.plan, {
      track: "production",
      releaseStatus: "inProgress",
      rollout: 0.1,
      changesNotSentForReview: true,
      chain: ["production", "base"],
      keyFile: "./play.json",
    });
  }
  // A staged rollout needs its share; a circle, a wrong track or share, say so.
  for (const [eas, name] of [
    [{ submit }, "staged"],
    [{ submit }, "loop"],
    [{ submit: { production: { android: { track: "everyone" } } } }, "production"],
    [
      { submit: { production: { android: { releaseStatus: "inProgress", rollout: 2 } } } },
      "production",
    ],
  ] as const) {
    assert.equal(androidSubmitPlan(eas, name).ok, false, name);
  }
});

test("an Android expo-build sends to Google Play with a service account from Vault", () => {
  const sending = parsePipelineFile(
    `${ANDROID}          service-account: vault://GOOGLE_PLAY_SERVICE_ACCOUNT\n          track: beta\n          upload: false\n`,
  );
  assert.ok(sending.ok, JSON.stringify(sending.issues));
  if (sending.ok && sending.file) {
    const step = sending.file.stages[0]?.steps[1]?.["expo-build"];
    assert.equal(step?.track, "beta");
    assert.equal(step?.upload, false);
    assert.deepEqual(pipelineVaultNames(sending.file), ["GOOGLE_PLAY_SERVICE_ACCOUNT"]);
  }
  const IOS = ANDROID.replace("platform: android", "platform: ios");
  for (const [bad, why] of [
    [
      `${ANDROID}          service-account: '{"private_key": "..."}'\n`,
      "a key written into the file",
    ],
    [`${ANDROID}          track: beta\n`, "a track with nothing to send it"],
    [
      `${ANDROID}          service-account: vault://PLAY\n          track: everyone\n`,
      "a track Google Play does not have",
    ],
    [`${IOS}          service-account: vault://PLAY\n`, "a Google Play account on iOS"],
  ] as const) {
    assert.equal(parsePipelineFile(bad).ok, false, why);
  }
});
