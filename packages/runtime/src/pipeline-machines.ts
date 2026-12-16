import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import type { Readable } from "node:stream";
import { commandErrorReason, ZelyqError } from "@zelyq/core";
import {
  ensureSandbox,
  NO_SANDBOX,
  type SandboxOptions,
  sandboxNetworkArgs,
  sandboxRunArgs,
} from "./sandbox.js";

/**
 * Where a pipeline's steps run when they do not run over SSH: the server's
 * own "local" runner. The pipeline engine treats this exactly like an SSH
 * machine — it hands over a command and a stdin, and gets output and an exit
 * code back — so every step script is the same on both.
 *
 * Two kinds:
 *
 * - **container** (the default): a fresh container per run, removed when the
 *   run ends. Nothing on the server is mounted into it; an app's files reach
 *   it through stdin. It shares the projects' network so the same egress
 *   rules — including the cloud-metadata block — apply.
 * - **host**: straight on the server, as the user Zelyq runs as. Only for an
 *   instance whose admin turned it on, on a machine they trust with it.
 */

export interface PipelineExecOptions {
  stdin?: string | Buffer | Readable;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  signal?: AbortSignal;
}

export interface PipelineMachine {
  os: "linux" | "macos" | "windows";
  /** The run's folder on that machine. */
  workspace: string;
  exec(command: string, options?: PipelineExecOptions): Promise<{ code: number | null }>;
  close(): Promise<void>;
  /** The container's name, for the local runner in a container. */
  container?: string;
}

/** Projects' network — see `container.ts`; its firewall rules cover this too. */
const PROJECT_NETWORK = "zelyq-projects";
const RUN_LABEL = "zelyq.pipeline-run";
/** Which Zelyq started a container: two on one host must not clean up each other's runs. */
const INSTANCE_LABEL = "zelyq.instance";

function pipe(child: ChildProcess, options: PipelineExecOptions): Promise<{ code: number | null }> {
  return new Promise((resolve) => {
    const onAbort = () => child.kill("SIGKILL");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => options.onStdout?.(chunk));
    child.stderr?.on("data", (chunk: Buffer) => options.onStderr?.(chunk));
    child.on("error", (error) => {
      options.onStderr?.(Buffer.from(`${error.message}\n`));
    });
    child.on("close", (code) => {
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ code });
    });
    const input = options.stdin;
    child.stdin?.on("error", () => undefined);
    if (input === undefined) child.stdin?.end();
    else if (typeof input === "string" || Buffer.isBuffer(input)) child.stdin?.end(input);
    else if (child.stdin) input.pipe(child.stdin);
  });
}

