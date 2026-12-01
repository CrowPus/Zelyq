import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RemoteRuntimeDriver } from "@zelyq/runtime";
import { buildHost } from "../src/app.js";

test("a host still setting up answers health at once, as provisioning, and is reported up", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-host-health-"));
  const host = buildHost({
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
    token: undefined,
    warmUp: false,
    runtime: {
      kind: "local",
      workspaceDir: workspace,
      execTimeoutMs: 20_000,
      previewPortRange: [4840, 4849],
      previewHost: "127.0.0.1",
    },
  });
  // The first health on a machine without uv waits on a download: here, one that never ends.
  host.runtime.health = () => new Promise(() => undefined);
  try {
    await host.app.listen({ host: "127.0.0.1", port: 0 });
    const address = host.app.server.address();
    assert.ok(address && typeof address === "object");
    const remote = new RemoteRuntimeDriver({
      kind: "remote",
      workspaceDir: "unused",
      url: `http://127.0.0.1:${address.port}`,
      execTimeoutMs: 20_000,
      previewPortRange: [4840, 4849],
      previewHost: "127.0.0.1",
    });
    const started = Date.now();
    const health = await remote.health();
    assert.equal(health.ok, true);
    assert.equal(health.provisioning, true);
    assert.deepEqual(health.capabilities, []);
    assert.ok(Date.now() - started < 15_000, "answered without waiting for the setup");
    await remote.dispose();
  } finally {
    await host.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
