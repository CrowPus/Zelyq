import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parsePipelineFile } from "@zelyq/core";
import { ANDROID_BUILD_DOCKERFILE, ANDROID_BUILD_IMAGE } from "@zelyq/runtime";
import {
  androidExpoScript,
  buildsAndroid,
  EXPO_ANDROID_CHANNEL_JS,
  EXPO_ANDROID_SIGNING_JS,
  EXPO_ANDROID_VERSION_JS,
  EXPO_FINGERPRINT_JS,
  EXPO_IOS_CREDENTIALS_JS,
  expoPrepareScript,
  IOS_ASC_KEY_JS,
  IOS_PROFILE_JS,
  IOS_TARGETS_JS,
  iosExpoScript,
} from "../src/services/pipelines/steps.js";

const hasBash = spawnSync("bash", ["-c", "true"]).status === 0 && process.platform !== "win32";

/** Runs one of the step's Node snippets in `dir`, as the build script does (node -e). */
function node(dir: string, script: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["-e", script], {
    cwd: dir,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

async function scratch(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-expo-"));
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  return dir;
}

const GRADLE = `android {
    namespace 'com.acme.shop'
    defaultConfig {
        applicationId 'com.acme.shop'
        minSdkVersion rootProject.ext.minSdkVersion
        versionCode 1
        versionName "1.0.0"
    }
}
`;

test("Android: the version and build number go into the generated project, Groovy or Kotlin", async () => {
  const dir = await scratch({ "android/app/build.gradle": GRADLE });
  try {
    const ran = node(dir, EXPO_ANDROID_VERSION_JS, {
      ZELYQ_BUILD_NUMBER: "93",
      ZELYQ_VERSION: "1.0.18",
      ZELYQ_SET_APP_ID: "com.acme.shop.beta",
    });
    assert.equal(ran.status, 0, ran.stderr);
    const gradle = await fs.readFile(path.join(dir, "android/app/build.gradle"), "utf8");
    assert.match(gradle, /versionCode 93\n/);
    assert.match(gradle, /versionName "1\.0\.18"/);
    assert.match(gradle, /applicationId 'com\.acme\.shop\.beta'/);
    assert.match(gradle, /namespace 'com\.acme\.shop'/, "the code's namespace stays");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }

  const kts = await scratch({
    "android/app/build.gradle.kts":
      'android {\n  defaultConfig {\n    applicationId = "com.acme.shop"\n    versionCode = 4\n    versionName = "2.0"\n  }\n}\n',
  });
  try {
    const ran = node(kts, EXPO_ANDROID_VERSION_JS, {
      ZELYQ_BUILD_NUMBER: "5",
      ZELYQ_VERSION: "2.1.0",
    });
    assert.equal(ran.status, 0, ran.stderr);
    const gradle = await fs.readFile(path.join(kts, "android/app/build.gradle.kts"), "utf8");
    assert.match(gradle, /versionCode = 5/);
    assert.match(gradle, /versionName = "2\.1\.0"/);
    assert.match(gradle, /applicationId = "com\.acme\.shop"/, "no id given: unchanged");
  } finally {
    await fs.rm(kts, { recursive: true, force: true });
  }

  const none = await scratch({ "package.json": "{}" });
  try {
    const ran = node(none, EXPO_ANDROID_VERSION_JS, {
      ZELYQ_BUILD_NUMBER: "1",
      ZELYQ_VERSION: "1",
    });
    assert.notEqual(ran.status, 0);
    assert.match(ran.stderr, /no android\/app\/build\.gradle/);
  } finally {
    await fs.rm(none, { recursive: true, force: true });
  }
});

const MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication">
    <meta-data android:name="expo.modules.updates.EXPO_UPDATE_URL" android:value="https://u.expo.dev/x"/>
    </application>
</manifest>
`;

test("Android: expo-updates' channel is written into the manifest once, and replaced next time", async () => {
  const dir = await scratch({ "android/app/src/main/AndroidManifest.xml": MANIFEST });
  try {
    for (const channel of ["preview", "production"]) {
      const ran = node(dir, EXPO_ANDROID_CHANNEL_JS, { ZELYQ_CHANNEL: channel });
      assert.equal(ran.status, 0, ran.stderr);
    }
    const manifest = await fs.readFile(
      path.join(dir, "android/app/src/main/AndroidManifest.xml"),
      "utf8",
    );
    const tags = manifest.match(/UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY/g) ?? [];
    assert.equal(tags.length, 1, manifest);
    assert.match(manifest, /\{&quot;expo-channel-name&quot;:&quot;production&quot;\}/);
    assert.match(manifest, /EXPO_UPDATE_URL/, "the rest of the manifest stays");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Android: the upload key goes into gradle.properties from Vault or credentials.json", async () => {
  const dir = await scratch({
    "android/gradle.properties": "org.gradle.jvmargs=-Xmx2048m\n",
    "keys/upload.jks": "not really a keystore",
    "credentials.json": JSON.stringify({
      android: {
        keystore: {
          keystorePath: "keys/upload.jks",
          keystorePassword: "pa\\ss",
          keyAlias: "upload",
          keyPassword: "kp",
        },
      },
    }),
  });
  try {
    const local = node(dir, EXPO_ANDROID_SIGNING_JS, { ZELYQ_SIGNING: "local" });
    assert.equal(local.status, 0, local.stderr);
    assert.match(local.stdout, /credentials\.json/);
    let props = await fs.readFile(path.join(dir, "android/gradle.properties"), "utf8");
    assert.match(props, /^org\.gradle\.jvmargs=-Xmx2048m$/m, "what was there stays");
    assert.match(props, /android\.injected\.signing\.store\.file=.*upload\.jks/);
    assert.match(
      props,
      /android\.injected\.signing\.store\.password=pa\\\\ss/,
      "a backslash is escaped",
    );
    assert.match(props, /android\.injected\.signing\.key\.alias=upload/);

    await fs.writeFile(path.join(dir, "android/gradle.properties"), "");
    const vault = node(dir, EXPO_ANDROID_SIGNING_JS, {
      ZELYQ_SIGNING: "vault",
      ZELYQ_KS_FILE: path.join(dir, "keys/upload.jks"),
      ZELYQ_KEYSTORE_PASSWORD: "sp",
      ZELYQ_KEY_ALIAS: "release",
      ZELYQ_KEY_PASSWORD: "kp",
    });
    assert.equal(vault.status, 0, vault.stderr);
    props = await fs.readFile(path.join(dir, "android/gradle.properties"), "utf8");
    assert.match(props, /key\.alias=release/);
    assert.doesNotMatch(vault.stdout, /sp|kp/, "no password is printed");

    const missing = node(dir, EXPO_ANDROID_SIGNING_JS, {
      ZELYQ_SIGNING: "vault",
      ZELYQ_KS_FILE: path.join(dir, "nothing.jks"),
    });
    assert.notEqual(missing.status, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("iOS: credentials.json's profile and certificate are handed to the script as files", async () => {
  const dir = await scratch({
    "credentials.json": JSON.stringify({
      ios: {
        provisioningProfilePath: "certs/app.mobileprovision",
        distributionCertificate: { path: "certs/dist.p12", password: "p12-pass" },
      },
    }),
  });
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-keys-"));
  try {
    const ran = node(dir, EXPO_IOS_CREDENTIALS_JS, { KEYDIR: keys });
    assert.equal(ran.status, 0, ran.stderr);
    const profiles = JSON.parse(
      await fs.readFile(path.join(keys, "credentials-profiles.json"), "utf8"),
    ) as Record<string, string>;
    assert.match(profiles[""] ?? "", /app\.mobileprovision$/, "the app's, by no target name");
    assert.match(await fs.readFile(path.join(keys, "p12-0.path"), "utf8"), /dist\.p12$/);
    assert.equal(await fs.readFile(path.join(keys, "p12-0.password"), "utf8"), "p12-pass");
    assert.doesNotMatch(ran.stdout, /p12-pass/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(keys, { recursive: true, force: true });
  }
});

test("iOS: credentials.json with one entry per target gives each its profile, each certificate once", async () => {
  const dir = await scratch({
    "credentials.json": JSON.stringify({
      ios: {
        Shop: {
          provisioningProfilePath: "certs/shop.mobileprovision",
          distributionCertificate: { path: "certs/dist.p12", password: "p12-pass" },
        },
        ShopShare: {
          provisioningProfilePath: "certs/share.mobileprovision",
          distributionCertificate: { path: "certs/dist.p12", password: "p12-pass" },
        },
      },
    }),
  });
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-keys-"));
  try {
    const ran = node(dir, EXPO_IOS_CREDENTIALS_JS, { KEYDIR: keys });
    assert.equal(ran.status, 0, ran.stderr);
    const profiles = JSON.parse(
      await fs.readFile(path.join(keys, "credentials-profiles.json"), "utf8"),
    ) as Record<string, string>;
    assert.deepEqual(Object.keys(profiles), ["Shop", "ShopShare"]);
    assert.match(profiles.ShopShare ?? "", /share\.mobileprovision$/);
    assert.deepEqual(
      (await fs.readdir(keys)).filter((f) => f.startsWith("p12-")).sort(),
      ["p12-0.password", "p12-0.path"],
      "the same certificate is imported once",
    );
    assert.match(ran.stdout, /\(Shop, ShopShare\)/);

    await fs.writeFile(
      path.join(dir, "credentials.json"),
      JSON.stringify({ ios: { Shop: { provisioningProfilePath: "x" } } }),
    );
    const half = node(dir, EXPO_IOS_CREDENTIALS_JS, { KEYDIR: keys });
    assert.equal(half.status, 1);
    assert.match(
      half.stderr,
      /ios\.Shop has no provisioningProfilePath and distributionCertificate/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(keys, { recursive: true, force: true });
  }
});

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

/** One request the snippet made of (the stand-in for) Apple. */
interface AppleCall {
  key: string;
  search: string;
  auth: string;
  body: {
    data: {
      attributes: {
        name: string;
        profileType: string;
        identifier?: string;
        capabilityType?: string;
        settings?: unknown;
      };
      relationships: {
        certificates: { data: unknown[] };
        devices?: { data: unknown[] };
        bundleId?: { data: { id: string } };
      };
    };
  } | null;
}

/**
 * The team's certificate signs: the profile for it is made at Apple with the App Store Connect
 * key. Apple is stood in for (fetch, replaced before the snippet runs); the certificate is a real
 * one, as the keychain hands it over (PEM).
 */
async function profileRun(
  replies: Record<string, { status?: number; body: unknown }>,
  options: { targets?: unknown; type?: string } = {},
) {
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-profile-"));
  if (options.targets)
    await fs.writeFile(path.join(keys, "targets.json"), JSON.stringify(options.targets));
  const made = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      path.join(keys, "cert-key.pem"),
      "-out",
      path.join(keys, "certs.pem"),
      "-subj",
      "/CN=Apple Distribution: Acme Ltd (ABCDE12345)",
      "-days",
      "1",
      "-set_serial",
      "0x0A1B2C",
    ],
    { encoding: "utf8" },
  );
  assert.equal(made.status, 0, made.stderr);
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const p8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const mock = path.join(keys, "apple.mjs");
  await fs.writeFile(
    mock,
    `import fs from "node:fs";
const replies = JSON.parse(process.env.MOCK_REPLIES);
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const key = init.method + " " + u.pathname;
  fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify({ key, search: u.search, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization }) + "\\n");
  const reply = replies[key] ?? { status: 404, body: { errors: [{ detail: "nothing at " + key }] } };
  return new Response(reply.body === null ? null : JSON.stringify(reply.body), { status: reply.status ?? 200 });
};
`,
  );
  const log = path.join(keys, "calls.jsonl");
  const ran = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(mock).href, "-e", IOS_PROFILE_JS],
    {
      env: {
        ...process.env,
        KEYDIR: keys,
        MOCK_LOG: log,
        MOCK_REPLIES: JSON.stringify(replies),
        // As Vault may hold it: base64 of the .p8 file.
        ZELYQ_ASC_KEY: Buffer.from(p8).toString("base64"),
        ZELYQ_KEY_ID: "KEYID12345",
        ZELYQ_ISSUER_ID: "57246542-96fe-1a63-e053-0824d011072a",
        ZELYQ_APP_ID: "com.acme.shop",
        ZELYQ_PROFILE_TYPE: options.type ?? "IOS_APP_ADHOC",
      },
      encoding: "utf8",
    },
  );
  const calls = (await fs.readFile(log, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AppleCall);
  return { keys, ran, calls, p8 };
}

const APPLE = {
  "GET /v1/bundleIds": {
    body: { data: [{ id: "B1", attributes: { identifier: "com.acme.shop" } }] },
  },
  "GET /v1/certificates": {
    body: {
      data: [
        { id: "C1", attributes: { serialNumber: "77", name: "Apple Development: Someone" } },
        {
          id: "C9",
          attributes: {
            serialNumber: "0A1B2C",
            name: "Apple Distribution: Acme Ltd",
            expirationDate: "2027-12-01T00:00:00.000+0000",
          },
        },
      ],
    },
  },
  "GET /v1/devices": { body: { data: [{ id: "D1" }, { id: "D2" }] } },
  "GET /v1/profiles": {
    body: {
      data: [
        { id: "P-old", attributes: { name: "Zelyq com.acme.shop Ad Hoc" } },
        { id: "P-other", attributes: { name: "Zelyq com.acme.shop Ad Hoc (kept)" } },
      ],
    },
  },
  "DELETE /v1/profiles/P-old": { status: 204, body: null },
  "POST /v1/profiles": {
    status: 201,
    body: { data: { attributes: { profileContent: Buffer.from("PROFILE").toString("base64") } } },
  },
};

test("iOS: the team's certificate gets a fresh profile from Apple, made with the key", {
  skip: !hasOpenssl,
}, async () => {
  const { keys, ran, calls } = await profileRun(APPLE);
  try {
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(
      await fs.readFile(path.join(keys, "profile-0.mobileprovision"), "utf8"),
      "PROFILE",
    );
    assert.match(ran.stdout, /For the 2 registered devices\./);
    assert.match(
      ran.stdout,
      /Signing with Apple Distribution: Acme Ltd \(valid until 2027-12-01\)/,
    );

    // Only the profile of the same name is replaced; Apple's serial with a leading zero matches.
    assert.deepEqual(
      calls.filter((call) => call.key.startsWith("DELETE")).map((call) => call.key),
      ["DELETE /v1/profiles/P-old"],
    );
    const created = calls.find((call) => call.key === "POST /v1/profiles")?.body?.data;
    assert.ok(created, "a profile is made");
    assert.equal(created.attributes.profileType, "IOS_APP_ADHOC");
    assert.equal(created.attributes.name, "Zelyq com.acme.shop Ad Hoc");
    assert.deepEqual(created.relationships.certificates.data, [{ type: "certificates", id: "C9" }]);
    assert.equal(created.relationships.devices?.data.length, 2);

    // Every call is signed with a token for this key.
    for (const call of calls) {
      const [head] = call.auth.replace("Bearer ", "").split(".");
      assert.equal(JSON.parse(Buffer.from(head ?? "", "base64url").toString()).kid, "KEYID12345");
    }
  } finally {
    await fs.rm(keys, { recursive: true, force: true });
  }
});

test("iOS: a certificate that is not the team's, or a key Apple refuses, stops with what to do", {
  skip: !hasOpenssl,
}, async () => {
  const other = await profileRun({
    ...APPLE,
    "GET /v1/certificates": { body: { data: [{ id: "C1", attributes: { serialNumber: "77" } }] } },
  });
  try {
    assert.equal(other.ran.status, 1);
    assert.match(other.ran.stderr, /not one of this team/);
    assert.ok(!other.calls.some((call) => call.key === "POST /v1/profiles"), "no profile is made");
  } finally {
    await fs.rm(other.keys, { recursive: true, force: true });
  }
  const refused = await profileRun({ "GET /v1/certificates": { status: 401, body: {} } });
  try {
    assert.equal(refused.ran.status, 1);
    assert.match(refused.ran.stderr, /did not accept the App Store Connect key/);
  } finally {
    await fs.rm(refused.keys, { recursive: true, force: true });
  }
});

test("iOS: every target gets its App ID, its capabilities and its own profile, in-house too", {
  skip: !hasOpenssl,
}, async () => {
  const targets = {
    canEdit: true,
    targets: [
      {
        name: "Shop",
        bundleId: "com.acme.shop",
        kind: "app",
        entitlements: { "aps-environment": "production", "com.apple.developer.healthkit": false },
      },
      {
        name: "ShopShare",
        bundleId: "com.acme.shop.share",
        kind: "appex",
        entitlements: {
          "com.apple.security.application-groups": ["group.com.acme.shop"],
          "com.apple.developer.default-data-protection": "NSFileProtectionComplete",
          "keychain-access-groups": ["$(AppIdentifierPrefix)com.acme.shop"],
        },
      },
    ],
  };
  const { keys, ran, calls } = await profileRun(
    {
      ...APPLE,
      // The extension is not registered yet.
      "POST /v1/bundleIds": { status: 201, body: { data: { id: "B2", attributes: {} } } },
      "GET /v1/bundleIds/B1/bundleIdCapabilities": {
        body: { data: [{ attributes: { capabilityType: "PUSH_NOTIFICATIONS" } }] },
      },
      "GET /v1/bundleIds/B2/bundleIdCapabilities": { body: { data: [] } },
      "POST /v1/bundleIdCapabilities": { status: 201, body: { data: {} } },
    },
    { targets, type: "IOS_APP_INHOUSE" },
  );
  try {
    assert.equal(ran.status, 0, ran.stderr);
    const registered = calls.find((call) => call.key === "POST /v1/bundleIds")?.body?.data;
    assert.equal(registered?.attributes.identifier, "com.acme.shop.share");
    assert.match(ran.stdout, /Registered com\.acme\.shop\.share at Apple\./);

    // Only what is missing is turned on, never anything turned off; false is not asked for.
    const turnedOn = calls
      .filter((call) => call.key === "POST /v1/bundleIdCapabilities")
      .map((call) => ({
        type: call.body?.data.attributes.capabilityType,
        on: call.body?.data.relationships.bundleId?.data.id,
        settings: call.body?.data.attributes.settings,
      }));
    assert.deepEqual(turnedOn, [
      { type: "APP_GROUPS", on: "B2", settings: undefined },
      {
        type: "DATA_PROTECTION",
        on: "B2",
        settings: [
          { key: "DATA_PROTECTION_PERMISSION_LEVEL", options: [{ key: "COMPLETE_PROTECTION" }] },
        ],
      },
    ]);
    assert.ok(!calls.some((call) => call.key === "GET /v1/devices"), "in-house: any device");

    const made = calls
      .filter((call) => call.key === "POST /v1/profiles")
      .map((call) => call.body?.data.attributes);
    assert.deepEqual(made, [
      { name: "Zelyq com.acme.shop In House", profileType: "IOS_APP_INHOUSE" },
      { name: "Zelyq com.acme.shop.share In House", profileType: "IOS_APP_INHOUSE" },
    ]);
    const listed = JSON.parse(await fs.readFile(path.join(keys, "targets.json"), "utf8"));
    assert.deepEqual(
      listed.targets.map((t: { profile: string }) => path.basename(t.profile)),
      ["profile-0.mobileprovision", "profile-1.mobileprovision"],
    );
  } finally {
    await fs.rm(keys, { recursive: true, force: true });
  }
});

test("iOS: the App Store Connect key becomes the file xcodebuild reads, from its text or base64", async () => {
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-asc-"));
  try {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const p8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    for (const given of [p8, Buffer.from(p8).toString("base64")]) {
      const ran = node(keys, IOS_ASC_KEY_JS, {
        KEYDIR: keys,
        ZELYQ_ASC_KEY: given,
        ZELYQ_KEY_ID: "KEYID12345",
      });
      assert.equal(ran.status, 0, ran.stderr);
      assert.equal(await fs.readFile(path.join(keys, "AuthKey_KEYID12345.p8"), "utf8"), p8);
    }
    const wrong = node(keys, IOS_ASC_KEY_JS, { KEYDIR: keys, ZELYQ_ASC_KEY: "not a key" });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /not a \.p8 key/);
  } finally {
    await fs.rm(keys, { recursive: true, force: true });
  }
});

/** A provisioning profile as Apple signs it: binary around a plain plist. */
function mobileprovision(fields: {
  name: string;
  appId: string;
  certificate: Buffer;
  kind: "store" | "adhoc" | "inhouse";
  entitlements?: string;
}): Buffer {
  const devices =
    fields.kind === "adhoc"
      ? "<key>ProvisionedDevices</key><array><string>00008030-001</string></array>"
      : fields.kind === "inhouse"
        ? "<key>ProvisionsAllDevices</key><true/>"
        : "";
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Name</key><string>${fields.name}</string>
  <key>UUID</key><string>UUID-${fields.appId}</string>
  <key>TeamIdentifier</key><array><string>ABCDE12345</string></array>
  <key>DeveloperCertificates</key><array><data>
  ${fields.certificate.toString("base64")}
  </data></array>
  <key>Entitlements</key>
  <dict>
    <key>application-identifier</key><string>ABCDE12345.${fields.appId}</string>
    <key>get-task-allow</key><false/>
    ${fields.entitlements ?? ""}
  </dict>
  ${devices}
  <key>CreationDate</key><date>2026-12-01T00:00:00Z</date>
</dict>
</plist>`;
  return Buffer.concat([Buffer.from([0x30, 0x82, 0x2f]), Buffer.from(plist), Buffer.from([0xa0])]);
}