function capture(
  command: string,
  args: string[],
  timeoutMs = 30_000,
  env?: Record<string, string>,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, out: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

/** Whether a container engine answers on this server. */
export async function containerEngineAvailable(engine = "docker"): Promise<boolean> {
  return (await capture(engine, ["version", "--format", "{{.Server.Version}}"], 10_000)).code === 0;
}

/**
 * The image an Android build runs in on the local runner: Node, Java 17 and
 * the Android SDK already there, so a build does not download them every run
 * (a fresh container keeps nothing). Built on this server the first time an
 * Android build needs it; there is no registry to pull it from. The tag's
 * last part changes whenever the file does, so a server builds the new one.
 * Gradle fetches any other SDK part or NDK an app asks for, into the image's
 * SDK folder. `docker/android-build.Dockerfile` is the copy a person reads.
 */
export const ANDROID_BUILD_IMAGE = "zelyq/android-build:node22-jdk17-sdk36-1";

export const ANDROID_BUILD_DOCKERFILE = `FROM node:22-bookworm
RUN apt-get update \\
    && apt-get install --no-install-recommends -y openjdk-17-jdk-headless unzip \\
    && rm -rf /var/lib/apt/lists/* \\
    && ln -s "$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")" /opt/java
ENV JAVA_HOME=/opt/java \\
    ANDROID_HOME=/opt/android-sdk \\
    ANDROID_SDK_ROOT=/opt/android-sdk \\
    PATH=$PATH:/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools
RUN mkdir -p /opt/android-sdk/cmdline-tools \\
    && curl -fsSL -o /tmp/tools.zip https://dl.google.com/android/repository/commandlinetools-linux-13114758_latest.zip \\
    && unzip -q /tmp/tools.zip -d /opt/android-sdk/cmdline-tools \\
    && mv /opt/android-sdk/cmdline-tools/cmdline-tools /opt/android-sdk/cmdline-tools/latest \\
    && rm /tmp/tools.zip \\
    && (yes | sdkmanager --licenses >/dev/null) \\
    && sdkmanager --install "platform-tools" "platforms;android-36" "build-tools;36.0.0" "ndk;27.1.12297006" "cmake;3.22.1" >/dev/null
# One JVM per build, room for React Native's native code, and Gradle's own task cache.
RUN mkdir -p /root/.gradle \\
    && printf '%s\\n' \\
        'org.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g -Dfile.encoding=UTF-8' \\
        'org.gradle.daemon=false' \\
        'org.gradle.parallel=true' \\
        'org.gradle.caching=true' \\
        'kotlin.daemon.jvmargs=-Xmx2g' \\
        > /root/.gradle/gradle.properties
`;

const imageBuilds = new Map<string, Promise<void>>();

/**
 * Builds `image` from `dockerfile` unless this server already has it. One
 * build at a time per image; a failed build is tried again next time.
 */
export function ensurePipelineImage(
  image: string,
  dockerfile: string,
  engine = "docker",
  timeoutMs = 45 * 60_000,
): Promise<void> {
  let pending = imageBuilds.get(image);
  if (!pending) {
    pending = (async () => {
      if ((await capture(engine, ["image", "inspect", image], 30_000)).code === 0) return;
      const context = await fs.mkdtemp(`${os.tmpdir()}/zelyq-image-`);
      try {
        await fs.writeFile(`${context}/Dockerfile`, dockerfile, "utf8");
        const built = await capture(
          engine,
          ["build", "-t", image, "-f", `${context}/Dockerfile`, context],
          timeoutMs,
        );
        if (built.code !== 0) {
          throw new ZelyqError(
            "runtime_unavailable",
            `Could not build the image ${image}: ${commandErrorReason(built.out)}`,
          );
        }
      } finally {
        await fs.rm(context, { recursive: true, force: true }).catch(() => undefined);
      }
    })();
    imageBuilds.set(image, pending);
    // Asked again later, it looks again (the image may have been removed).
    const forget = () => imageBuilds.delete(image);
    pending.then(forget, forget);
  }
  return pending;
}

export interface PipelineContainerOptions {
  runId: string;
  /** This Zelyq's identity, so it only ever removes its own containers. */
  instance: string;
  image: string;
  engine?: string;
  memory?: string;
  cpus?: string;
  /** The strict sandbox: gVisor, and the sandbox network behind the firewall. */
  sandbox?: SandboxOptions;
}

/** A fresh container for one run. */
export async function startPipelineContainer(
  options: PipelineContainerOptions,
): Promise<PipelineMachine> {
  const engine = options.engine ?? "docker";
  const name = `zelyq-run-${options.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(-24)}`;
  const sandbox = options.sandbox ?? NO_SANDBOX;
  let networkName = PROJECT_NETWORK;
  if (sandbox.strict) {
    // Fails closed: no run without gVisor and the firewall. Each run gets a
    // network of its own, named like its container, from the start: gVisor
    // cannot join a network after it started, so its services join this one.
    await ensureSandbox(engine, sandbox);
    await capture(engine, ["network", "rm", name], 30_000);
    const created = await capture(
      engine,
      [
        "network",
        "create",
        ...sandboxNetworkArgs(name, sandbox),
        "--label",
        `${RUN_LABEL}=${options.runId}`,
        "--label",
        `${INSTANCE_LABEL}=${options.instance}`,
        name,
      ],
      30_000,
    );
    if (created.code !== 0) {
      throw new ZelyqError(
        "runtime_unavailable",
        `Could not create the run's network: ${commandErrorReason(created.out)}`,
      );
    }
    networkName = name;
  }
  const network =
    sandbox.strict ||
    (await capture(engine, ["network", "inspect", PROJECT_NETWORK], 10_000)).code === 0;
  const started = await capture(
    engine,
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "--label",
      `${RUN_LABEL}=${options.runId}`,
      "--label",
      `${INSTANCE_LABEL}=${options.instance}`,
      "--init",
      "--security-opt",
      "no-new-privileges",
      "--cap-drop",
      "NET_RAW",
      "--pids-limit",
      "4096",
      "--memory",
      options.memory ?? "4g",
      "--cpus",
      options.cpus ?? "2",
      ...(network ? ["--network", networkName] : []),
      ...(await sandboxRunArgs(sandbox)),
      "--entrypoint",
      "tail",
      options.image,
      "-f",
      "/dev/null",
    ],
    // A first run pulls the image.
    600_000,
  );
  if (started.code !== 0) {
    if (sandbox.strict) await capture(engine, ["network", "rm", name], 30_000);
    throw new ZelyqError(
      "runtime_unavailable",
      `The local runner could not start a container from ${options.image}: ${commandErrorReason(started.out)}`,
    );
  }
  return {
    os: "linux",
    workspace: "/zelyq/run",
    container: name,
    exec: (command, execOptions = {}) =>
      pipe(
        spawn(engine, ["exec", "-i", name, "sh", "-c", command], {
          stdio: ["pipe", "pipe", "pipe"],
        }),
        execOptions,
      ),
    close: async () => {
      await capture(engine, ["rm", "-f", name], 60_000);
      if (sandbox.strict) await capture(engine, ["network", "rm", name], 30_000);
    },
  };
}

