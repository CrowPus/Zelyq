import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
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
