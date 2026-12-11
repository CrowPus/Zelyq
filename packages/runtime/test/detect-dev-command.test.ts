import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { detectDevCommand } from "../src/local.js";

const root = path.join(os.tmpdir(), `zelyq-detect-dev-${Date.now()}`);
after(() => fs.rm(root, { recursive: true, force: true }));

async function withManifest(manifest: unknown): Promise<string> {
  const dir = path.join(root, `p${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify(manifest));
  return dir;
}

test("vite is unchanged — port, host, strictPort", async () => {
  const dir = await withManifest({ scripts: { dev: "vite" }, devDependencies: { vite: "^6" } });
  assert.equal(
    await detectDevCommand(dir, 5000, "127.0.0.1"),
    "npm run dev -- --port 5000 --host 127.0.0.1 --strictPort",
  );
});

test("next is unchanged — port, hostname", async () => {
  const dir = await withManifest({ scripts: { dev: "next dev" }, dependencies: { next: "15" } });
  assert.equal(
    await detectDevCommand(dir, 5000, "0.0.0.0"),
    "npm run dev -- --port 5000 --hostname 0.0.0.0",
  );
});

test("066: expo in dependencies → npm run dev -- --port <n>, no host/strictPort flags", async () => {
  const dir = await withManifest({
    scripts: { dev: "cross-env EXPO_NO_TELEMETRY=1 expo start --web" },
    dependencies: { expo: "~52.0.0", "expo-router": "~4.0.0" },
  });
  assert.equal(await detectDevCommand(dir, 4321, "0.0.0.0"), "npm run dev -- --port 4321");
});

test("an expo script that sets CI=1 runs without it, so edits show without a restart", async () => {
  // CI=1 is Metro's "reloads are disabled": the Expo starter carried it, and apps made from it
  // still do.
  const dir = await withManifest({
    scripts: { dev: "cross-env CI=1 EXPO_NO_TELEMETRY=1 DOTSLASH_CACHE=x expo start --web" },
    dependencies: { expo: "~57.0.0" },
  });
  assert.equal(
    await detectDevCommand(dir, 4321, "0.0.0.0"),
    "npx --no-install cross-env EXPO_NO_TELEMETRY=1 DOTSLASH_CACHE=x expo start --web --port 4321",
  );
});

test("the Expo starter's own preview script does not switch watching off", async () => {
  const template = JSON.parse(
    await fs.readFile(
      path.join(import.meta.dirname, "../../../templates/expo-react-native/package.json"),
      "utf8",
    ),
  ) as { scripts: Record<string, string> };
  assert.doesNotMatch(template.scripts.dev ?? "", /\bCI=/);
  assert.doesNotMatch(template.scripts.start ?? "", /\bCI=/);
});

test("066: expo named only in the dev script still detects", async () => {
  const dir = await withManifest({ scripts: { dev: "expo start --web" } });
  assert.equal(await detectDevCommand(dir, 4321, "0.0.0.0"), "npm run dev -- --port 4321");
});

test("066: expo does not shadow vite when both somehow appear (vite wins, unchanged order)", async () => {
  const dir = await withManifest({
    scripts: { dev: "vite" },
    devDependencies: { vite: "^6", expo: "~52" },
  });
  assert.match(await detectDevCommand(dir, 5000, "127.0.0.1"), /--strictPort$/);
});

test("an unrecognised dev server: bare npm run dev, PORT/HOST left to the env", async () => {
  const dir = await withManifest({ scripts: { dev: "node server.js" } });
  assert.equal(await detectDevCommand(dir, 5000, "127.0.0.1"), "npm run dev");
});

test("a preview's dev server runs without CI, and opens no browser", async () => {
  const { previewCommandEnv } = await import("../src/container.js");
  const env = previewCommandEnv({ CI: "1", NO_COLOR: "1", PATH: "/bin" });
  assert.equal(env.CI, undefined);
  assert.equal(env.BROWSER, "none");
  assert.equal(env.NO_COLOR, "1");
});

test("Next.js is told not to report on a person's project", async () => {
  const { agentCommandEnv } = await import("../src/local.js");
  const { previewCommandEnv } = await import("../src/container.js");
  assert.equal(agentCommandEnv().NEXT_TELEMETRY_DISABLED, "1");
  assert.equal(previewCommandEnv(agentCommandEnv()).NEXT_TELEMETRY_DISABLED, "1");
});
