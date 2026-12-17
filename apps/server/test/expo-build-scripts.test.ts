import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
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
  IOS_PROFILE_JS,
  iosExpoScript,
  PROFILE_PLIST_JS,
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
    assert.match(
      await fs.readFile(path.join(keys, "profile.path"), "utf8"),
      /app\.mobileprovision$/,
    );
    assert.match(await fs.readFile(path.join(keys, "p12.path"), "utf8"), /dist\.p12$/);
    assert.equal(await fs.readFile(path.join(keys, "p12.password"), "utf8"), "p12-pass");
    assert.doesNotMatch(ran.stdout, /p12-pass/);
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
      attributes: { name: string; profileType: string };
      relationships: {
        certificates: { data: unknown[] };
        devices?: { data: unknown[] };
      };
    };
  } | null;
}

/**
 * The team's certificate signs: the profile for it is made at Apple with the App Store Connect
 * key. Apple is stood in for (fetch, replaced before the snippet runs); the certificate is a real
 * one, as the keychain hands it over (PEM).
 */
async function profileRun(replies: Record<string, { status?: number; body: unknown }>) {
  const keys = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-profile-"));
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
        ZELYQ_PROFILE_TYPE: "IOS_APP_ADHOC",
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
  const { keys, ran, calls, p8 } = await profileRun(APPLE);
  try {
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(await fs.readFile(path.join(keys, "profile.mobileprovision"), "utf8"), "PROFILE");
    // The key, as the file xcodebuild reads for the upload.
    assert.equal(await fs.readFile(path.join(keys, "AuthKey_KEYID12345.p8"), "utf8"), p8);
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
  const refused = await profileRun({ "GET /v1/bundleIds": { status: 401, body: {} } });
  try {
    assert.equal(refused.ran.status, 1);
    assert.match(refused.ran.stderr, /did not accept the App Store Connect key/);
  } finally {
    await fs.rm(refused.keys, { recursive: true, force: true });
  }
});

test("iOS: a profile's plist is read out of its signed envelope, with no keychain", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-plist-"));
  try {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>UUID</key><string>1F2E-3D4C</string><key>TeamIdentifier</key><array><string>ABCDE12345</string></array></dict></plist>`;
    // As Apple signs it: binary before and after the plain plist.
    await fs.writeFile(
      path.join(dir, "app.mobileprovision"),
      Buffer.concat([
        Buffer.from([0x30, 0x82, 0x2f, 0x00, 0xff]),
        Buffer.from(plist),
        Buffer.from([0xa0, 0x82, 0x00]),
      ]),
    );
    const read = spawnSync(
      process.execPath,
      ["-e", PROFILE_PLIST_JS, path.join(dir, "app.mobileprovision"), path.join(dir, "out.plist")],
      { encoding: "utf8" },
    );
    assert.equal(read.status, 0, read.stderr);
    assert.equal(await fs.readFile(path.join(dir, "out.plist"), "utf8"), plist);

    await fs.writeFile(path.join(dir, "not.mobileprovision"), "nothing here");
    const refused = spawnSync(
      process.execPath,
      ["-e", PROFILE_PLIST_JS, path.join(dir, "not.mobileprovision"), path.join(dir, "x.plist")],
      { encoding: "utf8" },
    );
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /is not a provisioning profile/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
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
