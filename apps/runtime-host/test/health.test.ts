import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RemoteRuntimeDriver, RUNTIME_CONTRACT_CAPABILITY } from "@zelyq/runtime";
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
    assert.deepEqual(
      health.capabilities,
      [RUNTIME_CONTRACT_CAPABILITY],
      "Node.js stacks need not wait for uv",
    );
    assert.ok(Date.now() - started < 15_000, "answered without waiting for the setup");
    await remote.dispose();
  } finally {
    await host.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("health is limited per address, and says so with a 429", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-host-limit-"));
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
      previewPortRange: [4850, 4859],
      previewHost: "127.0.0.1",
    },
  });
  host.runtime.health = async () => ({ kind: "local", ok: true, capabilities: [] });
  try {
    await host.app.ready();
    const codes: number[] = [];
    for (let i = 0; i < 121; i++) {
      codes.push((await host.app.inject({ method: "GET", url: "/v1/health" })).statusCode);
    }
    assert.equal(codes.filter((code) => code === 200).length, 120);
    assert.equal(codes.at(-1), 429);
  } finally {
    await host.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
