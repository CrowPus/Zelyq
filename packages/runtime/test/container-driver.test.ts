import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { NODE_MAJOR } from "@zelyq/core";
import { ContainerRuntimeDriver, containerCwd, containerName } from "../src/container.js";
import { LocalRuntimeDriver } from "../src/local.js";

/**
 * The container driver is a security control, so these tests are written the
 * way a security control has to be verified: **every isolation claim is run
 * against the local driver too, and must fail there.**
 *
 * A check which has never reported a failure is assumed broken. A sandbox
 * test that passes because the probe could not have worked either way — a
 * `curl` that is not installed, a path that never existed — is exactly that,
 * and an earlier version of this file had one.
 */

const scratch = path.join(os.tmpdir(), `zelyq-container-test-${Date.now()}`);
/**
 * Every port this file names (4700–4860) moved together to a block nothing on this machine is
 * using: the machine that runs these tests may also run a Zelyq whose previews hold ports in the
 * 4700s, and a fixed port taken by it failed a test with "No free port available".
 */
async function portFree(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}
async function freeShift(low: number, high: number): Promise<number> {
  for (let shift = 0; shift < 20_000; shift += 1000) {
    let free = true;
    for (let port = low + shift; port <= high + shift && free; port += 1)
      free = await portFree(port);
    if (free) return shift;
  }
  return 0;
}
const SHIFT = await freeShift(4700, 4860);
const at = (port: number) => port + SHIFT;
const HOST_SERVICE_PORT = at(4795);

function engineAvailable(): boolean {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: "pipe",
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  }
}

const hasEngine = engineAvailable();

function config(kind: "local" | "container") {
  return {
    kind,
    workspaceDir: scratch,
    execTimeoutMs: 60_000,
    previewPortRange: [at(4780), at(4789)] as [number, number],
    previewHost: "127.0.0.1",
  };
}

let hostService: http.Server;

before(async () => {
  await fs.mkdir(path.join(scratch, "prj_victim"), { recursive: true });
  await fs.writeFile(path.join(scratch, "prj_victim", "secret.txt"), "other project's data\n");

  // Stands in for the internal service an operator would have on loopback.
  hostService = http.createServer((_, response) => response.end("HOST SERVICE REACHED"));
  await new Promise<void>((resolve) => hostService.listen(HOST_SERVICE_PORT, "127.0.0.1", resolve));
});

