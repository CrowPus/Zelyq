import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, test } from "node:test";
import { parsePipelineFile } from "@zelyq/core";
import {
  runStepKind,
  type StepContext,
  type StoreBuildNote,
  type StoreBuildSent,
} from "../src/services/pipelines/steps.js";

/**
 * An Android expo-build that sends its .aab to Google Play, the whole way: eas.json read from
 * the machine, the build (its script is not run here), the .aab read back onto the server, and
 * Google's API, answered by a fake.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ACCOUNT = JSON.stringify({
  type: "service_account",
  client_email: "ci@acme-shop.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});
const EAS = JSON.stringify({
  build: {
    production: { android: { buildType: "app-bundle" } },
    preview: { distribution: "internal" },
  },
  submit: { production: { android: { track: "beta", releaseStatus: "completed" } } },
});
const CONFIG = JSON.stringify({
  name: "Shop",
  slug: "shop",
  version: "1.2.0",
  android: { package: "com.acme.shop" },
});
const AAB = Buffer.from("a signed app bundle");
const API = "https://androidpublisher.googleapis.com";

type Call = { method: string; url: string; body: unknown };

function fakeGoogle(answer404 = false) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    let body: unknown = init?.body;
    if (typeof body === "string" && body.startsWith("{")) body = JSON.parse(body);
    calls.push({ method, url, body });
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url === "https://oauth2.googleapis.com/token")
      return json({ access_token: "T", expires_in: 3600 });
    if (answer404) return json({ error: { message: "Package not found: com.acme.shop." } }, 404);
    if (url.includes("/bundles")) return json({ versionCode: 96 });
    if (method === "POST" && url.endsWith("/edits")) return json({ id: "E1" });
    return json({});
  }) as typeof fetch;
  return calls;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function run(extra: string, secrets: Record<string, string>) {
  const parsed = parsePipelineFile(
    `name: Shop\nruns-on: build-01\nsource: {app: Shop}\nstages:\n  - name: Build\n    steps:\n      - expo-build:\n          platform: android\n          build-number: 96\n          keystore: vault://KS\n          keystore-password: vault://KS_PASSWORD\n          key-password: vault://KEY_PASSWORD\n${extra}`,
  );
  assert.ok(parsed.ok && parsed.file, JSON.stringify(!parsed.ok && parsed.issues));
  if (!parsed.ok || !parsed.file) throw new Error("unreachable");
  const step = parsed.file.stages[0]?.steps[0];
  if (!step) throw new Error("unreachable");
  const log: string[] = [];
  const scripts: string[] = [];
  const read: string[] = [];
  const notes: (StoreBuildNote & { sent: StoreBuildSent | null })[] = [];
  const context = {
    run: { id: "run_1", teamId: "team_1" },
    file: parsed.file,
    step,
    stepId: "step_1",
    machine: {
      kind: "ssh",
      os: "linux",
      workspace: "/w",
      shells: ["bash", "sh"],
      zelyqDir: "/z",
      close: async () => undefined,
      exec: async (command: string, options?: { onStdout?: (chunk: Buffer) => void }) => {
        read.push(command);
        if (command.includes("/w/expo-build/android/shop-1.2.0-96.aab")) {
          options?.onStdout?.(AAB);
          return { code: 0 };
        }
        return { code: 1 };
      },
    },
    shell: "bash",
    dir: "/w",
    env: {},
    state: { path: [], env: {}, outputs: {}, services: {}, post: [] },
    secrets: new Map(
      Object.entries({ KS: "a2V5", KS_PASSWORD: "p", KEY_PASSWORD: "p", ...secrets }),
    ),
    system: (text: string) => log.push(text),
    exec: async (command: string) => {
      const files: Record<string, string> = {
        "'eas.json'": EAS,
        "'.zelyq-expo/config.json'": CONFIG,
        "'.zelyq-expo/fingerprint.txt'": "",
      };
      const file = Object.keys(files).find((name) => command.endsWith(`cat ${name}`));
      return file
        ? { code: 0, ended: null, stdout: files[file] }
        : { code: 1, ended: null, stdout: "" };
    },
    script: async (commands: string) => {
      scripts.push(commands);
      return { code: 0, ended: null, stdout: "" };
    },
    line: () => undefined,
    signal: new AbortController().signal,
    count: async (_key: string, decide: (stored: number | null) => { result: unknown }) =>
      decide(null).result,
    storeBuild: async (build: StoreBuildNote) => {
      notes.push({ ...build, sent: null });
      return `psb_${notes.length}`;
    },
    storeBuildSent: async (id: string, sent: StoreBuildSent) => {
      const note = notes[Number(id.slice(4)) - 1];
      if (note) note.sent = sent;
    },
  } as unknown as StepContext;
  const result = await runStepKind(context);
  return { result, log, scripts, read, notes };
}

test("the built .aab goes to the track eas.json's submit profile names, and the log says where", async () => {
  const calls = fakeGoogle();
  const { result, log, read, notes } = await run(
    "          service-account: vault://GOOGLE_PLAY_SERVICE_ACCOUNT\n",
    { GOOGLE_PLAY_SERVICE_ACCOUNT: ACCOUNT },
  );
  assert.equal(result.code, 0, log.join("\n"));
  assert.ok(
    log.some((line) => /Once built, it goes to Google Play: Open testing, released/.test(line)),
  );
  assert.ok(
    log.some((line) => line === "Version code 96 is on Google Play: Open testing, released."),
  );
  assert.ok(read.some((command) => command === "cat '/w/expo-build/android/shop-1.2.0-96.aab'"));
  const upload = calls.find((call) => call.url.includes("/upload/"));
  assert.equal(
    upload?.url.split("?")[0],
    `${API}/upload/androidpublisher/v3/applications/com.acme.shop/edits/E1/bundles`,
  );
  const track = calls.find((call) => call.url.endsWith("/tracks/beta"));
  assert.deepEqual(track?.body, {
    track: "beta",
    releases: [{ name: "1.2.0 (96)", versionCodes: ["96"], status: "completed" }],
  });
  assert.ok(calls.some((call) => call.url.endsWith("/edits/E1:commit")));
  // The account's key never reaches the machine.
  assert.ok(!read.some((command) => command.includes("PRIVATE KEY")));
  // Noted with the run as sent by the pipeline: the run's page offers no Submit.
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.file, "shop-1.2.0-96.aab");
  assert.equal(notes[0]?.appId, "com.acme.shop");
  assert.equal(notes[0]?.keyName, "GOOGLE_PLAY_SERVICE_ACCOUNT");
  assert.deepEqual(notes[0]?.sent, { track: "beta", versionCode: 96, draft: false });
});

test("the step's track wins over eas.json; upload: false only builds", async () => {
  const calls = fakeGoogle();
  const beta = await run(
    "          service-account: vault://GOOGLE_PLAY_SERVICE_ACCOUNT\n          track: internal\n",
    { GOOGLE_PLAY_SERVICE_ACCOUNT: ACCOUNT },
  );
  assert.equal(beta.result.code, 0);
  assert.ok(calls.some((call) => call.url.endsWith("/tracks/internal")));

  calls.length = 0;
  const kept = await run(
    "          service-account: vault://GOOGLE_PLAY_SERVICE_ACCOUNT\n          upload: false\n",
    { GOOGLE_PLAY_SERVICE_ACCOUNT: ACCOUNT },
  );
  assert.equal(kept.result.code, 0);
  assert.equal(calls.length, 0, "nothing is sent");
  // Noted, not sent: the run's page offers Submit, to eas.json's track.
  assert.equal(kept.notes.length, 1);
  assert.equal(kept.notes[0]?.sent, null);
  assert.equal(kept.notes[0]?.plan.track, "beta");
  assert.ok(kept.log.some((line) => /press Submit/.test(line)));
});

test("what Google Play cannot take stops before the build; a refusal says what to do", async () => {
  fakeGoogle();
  const internal = await run(
    "          profile: preview\n          service-account: vault://GOOGLE_PLAY_SERVICE_ACCOUNT\n",
    { GOOGLE_PLAY_SERVICE_ACCOUNT: ACCOUNT },
  );
  assert.equal(internal.result.code, 1);
  assert.equal(internal.scripts.length, 0, "no build was started");
  assert.ok(
    internal.log.some((line) => /Google Play takes store builds as an app bundle/.test(line)),
  );

  const noKey = await run("          service-account: vault://GOOGLE_PLAY_SERVICE_ACCOUNT\n", {
    GOOGLE_PLAY_SERVICE_ACCOUNT: "not json",
  });
  assert.equal(noKey.result.code, 1);
  assert.equal(noKey.scripts.length, 0);
  assert.ok(noKey.log.some((line) => /not the service account's JSON/.test(line)));

  fakeGoogle(true);
  const unknown = await run("          service-account: vault://GOOGLE_PLAY_SERVICE_ACCOUNT\n", {
    GOOGLE_PLAY_SERVICE_ACCOUNT: ACCOUNT,
  });
  assert.equal(unknown.result.code, 1);
  assert.ok(
    unknown.log.some((line) => /first \.aab by hand/.test(line)),
    unknown.log.join("\n"),
  );
});