/**
 * An app folder where Expo's project tools are stood in for: what the snippet sets in the Xcode
 * project is written to pbxproj.jsonl instead.
 */
async function appWithExpoTools(app: { name: string; dependencies: string[] }) {
  const dir = await scratch({
    "node_modules/expo/package.json": JSON.stringify({ name: "expo", version: "54.0.0" }),
    "node_modules/@expo/config-plugins/package.json": JSON.stringify({
      name: "@expo/config-plugins",
      main: "index.js",
    }),
    "node_modules/@expo/config-plugins/index.js": `const fs = require("fs"), path = require("path");
const log = (entry) => fs.appendFileSync(path.join(process.cwd(), "pbxproj.jsonl"), JSON.stringify(entry) + "\\n");
const app = ${JSON.stringify(app)};
exports.IOSConfig = {
  Target: {
    findApplicationTargetWithDependenciesAsync: async (root, scheme) => {
      log({ scheme });
      return { name: app.name, signable: true, dependencies: app.dependencies.map((name) => ({ name, signable: true })) };
    },
    findNativeTargetByName: (project, name) => ["id-" + name, { name, buildConfigurationList: "list-" + name }],
  },
  XcodeUtils: {
    getPbxproj: () => ({ filepath: path.join(process.cwd(), "project.pbxproj"), writeSync: () => "" }),
    getBuildConfigurationsForListId: (project, list) => {
      const settings = new Proxy({}, { set: (o, key, value) => { log({ list, key, value }); return true; } });
      return [["c1", { name: "Release", buildSettings: settings }], ["c2", { name: "Debug", buildSettings: {} }]];
    },
  },
  ProvisioningProfile: {
    setProvisioningProfileForPbxproj: (root, options) => log({ profile: options }),
  },
};
`,
  });
  return dir;
}