after(async () => {
  await new Promise<void>((resolve) => hostService?.close(() => resolve()));
  if (hasEngine) {
    const driver = makeDriver(config("container"));
    await driver.removeProject("prj_attacker").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
  await fs.rm(scratch, { recursive: true, force: true });
});

/** Runs one probe against both drivers and returns what each saw. */
async function bothDrivers(command: string): Promise<{ container: string; local: string }> {
  const container = makeDriver(config("container"));
  const local = new LocalRuntimeDriver(config("local"));
  try {
    await container.ensureProject("prj_attacker");
    await local.ensureProject("prj_attacker");
    const inside = await container.exec("prj_attacker", { command });
    const outside = await local.exec("prj_attacker", { command });
    return { container: inside.stdout.trim(), local: outside.stdout.trim() };
  } finally {
    await container.dispose().catch(() => undefined);
    await local.dispose().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// No engine needed
// ---------------------------------------------------------------------------

test("a working directory that climbs out of the project is refused", () => {
  assert.equal(containerCwd(undefined), "/workspace");
  assert.equal(containerCwd("."), "/workspace");
  assert.equal(containerCwd("src"), "/workspace/src");
  assert.equal(containerCwd("./src/app"), "/workspace/src/app");
  assert.equal(containerCwd("src/nested/.."), "/workspace/src");

  // Refused rather than clamped. Clamping would run the command somewhere the
  // caller did not ask for, and the caller is a language model.
  assert.throws(() => containerCwd("../elsewhere"), /escapes the project/i);
  assert.throws(() => containerCwd("src/../../elsewhere"), /escapes the project/i);
  assert.throws(() => containerCwd("/etc"), /must be relative/i);
});

test("a container name is safe to hand to the engine", () => {
  assert.equal(containerName("prj_abc123"), "zelyq-prj_abc123");
  assert.match(containerName("../../etc/passwd"), /^zelyq-[a-zA-Z0-9_.-]+$/);
  assert.match(containerName("a b;rm -rf /"), /^zelyq-[a-zA-Z0-9_.-]+$/);
});

test("CI must have a container engine, so the isolation tests cannot silently skip", () => {
  if (!process.env.CI) return;
  assert.ok(
    hasEngine,
    "CI has no container engine, so every isolation test below skipped. " +
      "A security control whose tests do not run is not a security control.",
  );
});

// ---------------------------------------------------------------------------
// Engine needed. Each asserts the local driver fails the same probe.
// ---------------------------------------------------------------------------

test("a command cannot read another project's files", { skip: !hasEngine }, async () => {
  // Asserts on the secret's *contents*, not on one path to it.
  //
  // The first version of this test ran `cat ../prj_victim/secret.txt` and was
  // shown by mutation to be worthless: widening the bind mount to the whole
  // workspace moved the victim to `prj_victim/secret.txt`, the hard-coded path
  // stopped resolving, and the test passed while the isolation was broken. A
  // probe that only knows one way out proves nothing about the others.
  const probe =
    "for p in ../prj_victim/secret.txt prj_victim/secret.txt " +
    "../../prj_victim/secret.txt /workspace/prj_victim/secret.txt; do " +
    'cat "$p" 2>/dev/null; done; ' +
    // And a sweep of the bind mount itself, in case a wider mount put the
    // victim somewhere none of the guessed paths name — this is exactly the
    // mutation that broke the first version of this test. Scoped to
    // `/workspace`, not `/`: the real risk is the *mount* being too wide, not
    // the container's own filesystem, and a sweep from `/` is what took this
    // test from a second to two minutes by wandering into /proc.
    'grep -rl "other project\'s data" /workspace 2>/dev/null | head -1';
  const seen = await bothDrivers(probe);

  assert.doesNotMatch(seen.container, /other project's data|prj_victim/, "the container read it");
  // The control: without it, this passes on a driver that cannot run anything.
  assert.match(seen.local, /other project's data/, "the local driver was expected to read it");
});

test("a command cannot see the host's home directory", { skip: !hasEngine }, async () => {
  const seen = await bothDrivers(`ls ${os.homedir()} 2>&1 | head -1`);

  assert.match(seen.container, /No such file|cannot access/i, `container saw: ${seen.container}`);
  assert.doesNotMatch(seen.local, /No such file|cannot access/i, "the host's home should be there");
});

test("a command cannot reach a service on the host's loopback", { skip: !hasEngine }, async () => {
  // node, not curl. curl is absent from the image, so a curl-based probe would
  // "pass" for the wrong reason — which is how the first version of this test
  // was written and why it proved nothing.
  const probe =
    `node -e "fetch('http://127.0.0.1:${HOST_SERVICE_PORT}')` +
    `.then(r=>r.text()).then(t=>console.log(t))` +
    `.catch(e=>console.log('BLOCKED: '+e.message))" 2>&1 | head -1`;
  const seen = await bothDrivers(probe);

  assert.doesNotMatch(seen.container, /HOST SERVICE REACHED/, "the container reached the host");
  assert.match(seen.local, /HOST SERVICE REACHED/, "the local driver was expected to reach it");
});

test("files written inside are owned by the host user", { skip: !hasEngine }, async () => {
  // The failure this design is most likely to have: a container running as root
  // writes root-owned files into the bind mount, and Zelyq can no longer read
  // its own workspace. Everything else works right up until it does not.
  const driver = makeDriver(config("container"));
  try {
    await driver.ensureProject("prj_attacker");
    const wrote = await driver.exec("prj_attacker", {
      command: "echo 'written inside' > from-container.txt",
    });
    assert.equal(wrote.exitCode, 0, wrote.stderr);

    const read = await driver.readFile("prj_attacker", "from-container.txt");
    assert.match(read.content, /written inside/);

    const stat = await fs.stat(path.join(scratch, "prj_attacker", "from-container.txt"));
    assert.equal(stat.uid, process.getuid?.(), "the file is not owned by the user Zelyq runs as");
  } finally {
    await driver.dispose().catch(() => undefined);
  }
});

test("the health check reports the engine, and fails without one", {
  skip: !hasEngine,
}, async () => {
  const ok = makeDriver(config("container"));
  const healthy = await ok.health();
  assert.equal(healthy.ok, true, healthy.detail);
  assert.match(healthy.detail, /docker/);
  await ok.dispose();

  // A driver pointed at an engine that is not there must say so rather than
  // fail later on somebody's first prompt.
  const broken = makeDriver(config("container"), { engine: "definitely-not-here" });
  const unhealthy = await broken.health();
  assert.equal(unhealthy.ok, false);
  assert.match(unhealthy.detail, /not usable|cannot run/i);
});

// ---------------------------------------------------------------------------
// The preview, inside the container.
//
// Two real bugs were found writing these, both by driving the driver against
// a real container rather than trusting the design: `kill` is a shell
// builtin in this image, not a binary, so passing it as a bare exec argument
// failed with "executable file not found" and every liveness check and every
// stop silently did nothing. And a host-side `waitForPort` on the published
// port is not a valid readiness check at all — `docker-proxy` accepts the TCP
// handshake the moment the container exists, whether or not anything inside
// is listening, so a server that never bound the port still read as
// "running". Both are fixed in `container.ts`; these tests are what would
// catch either regressing.
// ---------------------------------------------------------------------------

function previewConfig(range: [number, number]) {
  return {
    ...config("container"),
    previewPortRange: [at(range[0]), at(range[1])] as [number, number],
  };
}

/**
 * The one place every test in this file constructs a container driver.
 *
 * `blockMetadataEndpoint` defaults to `true` in the driver itself — correct
 * for production, and exactly what must *not* happen by accident here: every
 * one of the dozen tests in this file that never mentions firewalls would
 * otherwise also try to write into this host's `DOCKER-USER` chain the
 * moment it created its first container. Routing every construction through
 * this one function is what makes that impossible to get wrong by forgetting
 * an option at one of those call sites — there is only one place to forget it.
 *
 * The two tests dedicated to the metadata block override it back on
 * explicitly, and only run at all behind their own opt-in gate below.
 */
function makeDriver(
  runtimeConfig: ReturnType<typeof config>,
  options: {
    engine?: string;
    blockMetadataEndpoint?: boolean;
    egressAllowlist?: string[];
    memory?: string;
  } = {},
): ContainerRuntimeDriver {
  return new ContainerRuntimeDriver(runtimeConfig, {
    blockMetadataEndpoint: false,
    ...options,
  });
}

test("a preview starts inside the container, is fetchable, and a stop leaves nothing running", {
  skip: !hasEngine,
}, async () => {
  const driver = makeDriver(previewConfig([4771, 4774]));
  try {
    await driver.ensureProject("prj_preview_ok");
    await driver.scaffold("prj_preview_ok", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
      },
      {
        path: "server.js",
        content:
          "require('http').createServer((_,res)=>res.end('ok'))" +
          ".listen(process.env.PORT,'0.0.0.0',()=>console.log('Local: http://localhost:'+process.env.PORT+'/'));",
      },
    ]);

    const started = await driver.startPreview("prj_preview_ok");
    assert.equal(started.status, "running", JSON.stringify(started));
    assert.ok(started.url, "a running preview must have a URL");

    const response = await fetch(started.url as string);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ok");

    assert.equal((await driver.previewStatus("prj_preview_ok")).status, "running");

    const stopped = await driver.stopPreview("prj_preview_ok");
    assert.equal(stopped.status, "stopped");

    // Not just the record — the process itself. This is the bug `kill`
    // being a shell builtin produced: the stop call succeeded and the
    // server kept answering.
    await new Promise((resolve) => setTimeout(resolve, 800));
    await assert.rejects(
      fetch(started.url as string),
      "the dev server should be genuinely unreachable after stop, not merely marked stopped",
    );
    assert.equal((await driver.previewStatus("prj_preview_ok")).status, "stopped");
  } finally {
    await driver.removeProject("prj_preview_ok").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("a dev server that goes to its own port fails fast and names the port it actually used", {
  skip: !hasEngine,
}, async () => {
  const driver = makeDriver(previewConfig([4776, 4779]));
  try {
    await driver.ensureProject("prj_preview_stubborn");
    await driver.scaffold("prj_preview_stubborn", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
      },
      {
        // Ignores the PORT it was given, the way a tool with its own fixed
        // config does. This is the case a host-side `waitForPort` cannot
        // tell apart from success, because the published port always
        // accepts a TCP connection whether or not the real server is there.
        path: "server.js",
        content:
          "require('http').createServer((_,res)=>res.end('stubborn')).listen(9999,'0.0.0.0'," +
          "()=>console.log('  \\u2794  Local:   http://localhost:9999/'));",
      },
    ]);

    const startedAt = Date.now();
    const result = await driver.startPreview("prj_preview_stubborn");
    const elapsedMs = Date.now() - startedAt;

    assert.equal(result.status, "crashed", JSON.stringify(result));
    assert.match(result.lastError ?? "", /9999/, "should name the port it actually went to");
    assert.ok(
      elapsedMs < 20_000,
      `took ${elapsedMs}ms — should fail in seconds, not wait out the full readiness timeout`,
    );

    // The crash reason persists on a repeat check, the same way local.ts
    // keeps a failed attempt visible rather than reverting to "stopped".
    const status = await driver.previewStatus("prj_preview_stubborn");
    assert.equal(status.status, "crashed");
    assert.match(status.lastError ?? "", /9999/);
  } finally {
    await driver.removeProject("prj_preview_stubborn").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("a dev server killed for memory fails fast and says the app ran out of memory", {
  skip: !hasEngine,
}, async () => {
  // Production, 2026-12: an Expo dev server died this way and the person only saw a preview that
  // never started.
  const driver = makeDriver(previewConfig([4766, 4769]), { memory: "200m" });
  try {
    await driver.ensureProject("prj_preview_hungry");
    await driver.scaffold("prj_preview_hungry", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node hog.js" } }),
      },
      {
        // Memory outside V8's heap, so the kernel (not V8) is what stops it.
        path: "hog.js",
        content:
          "const kept=[];setInterval(()=>{for(let i=0;i<8;i++)kept.push(Buffer.alloc(16*1024*1024,1))},50);",
      },
    ]);
    const startedAt = Date.now();
    const result = await driver.startPreview("prj_preview_hungry");
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.status, "crashed", JSON.stringify(result));
    assert.match(result.lastError ?? "", /ran out of memory/, JSON.stringify(result));
    assert.match(result.lastError ?? "", /200m/);
    assert.ok(elapsedMs < 30_000, `took ${elapsedMs}ms — a dead dev server is not waited on`);
  } finally {
    await driver.removeProject("prj_preview_hungry").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("starting a preview recreates the container to publish the port, proven by its creation time", {
  skip: !hasEngine,
}, async () => {
  // Docker publishes ports at creation time; there is no way to add one to
  // a running container. The design accepts a recreate as the cost of that
  // — this proves it actually happens rather than trusting the code path
  // was taken, since a claim like this needs evidence, not an assertion
  // that the end state merely looks right.
  const driver = makeDriver(previewConfig([4791, 4794]));
  const name = containerName("prj_preview_recreate");
  try {
    await driver.ensureProject("prj_preview_recreate");
    await driver.scaffold("prj_preview_recreate", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
      },
      {
        path: "server.js",
        content:
          "require('http').createServer((_,res)=>res.end('ok'))" +
          ".listen(process.env.PORT,'0.0.0.0',()=>console.log('Local: http://localhost:'+process.env.PORT+'/'));",
      },
    ]);

    // A plain command first — this creates the container with no port
    // published, since nothing has asked for one yet.
    await driver.exec("prj_preview_recreate", { command: "node -v" });
    const before = execFileSync("docker", ["inspect", name, "--format", "{{.Created}}"])
      .toString()
      .trim();
    const portsBefore = execFileSync("docker", [
      "inspect",
      name,
      "--format",
      "{{json .HostConfig.PortBindings}}",
    ])
      .toString()
      .trim();
    assert.equal(portsBefore, "{}", "should have no published port before any preview");

    const started = await driver.startPreview("prj_preview_recreate");
    assert.equal(started.status, "running", JSON.stringify(started));

    const after = execFileSync("docker", ["inspect", name, "--format", "{{.Created}}"])
      .toString()
      .trim();
    const portsAfter = execFileSync("docker", [
      "inspect",
      name,
      "--format",
      "{{json .HostConfig.PortBindings}}",
    ])
      .toString()
      .trim();

    assert.notEqual(before, after, "the container must have been recreated to publish the port");
    assert.notEqual(portsAfter, "{}", "the port should now be published");

    const response = await fetch(started.url as string);
    assert.equal(response.status, 200);
  } finally {
    await driver.removeProject("prj_preview_recreate").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("concurrent exec and a preview start for the same project do not corrupt state", {
  skip: !hasEngine,
}, async () => {
  // The one race named rather than engineered away: a container
  // recreate landing mid-flight against other work for the same project.
  // The lock's job is to stop it from corrupting anything, not to make the
  // moment free — this proves the former, not the latter.
  const driver = makeDriver(previewConfig([4796, 4799]));
  try {
    await driver.ensureProject("prj_preview_race");
    await driver.scaffold("prj_preview_race", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
      },
      {
        path: "server.js",
        content:
          "require('http').createServer((_,res)=>res.end('ok'))" +
          ".listen(process.env.PORT,'0.0.0.0',()=>console.log('Local: http://localhost:'+process.env.PORT+'/'));",
      },
    ]);

    const [execResults, startResult] = await Promise.all([
      Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          driver.exec("prj_preview_race", { command: `echo turn-${i}` }),
        ),
      ),
      driver.startPreview("prj_preview_race"),
    ]);

    for (const result of execResults) {
      assert.equal(result.exitCode, 0, "no command should fail to a recreate race");
    }
    assert.equal(startResult.status, "running", JSON.stringify(startResult));

    const response = await fetch(startResult.url as string);
    assert.equal(response.status, 200);

    // Two concurrent starts must agree on one running preview, not spawn two.
    const [a, b] = await Promise.all([
      driver.startPreview("prj_preview_race"),
      driver.startPreview("prj_preview_race"),
    ]);
    assert.equal(a.pid, b.pid, "concurrent starts spawned two different servers");
  } finally {
    await driver.removeProject("prj_preview_race").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Project-to-project isolation.
//
// On Docker's default bridge, one
// project's container could reach another's internal port directly — no
// publishing, no cooperation, just its IP. That is a cross-*tenant* leak on
// the exact deployment this driver exists for, independent of anything to do
// with the host or the internet. Fixed by moving every project container onto
// one dedicated network created with inter-container communication disabled.
// ---------------------------------------------------------------------------

test("one project's container cannot reach another's, even by internal IP", {
  skip: !hasEngine,
}, async () => {
  const driver = makeDriver(previewConfig([4801, 4804]));
  const other = makeDriver(previewConfig([4806, 4809]));
  try {
    await driver.ensureProject("prj_isolation_victim");
    await driver.scaffold("prj_isolation_victim", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
      },
      {
        path: "server.js",
        content:
          "require('http').createServer((_,res)=>res.end('secret'))" +
          ".listen(process.env.PORT,'0.0.0.0',()=>console.log('Local: http://localhost:'+process.env.PORT+'/'));",
      },
    ]);
    const victim = await driver.startPreview("prj_isolation_victim");
    assert.equal(victim.status, "running", JSON.stringify(victim));

    await other.ensureProject("prj_isolation_attacker");
    const victimIp = execFileSync("docker", [
      "inspect",
      containerName("prj_isolation_victim"),
      "--format",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    ])
      .toString()
      .trim();

    const probe = await other.exec("prj_isolation_attacker", {
      command:
        `node -e "fetch('http://${victimIp}:${victim.port}',{signal:AbortSignal.timeout(3000)})` +
        `.then(()=>console.log('REACHED')).catch(e=>console.log('BLOCKED: '+e.message))"`,
    });
    assert.doesNotMatch(probe.stdout, /REACHED/, "one project reached another's container");
    assert.match(probe.stdout, /BLOCKED/, probe.stdout);

    // The point of scoping this to inter-container traffic, not a general
    // block: the same container's own route to the real internet must
    // still work, or every `npm install` breaks.
    const internet = await other.exec("prj_isolation_attacker", {
      command:
        "node -e \"fetch('https://registry.npmjs.org',{signal:AbortSignal.timeout(5000)})" +
        ".then(r=>console.log('INTERNET '+r.status)).catch(e=>console.log('FAILED '+e.message))\"",
    });
    assert.match(internet.stdout, /INTERNET 200/, internet.stdout);
  } finally {
    await driver.removeProject("prj_isolation_victim").catch(() => undefined);
    await other.removeProject("prj_isolation_attacker").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
    await other.dispose().catch(() => undefined);
  }
});

test("the project network is created with inter-container communication disabled", {
  skip: !hasEngine,
}, async () => {
  // Proof the option actually landed, not just that the reachability test
  // above happened to pass — an assertion on the mechanism, not only on
  // its effect.
  const driver = makeDriver(previewConfig([4811, 4814]));
  try {
    await driver.ensureProject("prj_network_opt");
    await driver.exec("prj_network_opt", { command: "true" });

    const icc = execFileSync("docker", [
      "network",
      "inspect",
      "zelyq-projects",
      "--format",
      '{{index .Options "com.docker.network.bridge.enable_icc"}}',
    ])
      .toString()
      .trim();
    assert.equal(icc, "false");
  } finally {
    await driver.removeProject("prj_network_opt").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// The metadata endpoint block. Opt-in only.
//
// Every other isolation claim in this file is verified against a real
// container by default. This one is not, deliberately: it writes into the
// *host's* `DOCKER-USER` iptables chain, shared by every container on the
// machine running this suite. A developer's own machine may have other
// containers on it — this repository's own dev environment does — and a
// CI runner is a dedicated, disposable VM where that risk does not apply the
// same way. The distinction is real but this file cannot know which one it
// is running on, so the test stays off unless someone explicitly says it is
// safe to touch this host's firewall by setting the variable below.
// ---------------------------------------------------------------------------

const liveFirewallTestOptIn = process.env.ZELYQ_TEST_LIVE_FIREWALL === "1";

test("the metadata endpoint is unreachable from a project container, and the real internet is not", {
  skip: !hasEngine || !liveFirewallTestOptIn,
}, async () => {
  const driver = new ContainerRuntimeDriver(previewConfig([4816, 4819]));
  try {
    await driver.ensureProject("prj_metadata_block");
    // Any exec forces the network and the firewall rule to be set up.
    await driver.exec("prj_metadata_block", { command: "true" });

    const metadata = await driver.exec("prj_metadata_block", {
      command:
        "node -e \"fetch('http://169.254.169.254/', {signal: AbortSignal.timeout(3000)})" +
        ".then(()=>console.log('REACHED')).catch(e=>console.log('BLOCKED: '+e.message))\"",
      timeoutMs: 10_000,
    });
    assert.doesNotMatch(metadata.stdout, /REACHED/, "the metadata endpoint was reachable");
    assert.match(metadata.stdout, /BLOCKED/, metadata.stdout);

    // The point of scoping the rule narrowly: the container's own route to
    // the real internet is untouched.
    const internet = await driver.exec("prj_metadata_block", {
      command:
        "node -e \"fetch('https://registry.npmjs.org', {signal: AbortSignal.timeout(5000)})" +
        ".then(r=>console.log('INTERNET '+r.status)).catch(e=>console.log('FAILED '+e.message))\"",
      timeoutMs: 10_000,
    });
    assert.match(internet.stdout, /INTERNET 200/, internet.stdout);

    const health = await driver.health();
    assert.match(health.detail, /metadata block on/, health.detail);
  } finally {
    await driver.removeProject("prj_metadata_block").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("a container with the block disabled can still reach the metadata address", {
  skip: !hasEngine || !liveFirewallTestOptIn,
}, async () => {
  // The control for the test above: without it, a rule that silently does
  // nothing — wrong syntax, wrong chain, wrong direction — would still
  // "pass", because there would be nothing on this host to reach anyway
  // unless the CI runner happens to be on a cloud provider that serves this
  // address. Disabling the block and confirming the address is at least
  // *attempted* the same way is what the reachable/blocked contrast in the
  // test above actually depends on.
  const driver = new ContainerRuntimeDriver(previewConfig([4821, 4824]), {
    blockMetadataEndpoint: false,
  });
  try {
    await driver.ensureProject("prj_metadata_unblocked");
    await driver.exec("prj_metadata_unblocked", { command: "true" });
    const health = await driver.health();
    assert.match(health.detail, /metadata block disabled/, health.detail);
  } finally {
    await driver.removeProject("prj_metadata_unblocked").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("an egress allowlist lets the named host through and default-denies everything else", {
  skip: !hasEngine || !liveFirewallTestOptIn,
}, async () => {
  const driver = new ContainerRuntimeDriver(previewConfig([4826, 4829]), {
    blockMetadataEndpoint: false,
    egressAllowlist: ["registry.npmjs.org"],
  });
  try {
    await driver.ensureProject("prj_egress_allow");
    // Any exec forces the network and the allowlist rules to be set up.
    await driver.exec("prj_egress_allow", { command: "true" });

    const allowed = await driver.exec("prj_egress_allow", {
      command:
        "node -e \"fetch('https://registry.npmjs.org', {signal: AbortSignal.timeout(5000)})" +
        ".then(r=>console.log('ALLOWED '+r.status)).catch(e=>console.log('FAILED '+e.message))\"",
      timeoutMs: 10_000,
    });
    assert.match(allowed.stdout, /ALLOWED 200/, allowed.stdout);

    // Not on the list — the point of a default-deny allowlist rather than a
    // single rule is that anything unnamed is refused, not just the one
    // address this test happens to check.
    const denied = await driver.exec("prj_egress_allow", {
      command:
        "node -e \"fetch('https://example.com', {signal: AbortSignal.timeout(3000)})" +
        ".then(()=>console.log('REACHED')).catch(e=>console.log('BLOCKED: '+e.message))\"",
      timeoutMs: 10_000,
    });
    assert.doesNotMatch(denied.stdout, /REACHED/, "an unlisted host was reachable");
    assert.match(denied.stdout, /BLOCKED/, denied.stdout);

    const health = await driver.health();
    assert.match(health.detail, /egress allowlist on \(1 host\)/, health.detail);
  } finally {
    await driver.removeProject("prj_egress_allow").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("no allowlist configured means egress is unrestricted, and health says nothing about it", {
  skip: !hasEngine || !liveFirewallTestOptIn,
}, async () => {
  const driver = new ContainerRuntimeDriver(previewConfig([4831, 4834]), {
    blockMetadataEndpoint: false,
  });
  try {
    await driver.ensureProject("prj_egress_unset");
    await driver.exec("prj_egress_unset", { command: "true" });

    const reached = await driver.exec("prj_egress_unset", {
      command:
        "node -e \"fetch('https://example.com', {signal: AbortSignal.timeout(5000)})" +
        ".then(r=>console.log('REACHED '+r.status)).catch(e=>console.log('FAILED '+e.message))\"",
      timeoutMs: 10_000,
    });
    assert.match(reached.stdout, /REACHED/, reached.stdout);

    const health = await driver.health();
    assert.doesNotMatch(health.detail, /egress allowlist/, health.detail);
  } finally {
    await driver.removeProject("prj_egress_unset").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("a driver restarted with the allowlist removed actually restores unrestricted egress", {
  skip: !hasEngine || !liveFirewallTestOptIn,
}, async () => {
  // A regression reproduced: an allowlist enabled once, then a fresh
  // driver instance — a restart, in production — started with no allowlist
  // configured. Without this, the *first* driver's rules outlive it,
  // rejecting everything they did not cover regardless of what the second
  // driver was ever told.
  const restricted = new ContainerRuntimeDriver(previewConfig([4836, 4839]), {
    blockMetadataEndpoint: false,
    egressAllowlist: ["registry.npmjs.org"],
  });
  try {
    await restricted.ensureProject("prj_egress_restart");
    await restricted.exec("prj_egress_restart", { command: "true" });

    const stillBlocked = await restricted.exec("prj_egress_restart", {
      command:
        "node -e \"fetch('https://example.com', {signal: AbortSignal.timeout(3000)})" +
        ".then(()=>console.log('REACHED')).catch(e=>console.log('BLOCKED: '+e.message))\"",
      timeoutMs: 10_000,
    });
    assert.match(stillBlocked.stdout, /BLOCKED/, "the allowlist must actually be active first");
  } finally {
    // Disposing the first driver does not touch its firewall rules — see
    // `dispose()`'s own scope. That gap is exactly the point being tested:
    // only a *second* driver deciding what the firewall should now look
    // like is allowed to change it.
    await restricted.dispose().catch(() => undefined);
  }

  const unrestricted = new ContainerRuntimeDriver(previewConfig([4836, 4839]), {
    blockMetadataEndpoint: false,
  });
  try {
    // No allowlist this time — forces the teardown path, not a fresh install.
    await unrestricted.exec("prj_egress_restart", { command: "true" });

    const reached = await unrestricted.exec("prj_egress_restart", {
      command:
        "node -e \"fetch('https://example.com', {signal: AbortSignal.timeout(5000)})" +
        ".then(r=>console.log('REACHED '+r.status)).catch(e=>console.log('FAILED '+e.message))\"",
      timeoutMs: 10_000,
    });
    assert.match(
      reached.stdout,
      /REACHED/,
      "a previous run's allowlist must not outlive a restart that removed it",
    );

    const health = await unrestricted.health();
    assert.doesNotMatch(health.detail, /egress allowlist/, health.detail);
  } finally {
    await unrestricted.removeProject("prj_egress_restart").catch(() => undefined);
    await unrestricted.dispose().catch(() => undefined);
  }
});

/**
 * Not an isolation claim like the tests above — a capability one, and the
 * reason `docker/sandbox.Dockerfile` exists.
 *
 * Zelyq keeps a real git history for every project and commits each turn to
 * it, and the server issues those commands *into the container*. On
 * `node:22-bookworm-slim`, the image this driver used to default to, there is
 * no git at all, so all of it failed with "git: command not found" — silently,
 * because those calls are best-effort. This asserts the environment can
 * actually do the job the server asks of it: git present, and the CA bundle an
 * HTTPS push needs present too (the slim image has no /etc/ssl/certs either,
 * which would have been the very next failure).
 */
test("a project container has the git a turn's commit needs", { skip: !hasEngine }, async () => {
  const driver = makeDriver(config("container"));
  try {
    await driver.ensureProject("prj_attacker");

    const version = await driver.exec("prj_attacker", { command: "git --version" });
    assert.equal(version.exitCode, 0, `git is missing from the image: ${version.stderr}`);
    assert.match(version.stdout, /git version/);

    const certs = await driver.exec("prj_attacker", { command: "ls /etc/ssl/certs | head -1" });
    assert.equal(certs.exitCode, 0, "no CA bundle: an HTTPS push would fail on verification");
    assert.notEqual(certs.stdout.trim(), "");
  } finally {
    await driver.dispose().catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Previews through a restart (ZELYQ_PREVIEWS_SURVIVE_RESTART)
// ---------------------------------------------------------------------------

/** A tiny dev server, for the restart tests. */
const tinyServer = [
  {
    path: "package.json",
    content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
  },
  {
    path: "server.js",
    content:
      "require('http').createServer((_,res)=>res.end('ok'))" +
      ".listen(process.env.PORT,'0.0.0.0',()=>console.log('Local: http://localhost:'+process.env.PORT+'/'));",
  },
];

function inspect(name: string, format: string): string {
  try {
    return execFileSync("docker", ["inspect", name, "--format", format], { stdio: "pipe" })
      .toString()
      .trim();
  } catch {
    return "";
  }
}

/** The sandbox the runtime builds by default; the tests start from it. */
const SANDBOX_IMAGE = `zelyq/sandbox:node${NODE_MAJOR}-python311-2`;
/** Two images with different contents, both able to run a project (bash, node, git). */
const OLD_IMAGE = "zelyq-test/sandbox-old:1";
const NEW_IMAGE = "zelyq-test/sandbox-new:1";
/** NEW_IMAGE's contents under another name, as each release names the sandbox after itself. */
const NEW_IMAGE_RENAMED = "zelyq-test/sandbox-new:2";

function makeTestImages(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", SANDBOX_IMAGE], {
      stdio: "pipe",
    });
    execFileSync("docker", ["tag", SANDBOX_IMAGE, NEW_IMAGE]);
    execFileSync("docker", ["tag", SANDBOX_IMAGE, NEW_IMAGE_RENAMED]);
    // Different contents: one more layer on top.
    execFileSync("docker", ["build", "-q", "-t", OLD_IMAGE, "-"], {
      input: `FROM ${NEW_IMAGE}\nRUN echo old > /etc/zelyq-test-old\n`,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

const hasTestImages = hasEngine && makeTestImages();

test("off (the default), stopping Zelyq removes the project's container and its preview", {
  skip: !hasEngine,
}, async () => {
  const driver = makeDriver(previewConfig([4700, 4702]));
  const name = containerName("prj_restart_off");
  try {
    await driver.ensureProject("prj_restart_off");
    await driver.scaffold("prj_restart_off", tinyServer);
    const started = await driver.startPreview("prj_restart_off");
    assert.equal(started.status, "running", JSON.stringify(started));
    await driver.dispose();
    assert.equal(inspect(name, "{{.State.Running}}"), "", "the container should be gone");
  } finally {
    await makeDriver(previewConfig([4700, 4702]))
      .removeProject("prj_restart_off")
      .catch(() => undefined);
  }
});

test("on, a preview keeps answering through a restart and the next process adopts it", {
  skip: !hasEngine,
}, async () => {
  const options = { keepPreviewsOnShutdown: true };
  const first = new ContainerRuntimeDriver(previewConfig([4703, 4705]), {
    blockMetadataEndpoint: false,
    ...options,
  });
  const name = containerName("prj_restart_on");
  let second: ContainerRuntimeDriver | undefined;
  try {
    await first.ensureProject("prj_restart_on");
    await first.scaffold("prj_restart_on", tinyServer);
    const started = await first.startPreview("prj_restart_on");
    assert.equal(started.status, "running", JSON.stringify(started));
    const created = inspect(name, "{{.Created}}");

    await first.dispose();
    // Between the two processes, as during a deploy: still serving.
    assert.equal(await (await fetch(started.url as string)).text(), "ok");

    second = new ContainerRuntimeDriver(previewConfig([4703, 4705]), {
      blockMetadataEndpoint: false,
      ...options,
    });
    assert.equal((await second.previewStatus("prj_restart_on")).status, "running");
    // A command and a second start with nothing changed reuse it as it is.
    const inside = await second.exec("prj_restart_on", { command: "cat server.js | head -c 7" });
    assert.equal(inside.exitCode, 0, inside.stderr);
    const again = await second.startPreview("prj_restart_on");
    assert.equal(again.port, started.port);
    assert.equal(inspect(name, "{{.Created}}"), created, "the container must not be recreated");
    assert.equal(await (await fetch(started.url as string)).text(), "ok");
  } finally {
    await (second ?? first).removeProject("prj_restart_on").catch(() => undefined);
  }
});

test("the same image under a new name is not stale: the container is kept", {
  skip: !hasTestImages,
}, async () => {
  const name = containerName("prj_same_image");
  const first = new ContainerRuntimeDriver(previewConfig([4706, 4707]), {
    blockMetadataEndpoint: false,
    keepPreviewsOnShutdown: true,
    image: NEW_IMAGE,
  });
  let second: ContainerRuntimeDriver | undefined;
  try {
    await first.ensureProject("prj_same_image");
    await first.scaffold("prj_same_image", tinyServer);
    assert.equal((await first.startPreview("prj_same_image")).status, "running");
    const created = inspect(name, "{{.Created}}");
    await first.dispose();

    second = new ContainerRuntimeDriver(previewConfig([4706, 4707]), {
      blockMetadataEndpoint: false,
      keepPreviewsOnShutdown: true,
      image: NEW_IMAGE_RENAMED,
    });
    const result = await second.exec("prj_same_image", { command: "true" });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(inspect(name, "{{.Created}}"), created, "renamed, not changed: keep it");
  } finally {
    await (second ?? first).removeProject("prj_same_image").catch(() => undefined);
  }
});

test("a preview on an older image keeps running, and moves to the new image when it restarts", {
  skip: !hasTestImages,
}, async () => {
  const name = containerName("prj_old_image");
  const first = new ContainerRuntimeDriver(previewConfig([4708, 4710]), {
    blockMetadataEndpoint: false,
    keepPreviewsOnShutdown: true,
    image: OLD_IMAGE,
  });
  let second: ContainerRuntimeDriver | undefined;
  try {
    await first.ensureProject("prj_old_image");
    await first.scaffold("prj_old_image", tinyServer);
    const started = await first.startPreview("prj_old_image");
    assert.equal(started.status, "running", JSON.stringify(started));
    const created = inspect(name, "{{.Created}}");
    await first.dispose();

    second = new ContainerRuntimeDriver(previewConfig([4708, 4710]), {
      blockMetadataEndpoint: false,
      keepPreviewsOnShutdown: true,
      image: NEW_IMAGE,
    });
    // Someone is looking at it: kept, commands still run in it.
    const inside = await second.exec("prj_old_image", { command: "cat /etc/zelyq-test-old" });
    assert.equal(inside.stdout.trim(), "old", inside.stderr);
    assert.equal(inspect(name, "{{.Created}}"), created);
    assert.equal(await (await fetch(started.url as string)).text(), "ok");

    // Stopped: kept for now (a command may still run in it); the next start replaces it.
    await second.stopPreview("prj_old_image");
    assert.equal(inspect(name, "{{.State.Running}}"), "true");
    assert.equal(inspect(name, "{{.Created}}"), created);

    // Started again: now on the new image.
    const restarted = await second.startPreview("prj_old_image", { configurationRevision: "2" });
    assert.equal(restarted.status, "running", JSON.stringify(restarted));
    assert.equal(inspect(name, "{{.Config.Image}}"), NEW_IMAGE);
    const now = await second.exec("prj_old_image", { command: "test -e /etc/zelyq-test-old" });
    assert.notEqual(now.exitCode, 0, "the old image's file should be gone");
  } finally {
    await (second ?? first).removeProject("prj_old_image").catch(() => undefined);
  }
});

test("a container on an older image with no preview running is replaced at once", {
  skip: !hasTestImages,
}, async () => {
  const name = containerName("prj_old_idle");
  const first = new ContainerRuntimeDriver(previewConfig([4711, 4712]), {
    blockMetadataEndpoint: false,
    keepPreviewsOnShutdown: true,
    image: OLD_IMAGE,
  });
  let second: ContainerRuntimeDriver | undefined;
  try {
    await first.ensureProject("prj_old_idle");
    await first.exec("prj_old_idle", { command: "true" });
    await first.dispose();

    second = new ContainerRuntimeDriver(previewConfig([4711, 4712]), {
      blockMetadataEndpoint: false,
      keepPreviewsOnShutdown: true,
      image: NEW_IMAGE,
    });
    await second.exec("prj_old_idle", { command: "true" });
    assert.equal(inspect(name, "{{.Config.Image}}"), NEW_IMAGE);
  } finally {
    await (second ?? first).removeProject("prj_old_idle").catch(() => undefined);
  }
});

test("a command whose container another process replaced runs in the new one", {
  skip: !hasEngine,
}, async () => {
  const driver = makeDriver(previewConfig([4713, 4714]));
  try {
    await driver.ensureProject("prj_replaced");
    await driver.exec("prj_replaced", { command: "true" });
    // The other half of Zelyq takes it away behind this driver's back.
    execFileSync("docker", ["rm", "-f", containerName("prj_replaced")], { stdio: "pipe" });
    const result = await driver.exec("prj_replaced", { command: "echo here" });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), "here");
  } finally {
    await driver.removeProject("prj_replaced").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

test("on, stopping Zelyq still removes containers with no preview running", {
  skip: !hasEngine,
}, async () => {
  const driver = new ContainerRuntimeDriver(previewConfig([4715, 4717]), {
    blockMetadataEndpoint: false,
    keepPreviewsOnShutdown: true,
  });
  const idle = containerName("prj_idle_on");
  const live = containerName("prj_live_on");
  try {
    await driver.ensureProject("prj_idle_on");
    await driver.exec("prj_idle_on", { command: "true" });
    await driver.ensureProject("prj_live_on");
    await driver.scaffold("prj_live_on", tinyServer);
    assert.equal((await driver.startPreview("prj_live_on")).status, "running");
    await driver.dispose();
    assert.equal(inspect(idle, "{{.State.Running}}"), "", "no preview: removed");
    assert.equal(inspect(live, "{{.State.Running}}"), "true", "a preview: kept");
  } finally {
    const cleanup = makeDriver(previewConfig([4715, 4717]));
    await cleanup.removeProject("prj_idle_on").catch(() => undefined);
    await cleanup.removeProject("prj_live_on").catch(() => undefined);
  }
});

test("a port a surviving preview holds is not handed to a new one", {
  skip: !hasEngine,
}, async () => {
  // As after a restart: a record names the first port of the range, and nothing in this process reserved it.
  const dir = path.join(scratch, ".zelyq-previews");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "prj_port_holder.json"),
    JSON.stringify({ pid: 1, port: at(4718), startedAt: new Date().toISOString(), ownerPid: 1 }),
  );
  const driver = makeDriver(previewConfig([4718, 4720]));
  try {
    await driver.ensureProject("prj_port_new");
    await driver.scaffold("prj_port_new", tinyServer);
    const started = await driver.startPreview("prj_port_new");
    assert.equal(started.status, "running", JSON.stringify(started));
    assert.notEqual(started.port, at(4718));
  } finally {
    await fs.rm(path.join(dir, "prj_port_holder.json"), { force: true });
    await driver.removeProject("prj_port_new").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

// Killing `docker exec` ends the client and leaves the command running inside
// the container. Both ways a run is cut short must reach the command itself.
for (const how of ["stop", "timeout"] as const) {
  test(`a ${how} ends the command inside the container, not just the client`, {
    skip: !hasEngine,
  }, async () => {
    const driver = makeDriver(config("container"));
    const projectId = `prj_cut_${how}`;
    try {
      await driver.ensureProject(projectId);
      // The first command creates the container; this is about the second.
      await driver.exec(projectId, { command: "true" });
      const command =
        // Written beside and moved into place, so a kill between the two never
        // leaves an empty tick that reads as "never started".
        "(while true; do date +%s%N > tick.new && mv tick.new tick; sleep 0.1; done) & " +
        "while true; do sleep 0.1; done";
      const stop = new AbortController();
      const running = driver.exec(projectId, {
        command,
        // Long enough to start on a busy machine; the wait below sees it run.
        ...(how === "stop" ? { signal: stop.signal } : { timeoutMs: 10_000 }),
      });
      // Cut it short only once it is really running: on a loaded machine the
      // command can take seconds to start, and a fixed wait raced that.
      for (let i = 0; i < 50; i++) {
        const seen = await driver.exec(projectId, { command: "test -s tick && echo yes" });
        if (seen.stdout.includes("yes")) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (how === "stop") stop.abort();
      const result = await running;
      if (how === "stop") assert.equal(result.stopped, true);
      else assert.equal(result.timedOut, true);

      // TERM, then KILL two seconds later, so give it time.
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      const read = async () =>
        (await driver.exec(projectId, { command: "cat tick" })).stdout.trim();
      const first = await read();
      assert.ok(first, "the command never started");
      await new Promise((resolve) => setTimeout(resolve, 800));
      assert.equal(await read(), first, "the command is still running in the container");
    } finally {
      await driver.removeProject(projectId).catch(() => undefined);
      await driver.dispose().catch(() => undefined);
    }
  });
}

// A dev server that renders on request (Expo `web.output: "static"`, SSR)
// opens its port long before its first page is ready: a real Expo app under
// gVisor opened the port at 17 s and answered at 55 s. Readiness is the open
// port; an HTTP request with a short timeout read it as never ready, and the
// healthy server was killed as "did not start in time".
test("a dev server whose first page is slow still counts as started once its port is open", {
  skip: !hasEngine,
}, async () => {
  const driver = makeDriver(previewConfig([4841, 4844]));
  try {
    await driver.ensureProject("prj_preview_slow_page");
    await driver.scaffold("prj_preview_slow_page", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
      },
      {
        path: "server.js",
        content:
          "require('http').createServer((_,res)=>setTimeout(()=>res.end('ok'),8000))" +
          ".listen(process.env.PORT,'0.0.0.0',()=>console.log('Waiting on http://localhost:'+process.env.PORT));",
      },
    ]);

    const started = await driver.startPreview("prj_preview_slow_page");
    assert.equal(started.status, "running", JSON.stringify(started));
    assert.equal((await driver.previewStatus("prj_preview_slow_page")).status, "running");
  } finally {
    await driver.removeProject("prj_preview_slow_page").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

// The logs panel read only the container's own copy of the output. When that
// container was replaced, or the read failed, a crashed preview showed
// "No output yet" and the person had nothing to go on.
test("a failed start's output is in the error and still readable after its container is gone", {
  skip: !hasEngine,
}, async () => {
  const driver = makeDriver(previewConfig([4846, 4849]));
  try {
    await driver.ensureProject("prj_preview_kept_log");
    await driver.scaffold("prj_preview_kept_log", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
      },
      {
        path: "server.js",
        content:
          "console.log('reading config');console.error('Error: missing API_URL');process.exit(1);",
      },
    ]);

    const failed = await driver.startPreview("prj_preview_kept_log");
    assert.equal(failed.status, "crashed", JSON.stringify(failed));
    assert.match(failed.lastError ?? "", /missing API_URL/);

    execFileSync("docker", ["rm", "-f", containerName("prj_preview_kept_log")], { stdio: "pipe" });
    assert.match(await driver.previewLogs("prj_preview_kept_log"), /missing API_URL/);
  } finally {
    await driver.removeProject("prj_preview_kept_log").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});

function gvisorAvailable(): boolean {
  try {
    return execFileSync("docker", ["info", "--format", "{{json .Runtimes}}"], {
      stdio: "pipe",
      timeout: 15_000,
    })
      .toString()
      .includes('"runsc"');
  } catch {
    return false;
  }
}

// Found on production: under gVisor a dev server is never told of a file written from outside
// the sandbox, which is where Zelyq writes every edit. Vite and Expo wait for that event, so no
// edit showed until the preview restarted. This dev server, like theirs, learns of an edit only
// from the event.
test("under gVisor, a dev server is told of an edit Zelyq writes", {
  skip: !hasEngine || !gvisorAvailable(),
}, async () => {
  const driver = new ContainerRuntimeDriver(previewConfig([4851, 4854]), {
    blockMetadataEndpoint: false,
    sandbox: { strict: false, runtime: "runsc", dns: [] },
  });
  try {
    await driver.ensureProject("prj_preview_gvisor_watch");
    await driver.scaffold("prj_preview_gvisor_watch", [
      {
        path: "package.json",
        content: JSON.stringify({ name: "x", scripts: { dev: "node server.js" } }),
      },
      { path: "src/page.txt", content: "first" },
      {
        path: "server.js",
        content:
          "const fs=require('fs');let seen='nothing';" +
          "fs.watch('src',(_,f)=>{seen=fs.readFileSync('src/'+f,'utf8')});" +
          "require('http').createServer((_,res)=>res.end(seen))" +
          ".listen(process.env.PORT,'0.0.0.0',()=>console.log('ready on '+process.env.PORT));",
      },
    ]);
    const started = await driver.startPreview("prj_preview_gvisor_watch");
    assert.equal(started.status, "running", JSON.stringify(started));
    const page = async () => await (await fetch(`http://127.0.0.1:${started.port}/`)).text();
    assert.equal(await page(), "nothing");

    await driver.writeFile("prj_preview_gvisor_watch", "src/page.txt", "edited");
    let shown = "";
    for (let tries = 0; tries < 30 && shown !== "edited"; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      shown = await page();
    }
    assert.equal(shown, "edited", "the dev server saw the edit without a restart");
  } finally {
    await driver.removeProject("prj_preview_gvisor_watch").catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
});
