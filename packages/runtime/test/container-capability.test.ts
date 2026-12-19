import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ContainerRuntimeDriver } from "../src/container.js";
import {
  MANAGED_CAPABILITY,
  PREVIEW_POSTGRES_CAPABILITY,
  RUNTIME_CONTRACT_CAPABILITY,
  resetManagedCapabilities,
} from "../src/managed.js";

/**
 * A stand-in container engine: the sandbox image does not exist yet, and
 * building it takes far longer than a health check may. Everything else
 * answers at once. The gap between the two is wide on purpose: a busy CI
 * machine took 4.9 s for a health check that waits on nothing, so a 6 s
 * build against a 5 s limit failed on load alone.
 */
async function slowBuildEngine(dir: string): Promise<string> {
  const engine = path.join(dir, "docker");
  await fs.writeFile(
    engine,
    [
      "#!/bin/sh",
      'case "$1" in',
      "  version) echo 99.0.0 ;;",
      "  image) exit 1 ;;",
      "  build) sleep 12 ;;",
      "  run) echo 'uv 0.12.16' ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await fs.chmod(engine, 0o755);
  return engine;
}

test("health does not wait out a sandbox image build, and still offers Python", {
  skip: process.platform === "win32",
}, async () => {
  // Found in review: the probe built the image first, so on a fresh install
  // the first page load and the server's health check hung for the build.
  resetManagedCapabilities();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-capability-"));
  const driver = new ContainerRuntimeDriver(
    {
      kind: "container",
      workspaceDir: path.join(dir, "workspace"),
      execTimeoutMs: 10_000,
      previewPortRange: [4921, 4925],
      previewHost: "127.0.0.1",
    },
    { engine: await slowBuildEngine(dir) },
  );
  try {
    const started = Date.now();
    const health = await driver.health();
    assert.ok(Date.now() - started < 9_000, `health took ${Date.now() - started} ms`);
    assert.deepEqual(health.capabilities, [
      RUNTIME_CONTRACT_CAPABILITY,
      PREVIEW_POSTGRES_CAPABILITY,
      MANAGED_CAPABILITY,
    ]);
  } finally {
    await driver.dispose();
    resetManagedCapabilities();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