async function pbxprojLog(dir: string) {
  return (await fs.readFile(path.join(dir, "pbxproj.jsonl"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("iOS: each target signs with its own profile and the certificate it names, set in the project", async () => {
  const certificate = Buffer.from("the team's certificate, DER");
  const identity = createHash("sha1").update(certificate).digest("hex").toUpperCase();
  const dir = await appWithExpoTools({ name: "Shop", dependencies: ["ShopShare"] });
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-apply-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-home-"));
  const groups =
    "<key>com.apple.security.application-groups</key><array><string>group.com.acme.shop</string></array>";
  const share = {
    name: "ShopShare",
    bundleId: "com.acme.shop.share",
    kind: "appex",
    entitlements: { "com.apple.security.application-groups": ["group.com.acme.shop"] },
  };
  const app = { name: "Shop", bundleId: "com.acme.shop", kind: "app", entitlements: {} };
  const apply = async (
    targets: unknown[],
    profiles: Record<string, Buffer>,
    env: Record<string, string> = {},
  ) => {
    await fs.rm(path.join(dir, "pbxproj.jsonl"), { force: true });
    await fs.writeFile(path.join(keys, "targets.json"), JSON.stringify({ canEdit: true, targets }));
    return spawnSync(process.execPath, ["-e", IOS_TARGETS_JS, "apply"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        KEYDIR: keys,
        IDENTITIES: `${identity} 0000000000000000000000000000000000000000`,
        ZELYQ_METHOD: "app-store-connect",
        ZELYQ_GIVEN_PROFILES: JSON.stringify(
          Object.fromEntries(Object.entries(profiles).map(([k, v]) => [k, v.toString("base64")])),
        ),
        ...env,
      },
    });
  };
  try {
    const good = await apply([app, share], {
      "com.acme.shop": mobileprovision({
        name: "Shop",
        appId: "com.acme.shop",
        certificate,
        kind: "store",
      }),
      "com.acme.shop.share": mobileprovision({
        name: "Shop Share",
        appId: "com.acme.shop.share",
        certificate,
        kind: "store",
        entitlements: groups,
      }),
    });
    assert.equal(good.status, 0, good.stderr);
    const set = (await pbxprojLog(dir)).map((entry) => entry.profile);
    assert.deepEqual(set, [
      {
        targetName: "Shop",
        profileName: "UUID-com.acme.shop",
        appleTeamId: "ABCDE12345",
        buildConfiguration: "Release",
        codeSignIdentity: identity,
      },
      {
        targetName: "ShopShare",
        profileName: "UUID-com.acme.shop.share",
        appleTeamId: "ABCDE12345",
        buildConfiguration: "Release",
        codeSignIdentity: identity,
      },
    ]);
    assert.equal(
      await fs.readFile(path.join(keys, "export-profiles.xml"), "utf8"),
      "<key>com.acme.shop</key><string>UUID-com.acme.shop</string><key>com.acme.shop.share</key><string>UUID-com.acme.shop.share</string>",
    );
    assert.equal(await fs.readFile(path.join(keys, "team"), "utf8"), "ABCDE12345");
    await fs.stat(
      path.join(
        home,
        "Library/MobileDevice/Provisioning Profiles/UUID-com.acme.shop.share.mobileprovision",
      ),
    );
    await assert.rejects(fs.stat(path.join(keys, "global")), "set target by target, not for all");

    // Everything that does not fit is said at once, with what to do, before the long build.
    const bad = await apply([app, share], {
      "com.acme.shop": mobileprovision({
        name: "Shop",
        appId: "com.acme.shop",
        certificate,
        kind: "adhoc",
      }),
      "com.acme.shop.share": mobileprovision({
        name: "Shop Share",
        appId: "com.acme.shop.share",
        certificate: Buffer.from("another certificate"),
        kind: "store",
      }),
      "com.acme.other": mobileprovision({
        name: "Other",
        appId: "com.acme.other",
        certificate,
        kind: "store",
      }),
    });
    assert.equal(bad.status, 1);
    assert.match(
      bad.stderr,
      /provisioning-profiles has one for com\.acme\.other, which this app does not build/,
    );
    assert.match(
      bad.stderr,
      /Shop \(com\.acme\.shop\): its profile \("Shop"\) is an ad hoc or development one; a store build needs an App Store profile/,
    );
    assert.match(
      bad.stderr,
      /ShopShare \(com\.acme\.shop\.share\): its profile \("Shop Share"\) was made for another certificate/,
    );
    assert.match(
      bad.stderr,
      /ShopShare \(com\.acme\.shop\.share\) uses group\.com\.acme\.shop, which its profile does not allow\. At developer\.apple\.com, under Identifiers, open com\.acme\.shop\.share, and assign group\.com\.acme\.shop in App Groups/,
    );
    assert.deepEqual(await pbxprojLog(dir), [], "nothing is set when the build cannot be signed");

    const missing = await apply([app, share], {
      "com.acme.shop": mobileprovision({
        name: "Shop",
        appId: "com.acme.shop",
        certificate,
        kind: "store",
      }),
    });
    assert.equal(missing.status, 1);
    assert.match(
      missing.stderr,
      /provisioning-profiles has none for ShopShare \(com\.acme\.shop\.share\): add com\.acme\.shop\.share: vault:\/\/NAME/,
    );

    // In-house: the build is for any device, so the profile must be an in-house one.
    const inHouse = await apply(
      [app],
      {
        "com.acme.shop": mobileprovision({
          name: "Shop",
          appId: "com.acme.shop",
          certificate,
          kind: "adhoc",
        }),
      },
      { ZELYQ_METHOD: "enterprise" },
    );
    assert.equal(inHouse.status, 1);
    assert.match(inHouse.stderr, /is not an in-house one/);
  } finally {
    for (const d of [dir, keys, home]) await fs.rm(d, { recursive: true, force: true });
  }
});

test("iOS: without Expo's project tools, one target is signed for the whole build; more say why not", async () => {
  const certificate = Buffer.from("the team's certificate, DER");
  const identity = createHash("sha1").update(certificate).digest("hex").toUpperCase();
  const dir = await scratch({ "package.json": "{}" });
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-apply-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-home-"));
  const run = async (targets: unknown[]) => {
    await fs.writeFile(
      path.join(keys, "targets.json"),
      JSON.stringify({ canEdit: false, targets }),
    );
    return spawnSync(process.execPath, ["-e", IOS_TARGETS_JS, "apply"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        KEYDIR: keys,
        IDENTITIES: identity,
        ZELYQ_METHOD: "release-testing",
        ZELYQ_GIVEN_PROFILES: JSON.stringify({
          "com.acme.shop": mobileprovision({
            name: "Shop",
            appId: "com.acme.shop",
            certificate,
            kind: "adhoc",
          }).toString("base64"),
          "com.acme.shop.share": mobileprovision({
            name: "Share",
            appId: "com.acme.shop.share",
            certificate,
            kind: "adhoc",
          }).toString("base64"),
        }),
      },
    });
  };
  try {
    const app = { name: "Shop", bundleId: "com.acme.shop", kind: "app", entitlements: {} };
    const share = {
      name: "ShopShare",
      bundleId: "com.acme.shop.share",
      kind: "appex",
      entitlements: {},
    };
    // A profile for a target this build does not have is a mistake, said as one.
    const one = await run([app]);
    assert.equal(one.status, 1);
    assert.match(one.stderr, /one for com\.acme\.shop\.share, which this app does not build/);
    const two = await run([app, share]);
    assert.equal(two.status, 1);
    assert.match(two.stderr, /2 targets to sign.*@expo\/config-plugins/);

    await fs.writeFile(
      path.join(keys, "targets.json"),
      JSON.stringify({ canEdit: false, targets: [app] }),
    );
    const single = spawnSync(process.execPath, ["-e", IOS_TARGETS_JS, "apply"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        KEYDIR: keys,
        IDENTITIES: identity,
        ZELYQ_METHOD: "release-testing",
        ZELYQ_GIVEN_PROFILES: JSON.stringify({
          "com.acme.shop": mobileprovision({
            name: "Shop",
            appId: "com.acme.shop",
            certificate,
            kind: "adhoc",
          }).toString("base64"),
        }),
      },
    });
    assert.equal(single.status, 0, single.stderr);
    assert.equal(
      await fs.readFile(path.join(keys, "global"), "utf8"),
      `UUID-com.acme.shop ${identity}\n`,
    );
  } finally {
    for (const d of [dir, keys, home]) await fs.rm(d, { recursive: true, force: true });
  }
});

/**
 * Stand-ins for xcodebuild and plutil on the Mac: build settings as Xcode prints them, and plists
 * read and written as files. Each call is logged to tools.log.
 */
async function macTools(settings: Record<string, Record<string, string>>) {
  const bin = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-bin-"));
  const log = path.join(bin, "tools.log");
  const answer = Object.entries(settings).map(([target, buildSettings]) => ({
    action: "build",
    target,
    buildSettings,
  }));
  await fs.writeFile(path.join(bin, "answer.json"), JSON.stringify(answer));
  await fs.writeFile(
    path.join(bin, "xcodebuild"),
    `#!/bin/sh\necho "xcodebuild $*" >> "${log}"\necho "warning: on stdout before the JSON"\ncat "${path.join(bin, "answer.json")}"\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(bin, "plutil"),
    `#!/bin/sh\necho "plutil $*" >> "${log}"\nif [ "$1" = -convert ]; then cat "$5"; fi\n`,
    { mode: 0o755 },
  );
  return { bin, log };
}

test("iOS: the targets are read as Xcode resolves them, renamed with bundle-id, versioned alike", {
  skip: !hasBash,
}, async () => {
  const dir = await appWithExpoTools({ name: "Shop", dependencies: ["ShopShare", "ShopKit"] });
  await fs.mkdir(path.join(dir, "ios/Shop.xcodeproj"), { recursive: true });
  await fs.mkdir(path.join(dir, "ios/Pods.xcodeproj"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "ios/ShopShare.entitlements"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>com.apple.security.application-groups</key><array><string>group.$(PRODUCT_BUNDLE_IDENTIFIER)</string></array>
<key>com.apple.developer.icloud-container-identifiers</key><array><string>iCloud.$(CFBundleIdentifier)</string></array>
</dict></plist>`,
  );
  const ios = path.join(dir, "ios");
  const { bin, log } = await macTools({
    Shop: {
      WRAPPER_EXTENSION: "app",
      PRODUCT_BUNDLE_IDENTIFIER: "com.acme.shop",
      SRCROOT: ios,
      INFOPLIST_FILE: "Shop/Info.plist",
    },
    ShopShare: {
      WRAPPER_EXTENSION: "appex",
      PRODUCT_BUNDLE_IDENTIFIER: "com.acme.shop.share",
      SRCROOT: ios,
      CODE_SIGN_ENTITLEMENTS: "ShopShare.entitlements",
      INFOPLIST_FILE: "ShopShare/Info.plist",
    },
    // A framework it links: nothing to sign on its own.
    ShopKit: {
      WRAPPER_EXTENSION: "framework",
      PRODUCT_BUNDLE_IDENTIFIER: "com.acme.kit",
      SRCROOT: ios,
    },
  });
  await fs.mkdir(path.join(ios, "Shop"), { recursive: true });
  await fs.mkdir(path.join(ios, "ShopShare"), { recursive: true });
  await fs.writeFile(path.join(ios, "Shop/Info.plist"), "<plist/>");
  await fs.writeFile(path.join(ios, "ShopShare/Info.plist"), "<plist/>");
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-find-"));
  try {
    const ran = spawnSync(process.execPath, ["-e", IOS_TARGETS_JS, "find"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        KEYDIR: keys,
        SCHEME: "Shop",
        ZELYQ_CONFIGURATION: "Release",
        ZELYQ_BUNDLE_ID: "com.acme.store",
        ZELYQ_VERSION: "2.1.0",
        ZELYQ_BUILD_NUMBER: "42",
      },
    });
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(
      ran.stdout,
      /To sign, 2 targets: Shop \(com\.acme\.store\); ShopShare \(com\.acme\.store\.share\), an extension\./,
    );
    const found = JSON.parse(await fs.readFile(path.join(keys, "targets.json"), "utf8"));
    assert.equal(found.canEdit, true);
    assert.deepEqual(found.targets, [
      { name: "Shop", bundleId: "com.acme.store", kind: "app", entitlements: {} },
      {
        name: "ShopShare",
        bundleId: "com.acme.store.share",
        kind: "appex",
        entitlements: {
          "com.apple.security.application-groups": ["group.com.acme.store.share"],
          "com.apple.developer.icloud-container-identifiers": ["iCloud.com.acme.store.share"],
        },
      },
    ]);
    const tools = await fs.readFile(log, "utf8");
    assert.match(
      tools,
      /xcodebuild -project ios\/Shop\.xcodeproj -target Shop -target ShopShare -target ShopKit -configuration Release -showBuildSettings -json/,
    );
    assert.match(tools, /plutil -replace CFBundleVersion -string 42 .*ShopShare\/Info\.plist/);
    assert.match(
      tools,
      /plutil -replace CFBundleShortVersionString -string 2\.1\.0 .*Shop\/Info\.plist/,
    );

    // The ids and versions are set target by target, in the run's copy of the project.
    const set = (await pbxprojLog(dir)).filter((entry) => entry.list === "list-ShopShare");
    assert.deepEqual(
      set.map((entry) => [entry.key, entry.value]),
      [
        ["PRODUCT_BUNDLE_IDENTIFIER", '"com.acme.store.share"'],
        ["MARKETING_VERSION", '"2.1.0"'],
        ["CURRENT_PROJECT_VERSION", '"42"'],
      ],
    );
    await assert.rejects(fs.stat(path.join(keys, "bundle-id-everywhere")));
  } finally {
    for (const d of [dir, keys, bin]) await fs.rm(d, { recursive: true, force: true });
  }
});

test("iOS: where Xcode signs, a project that cannot be read builds as before", {
  skip: !hasBash,
}, async () => {
  const dir = await scratch({ "package.json": "{}" });
  const { bin } = await macTools({});
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-find-"));
  try {
    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      KEYDIR: keys,
      SCHEME: "Shop",
      ZELYQ_XFLAG: "-workspace",
      ZELYQ_XPATH: "ios/Shop.xcworkspace",
      ZELYQ_BUNDLE_ID: "com.acme.store",
    };
    const soft = spawnSync(process.execPath, ["-e", IOS_TARGETS_JS, "find"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, ZELYQ_FIND_SOFT: "1" },
    });
    assert.equal(soft.status, 0, soft.stderr);
    assert.match(soft.stdout, /Note: the targets could not be read .*builds no app/);
    assert.equal(
      await fs.readFile(path.join(keys, "bundle-id-everywhere"), "utf8"),
      "com.acme.store",
    );

    const hard = spawnSync(process.execPath, ["-e", IOS_TARGETS_JS, "find"], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.equal(hard.status, 1);
    assert.match(hard.stderr, /The scheme Shop builds no app/);
  } finally {
    for (const d of [dir, keys, bin]) await fs.rm(d, { recursive: true, force: true });
  }
});

test("the fingerprint without @expo/fingerprint: the same files give the same hash", async () => {
  const one = await scratch({ "package.json": '{"name":"a"}', "app.json": '{"expo":{}}' });
  const two = await scratch({ "package.json": '{"name":"a"}', "app.json": '{"expo":{}}' });
  const other = await scratch({ "package.json": '{"name":"b"}', "app.json": '{"expo":{}}' });
  try {
    const hash = (dir: string) =>
      node(dir, EXPO_FINGERPRINT_JS, { ZELYQ_PLATFORM: "android" }).stdout.trim();
    assert.match(hash(one), /^[0-9a-f]{40}$/);
    assert.equal(hash(one), hash(two));
    assert.notEqual(hash(one), hash(other));
  } finally {
    for (const dir of [one, two, other]) await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the build scripts are valid shell", { skip: !hasBash }, () => {
  for (const [name, script] of [
    ["prepare", expoPrepareScript()],
    ["android", androidExpoScript()],
    ["ios", iosExpoScript()],
  ] as const) {
    const checked = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    assert.equal(checked.status, 0, `${name}: ${checked.stderr}`);
    const posix = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
    assert.equal(posix.status, 0, `${name} (sh): ${posix.stderr}`);
  }
});

test("iOS: the clean-up after a build never fails it, and always removes the certificate", {
  skip: !hasBash,
}, async () => {
  const trap = iosExpoScript()
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("trap ") && line.includes("OLD_DEFAULT"));
  assert.ok(trap, "the iOS script has its clean-up");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-ios-trap-"));
  // The Mac's old default keychain exists but cannot be set back, and every "security" fails.
  const oldDefault = path.join(dir, "old.keychain-db");
  await fs.writeFile(oldDefault, "");
  for (const [work, status] of [
    ["true", 0],
    ["exit 3", 3],
  ] as const) {
    const keydir = await fs.mkdtemp(path.join(dir, "keys-"));
    await fs.writeFile(path.join(keydir, "team.p12"), "certificate");
    const dd = await fs.mkdtemp(path.join(dir, "dd-"));
    const run = spawnSync(
      "bash",
      ["-c", `set -euo pipefail\nsecurity() { return 1; }\n${trap}\n${work}`],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          OLD_LIST: "",
          OLD_DEFAULT: oldDefault,
          ZELYQ_SIGNING: "certificate",
          KC: path.join(keydir, "signing.keychain-db"),
          KEYDIR: keydir,
          DD: dd,
        },
      },
    );
    assert.equal(run.status, status, `the build's own result stands (${work}): ${run.stderr}`);
    await assert.rejects(fs.stat(keydir), "the certificate's folder is removed");
    await assert.rejects(fs.stat(dd));
  }
  await fs.rm(dir, { recursive: true, force: true });
});

test("a run with an Android build gets the Android image; other runs, and iOS, do not", () => {
  const file = (steps: string) => {
    const parsed = parsePipelineFile(
      `name: x\nruns-on: local\nstages:\n  - name: One\n    steps:\n      - run: echo one\n  - name: Two\n    steps:\n${steps}`,
    );
    assert.ok(parsed.ok && parsed.file, JSON.stringify(parsed.issues));
    if (!parsed.ok || !parsed.file) throw new Error("unreachable");
    return parsed.file;
  };
  const android = file("      - expo-build: {platform: android, profile: preview}\n");
  assert.equal(buildsAndroid(android, null), true);
  assert.equal(buildsAndroid(android, 1), true, "the stage with the build, on its own machine");
  assert.equal(buildsAndroid(android, 0), false, "another stage on its own machine");
  assert.equal(buildsAndroid(file("      - run: echo two\n"), null), false);
  assert.equal(
    buildsAndroid(file("      - expo-build: {platform: ios, profile: preview}\n"), null),
    false,
  );
});

test("the Android image Zelyq builds is the Dockerfile people read", async () => {
  const file = await fs.readFile(
    path.join(import.meta.dirname, "../../../docker/android-build.Dockerfile"),
    "utf8",
  );
  const body = file.slice(file.indexOf("FROM "));
  assert.equal(body, ANDROID_BUILD_DOCKERFILE);
  assert.match(
    file,
    new RegExp(`docker build -t ${ANDROID_BUILD_IMAGE.replace(/[.:]/g, "\\$&")} `),
  );
});