/** Removes run containers a previous server process left behind. */
export async function removeStalePipelineContainers(
  instance: string,
  engine = "docker",
): Promise<number> {
  const listed = await capture(
    engine,
    [
      "ps",
      "-aq",
      "--filter",
      `label=${RUN_LABEL}`,
      "--filter",
      `label=${INSTANCE_LABEL}=${instance}`,
    ],
    15_000,
  );
  if (listed.code !== 0) return 0;
  const ids = listed.out.split(/\s+/).filter(Boolean);
  if (ids.length > 0) await capture(engine, ["rm", "-f", ...ids], 60_000);
  // Service networks of runs that never finished.
  const networks = await capture(
    engine,
    ["network", "ls", "-q", "--filter", `label=${INSTANCE_LABEL}=${instance}`],
    15_000,
  );
  const networkIds = networks.code === 0 ? networks.out.split(/\s+/).filter(Boolean) : [];
  if (networkIds.length > 0) await capture(engine, ["network", "rm", ...networkIds], 30_000);
  return ids.length;
}

/**
 * Runs on the server itself. Each command gets its own process group, so the
 * stop command a step records can end everything it started.
 */
export async function hostPipelineMachine(workspace: string): Promise<PipelineMachine> {
  await fs.mkdir(workspace, { recursive: true });
  const platform = os.platform();
  return {
    os: platform === "win32" ? "windows" : platform === "darwin" ? "macos" : "linux",
    workspace,
    exec: (command, execOptions = {}) =>
      pipe(
        spawn(command, {
          shell: true,
          cwd: workspace,
          detached: platform !== "win32",
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        }),
        execOptions,
      ),
    close: async () => undefined,
  };
}

export interface ServiceSpec {
  name: string;
  image: string;
  env: Record<string, string>;
  port: number;
}

/**
 * Service containers (a database, a cache) for one run. Beside the local
 * runner's container they share a network of their own with it, and the run
 * reaches each by its name; on the server itself (no run container) each
 * port is published on 127.0.0.1 only. Nothing outside reaches them.
 * Values go to Docker as variables of its own process, never as arguments.
 */
export async function startServiceContainers(input: {
  runId: string;
  /** The run's container; absent when the run is on the server itself. */
  runContainer?: string;
  instance: string;
  services: ServiceSpec[];
  engine?: string;
  sandbox?: SandboxOptions;
}): Promise<{ hosts: Record<string, { host: string; port: number }>; stop(): Promise<void> }> {
  const engine = input.engine ?? "docker";
  const sandbox = input.sandbox ?? NO_SANDBOX;
  if (sandbox.strict) {
    // Services are images a team chose: the same sandbox as its run. On the
    // server itself (no run container) is refused before this in strict mode.
    if (!input.runContainer) throw new Error("Services need the run's container here.");
    await ensureSandbox(engine, sandbox);
  }
  const short = input.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(-24);
  // Strict: the run's own network, made with its container (see startPipelineContainer).
  const shared = sandbox.strict;
  const network = input.runContainer ? (shared ? input.runContainer : `zelyq-run-${short}`) : null;
  const names: string[] = [];
  const stop = async () => {
    if (names.length) await capture(engine, ["rm", "-f", ...names], 60_000);
    if (network && input.runContainer && !shared) {
      await capture(engine, ["network", "disconnect", "-f", network, input.runContainer], 30_000);
      await capture(engine, ["network", "rm", network], 30_000);
    }
  };
  if (network && input.runContainer && !shared) {
    const created = await capture(
      engine,
      [
        "network",
        "create",
        "--internal",
        "--label",
        `${RUN_LABEL}=${input.runId}`,
        "--label",
        `${INSTANCE_LABEL}=${input.instance}`,
        network,
      ],
      30_000,
    );
    if (created.code !== 0)
      throw new Error(`Could not create the run's network: ${created.out.trim()}`);
    const connected = await capture(
      engine,
      ["network", "connect", network, input.runContainer],
      30_000,
    );
    if (connected.code !== 0) {
      await stop();
      throw new Error(`Could not join the run's network: ${connected.out.trim()}`);
    }
  }
  const hosts: Record<string, { host: string; port: number }> = {};
  for (const service of input.services) {
    const name = `zelyq-svc-${short}-${service.name}`;
    names.push(name);
    const started = await capture(
      engine,
      [
        "run",
        "-d",
        "--rm",
        "--name",
        name,
        "--label",
        `${RUN_LABEL}=${input.runId}`,
        "--label",
        `${INSTANCE_LABEL}=${input.instance}`,
        ...(network
          ? ["--network", network, "--network-alias", service.name]
          : ["-p", `127.0.0.1::${service.port}`]),
        ...Object.keys(service.env).flatMap((key) => ["-e", key]),
        ...(await sandboxRunArgs(sandbox)),
        service.image,
      ],
      600_000,
      service.env,
    );
    if (started.code !== 0) {
      await stop();
      throw new Error(
        `The service ${service.name} (${service.image}) did not start: ${commandErrorReason(started.out)}`,
      );
    }
    if (network && sandbox.strict) {
      // gVisor cannot use Docker's name server: the run reaches the service
      // by its address, and its name is written into the run's /etc/hosts.
      const inspected = await capture(
        engine,
        [
          "inspect",
          "--format",
          `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
          name,
        ],
        15_000,
      );
      const address = inspected.out.trim();
      if (inspected.code !== 0 || !/^\d+\.\d+\.\d+\.\d+$/.test(address)) {
        await stop();
        throw new Error(`Could not find the address of the service ${service.name}.`);
      }
      await capture(
        engine,
        [
          "exec",
          "-u",
          "0",
          input.runContainer as string,
          "sh",
          "-c",
          'printf "%s %s\\n" "$1" "$2" >> /etc/hosts',
          "sh",
          address,
          service.name,
        ],
        15_000,
      );
      hosts[service.name] = { host: address, port: service.port };
      continue;
    }
    if (network) {
      hosts[service.name] = { host: service.name, port: service.port };
      continue;
    }
    const published = await capture(engine, ["port", name, `${service.port}/tcp`], 15_000);
    const port = Number(/:(\d+)\s*$/m.exec(published.out.trim().split("\n")[0] ?? "")?.[1]);
    if (published.code !== 0 || !port) {
      await stop();
      throw new Error(`Could not find the port of the service ${service.name}.`);
    }
    hosts[service.name] = { host: "127.0.0.1", port };
  }
  return { hosts, stop };
}
