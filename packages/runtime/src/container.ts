import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FileContent, FileEntry, Preview, Snapshot } from "@zelyq/core";
import { NODE_MAJOR, ZelyqError } from "@zelyq/core";
import {
  agentCommandEnv,
  announcedPort,
  clearPreviewRecord,
  detectDevCommand,
  LocalRuntimeDriver,
  PREVIEW_READY_TIMEOUT_MS,
  previewLogFile,
  readPreviewRecord,
  recordedPreviewPorts,
  runCaptured,
  stoppedPreview,
  writePreviewRecord,
} from "./local.js";
import {
  cleanProcessEnv,
  installManagedDependencies,
  MANAGED_CAPABILITY,
  managedCapabilities,
  managedStatus,
  managedUnsupported,
  needsPython,
  PREVIEW_POSTGRES_CAPABILITY,
  prepareManagedRuntime,
  RUNTIME_CONTRACT_CAPABILITY,
  readRuntimeManifest,
} from "./managed.js";
import { allocatePort, previewUrl, releasePort } from "./ports.js";
import { PreviewDatabases, withDatabaseEnv } from "./preview-database.js";
import { looksOutOfMemory, oomKillCount, outOfMemoryMessage } from "./preview-failure.js";
import {
  ensureSandbox,
  ensureSandboxNetwork,
  isPlainRuntime,
  NO_SANDBOX,
  SANDBOX_NETWORK,
  type SandboxOptions,
  sandboxRunArgs,
  withFirewallHelper,
} from "./sandbox.js";
import type {
  ExecOptions,
  ExecResult,
  ListOptions,
  PreviewOptions,
  ProjectRuntime,
  RuntimeConfig,
  RuntimeDriver,
  RuntimeHealth,
  ScaffoldFile,
} from "./types.js";

/**
 * Agent commands and the dev server both run inside a container, one per
 * project.
 *
 * Zelyq runs code a language model wrote. Until now that code ran as the
 * server's own user — `SECURITY.md` says so plainly — which is why the product
 * has only ever been safe for one trusted developer on one machine.
 *
 * **The container is an execution jail, not a storage layer.** Of the twenty
 * methods on `RuntimeDriver`, exactly two spawn a process — `exec` and
 * `startPreview` — and both do it inside the container now. The rest read and
 * write files under the project root, and they keep doing that on the host,
 * directly and unchanged, against a directory the container has bind-mounted.
 * Reimplementing the filesystem across a container boundary would have been
 * weeks of work and a new class of bug for no benefit.
 *
 * Composition rather than inheritance. Inheritance would need six private
 * fields made protected and a `readonly kind` widened on the base class, to
 * save a dozen one-line delegations. The delegations are also honest: what is
 * isolated, and what is not, is visible in this file rather than implied by
 * what a subclass forgot to override.
 *
 * The preview has no live child-process object to hold the way the local
 * driver's does — `startPreview` runs the dev server detached via `docker
 * exec` and returns, so status is always *derived*: from the on-disk record
 * `local.ts` already writes, and a liveness/readiness check run through
 * `docker exec` rather than the host's own pid table or a host-side port
 * probe. The second of those was not assumed to work — a host-side TCP
 * connect to the published port turned out to succeed the moment the
 * container exists, whether or not anything inside is listening, because
 * `docker-proxy` accepts the handshake itself. See `probeInContainer`.
 *
 * Project containers share one dedicated network with inter-container
 * communication disabled, rather than Docker's default bridge. On the default
 * bridge one project's container can reach another's — connect to its internal
 * IP and port directly, no publishing required — which is a cross-*tenant*
 * leak on a multi-project deployment. `enable_icc=false` closes it while
 * leaving each container's own route to the real internet untouched.
 *
 * The cloud metadata endpoint (169.254.169.254) is blocked by default, the
 * same way and for the same reason — see `installMetadataBlock`.
 *
 * ## What this does not do by default
 *
 * **General egress is not filtered.** A container can still reach anything
 * else on the internet and the host's own network. An operator who wants
 * that closed can opt into `egressAllowlist` — a default-deny rule with an
 * `ipset`-backed allow list the *operator* supplies and maintains. Zelyq
 * does not ship or maintain a default list of "what a project needs":
 * `registry.npmjs.org` alone resolves to a dozen Cloudflare addresses that
 * are not a fixed fact Zelyq could promise to keep current. Off by default;
 * on is a deliberate, narrower choice than it sounds.
 */

/**
 * The base every project container is built on. Not used directly: it has no
 * git, no ca-certificates and no ssh, so `DEFAULT_IMAGE` below is this plus
 * those — see `docker/sandbox.Dockerfile`. Kept here as the fallback for a
 * host that cannot build that image.
 */
/**
 * `--env NAME` for each variable, never `--env NAME=value`.
 *
 * Given a bare name, docker and podman read the value from their own
 * environment, so we hand it over through the spawn's env instead of the
 * command line. A project's backend configuration travels this way — database
 * URLs and API keys — and an argv is world-readable on the host: `ps auxww`, or
 * `/proc/<pid>/cmdline`, for any local user, plus the engine daemon's own
 * request log. The local driver already passes env by inheritance; this keeps
 * the container path from being the weaker one.
 */
function envNameArgs(env: Record<string, string>): string[] {
  return Object.keys(env).flatMap((key) => ["--env", key]);
}

const BASE_IMAGE = `node:${NODE_MAJOR}-bookworm-slim`;
/**
 * What a project container actually runs, unless the operator names their own
 * with `ZELYQ_CONTAINER_IMAGE`. Built on demand by `ensureImage` the first
 * time a container is created — there is no registry to pull it from.
 *
 * This exists because of a bug worth not reintroducing: project containers
 * ran on `BASE_IMAGE` directly, which does not ship git, so every
 * server-orchestrated git command inside one failed with "git: command not
 * found". `ensureGitRepo` and `commitTurn` are deliberately best-effort in
 * `gateway.ts`, so the failure was silent — a project simply never had a git
 * repository or a single commit — and the first anyone heard of it was a push
 * failing with git's own "command not found".
 */
// The tag's last part changes whenever SANDBOX_DOCKERFILE does: the image is
// built only when its tag is missing, so an install keeps the old one forever
// otherwise. -2 added curl, which the image and API tools run inside the
// project (they failed with "curl: command not found", 5 of 5 recorded). The
// Node major is in the tag, so a new one builds a new image.
const DEFAULT_IMAGE = `zelyq/sandbox:node${NODE_MAJOR}-python311-2`;
/**
 * Kept in step with `docker/sandbox.Dockerfile` — that file is the copy a
 * person reads and can build by hand; this is the copy the runtime builds
 * from, embedded so a build never depends on where the Zelyq source happens
 * to be on disk (a published package, a container, a moved checkout).
 */
const SANDBOX_DOCKERFILE = `FROM ${BASE_IMAGE}
COPY --from=ghcr.io/astral-sh/uv:0.12.16 /uv /bin/uv

RUN apt-get update \\
    && apt-get install --no-install-recommends -y \\
        git curl \\
        ca-certificates \\
        openssh-client python3 python3-venv \\
    && rm -rf /var/lib/apt/lists/*
`;

function normalizePreviewPort(port: number | undefined): number | undefined {
  if (port === undefined) return undefined;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw ZelyqError.badRequest("Invalid preview port. Expected an integer between 1 and 65535.");
  }
  return port;
}
const DEFAULT_MEMORY = "2g";
const DEFAULT_CPUS = "2";
const DEFAULT_PIDS = 512;
/**
 * One network, shared by every project this driver ever creates a container
 * for — including across separate Zelyq processes on the same host. Sharing
 * it is safe rather than a shortcut: `enable_icc=false` only ever removes
 * reachability, never grants it, so two unrelated Zelyq instances on one
 * machine are no worse off sharing this network than each having their own.
 */
const DEFAULT_NETWORK = "zelyq-projects";
/** Long enough for `docker run` to pull on a cold cache. */
const ENGINE_TIMEOUT_MS = 300_000;
/**
 * Longer than `ENGINE_TIMEOUT_MS`: building the sandbox image runs `apt-get`
 * against a Debian mirror, which on a slow link is comfortably slower than
 * pulling a layer. Paid once per host, not once per project.
 */
const IMAGE_BUILD_TIMEOUT_MS = 600_000;
/** How long a health check waits for the sandbox image before answering without it. */
const IMAGE_BUILD_WAIT_MS = 2_000;
/**
 * The cloud instance metadata address. AWS, Azure, DigitalOcean, Oracle Cloud
 * and GCP all converge on this one link-local IP — documented, stable
 * provider behaviour, not something specific to any one of them. On most
 * providers it will hand a request for it credentials for the instance
 * itself, no authentication required.
 */
const METADATA_ADDRESS = "169.254.169.254/32";
/**
 * One set, shared the same way `DEFAULT_NETWORK` is: two Zelyq instances on
 * one host sharing this name end up with the union of both allowlists, which
 * is the same "removes reachability, never grants surprise reachability
 * beyond what either operator asked for" shape `DEFAULT_NETWORK`'s sharing
 * already relies on — not a gap introduced here.
 */
const EGRESS_ALLOW_SET = "zelyq-egress-allow";
/**
 * DNS TTLs are not a promise a firewall should trust — this is a fixed
 * republish instead. Five minutes: frequent enough that a CDN reshuffling
 * its addresses is noticed soon, infrequent enough that a helper container
 * is not churning constantly for a list that rarely changes.
 */
const EGRESS_REFRESH_INTERVAL_MS = 5 * 60_000;
/**
 * How long a resolved address stays allowed after its most recent sighting —
 * an `ipset` per-entry timeout, not the refresh interval above. Deliberately
 * a multiple of it, not equal to it: checked live. that a
 * single refresh's resolution is a *sample* of a round-robin pool, not the
 * complete truth. Three independent queries for `github.com`, minutes
 * apart, returned three different addresses, each one stable for repeated
 * queries within that same short window. A one-shot "replace the allowed
 * set with whatever this refresh happened to resolve" design — what this
 * had before — drops an address the moment one refresh doesn't happen to
 * re-sample it, which is indistinguishable from that address going bad.
 * Three refresh cycles of silence is the signal actually worth acting on.
 */
const EGRESS_ALLOW_TIMEOUT_SECONDS = (EGRESS_REFRESH_INTERVAL_MS / 1000) * 3;

export interface ContainerOptions {
  image?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  /** The `docker` binary, or a drop-in such as `podman`. */
  engine?: string;
  /** The network project containers attach to. Rarely worth changing. */
  network?: string;
  /**
   * Whether to block containers from reaching the cloud metadata endpoint.
   * On by default. See the class doc for why this exists and what it does
   * and does not do — it is the one thing this driver does that reaches past
   * objects Zelyq itself creates and destroys,
   * and disabling it is a legitimate choice for an operator who manages their
   * own firewall and does not want an out-of-band tool touching it.
   */
  blockMetadataEndpoint?: boolean;
  /**
   * Hostnames project containers are allowed to reach; everything else on
   * the internet is default-denied. Unset or empty (the default): nothing
   * changes, egress is unfiltered as it always has been. There is no
   * Zelyq-maintained default list — see the class doc for why: a list Zelyq
   * owns is a promise about addresses it does not control and
   * cannot keep current, and getting it wrong breaks a real install rather
   * than failing safely. This is the operator's list, for the operator's
   * deployment.
   */
  egressAllowlist?: string[];
  /**
   * The strict sandbox (managed servers): gVisor, the `zelyq-sandbox`
   * network behind Zelyq's firewall, and nothing starts until both are in
   * place. See sandbox.ts.
   */
  sandbox?: SandboxOptions;
  /**
   * Leave project containers, and the previews running in them, alone when
   * this process shuts down; the next process adopts them from their records.
   *
   * Off (the default), the driver removes every container it started, which
   * is right on one person's machine: closing Zelyq leaves nothing running.
   * On a server other people use it is wrong: every deploy restarts Zelyq,
   * and every visitor's preview went down with it. That server turns this on
   * (`ZELYQ_PREVIEWS_SURVIVE_RESTART=true`).
   */
  keepPreviewsOnShutdown?: boolean;
  /** Memory a project's own PostgreSQL may use (see preview-database.ts). Default 256m. */
  databaseMemory?: string;
}

export class ContainerRuntimeDriver implements RuntimeDriver {
  readonly kind = "container" as const;

  private readonly local: LocalRuntimeDriver;
  private readonly workspaceDir: string;
  /** What the operator asked for, or `DEFAULT_IMAGE`. */
  private readonly image: string;
  /**
   * What containers are actually created from. Equal to `image` in every
   * normal case; falls back to `BASE_IMAGE` only when the sandbox image could
   * not be built — see `ensureImage`.
   */
  private resolvedImage: string;
  /** False when `ZELYQ_CONTAINER_IMAGE` named an image: then it is used as given. */
  private readonly imageIsDefault: boolean;
  /** Same memoisation shape as `networkReady` — see `ensureImage`. */
  private imageReady: Promise<void> | undefined;
  /**
   * Set when the sandbox image could not be built, so `health()` can say so.
   * Same "reported, not enforced" posture as `metadataBlockFailure`: a project
   * still opens, it just has no git inside it, and the operator is told.
   */
  private imageFailure: string | undefined;
  private readonly memory: string;
  private readonly cpus: string;
  private readonly pidsLimit: number;
  private readonly engine: string;
  private readonly network: string;
  private readonly sandbox: SandboxOptions;
  /** Why the strict sandbox is not ready, for `health()`. */
  private sandboxFailure: string | undefined;
  private readonly execTimeoutMs: number;
  private readonly portRange: [number, number];
  /** What the preview URL names — the address a browser on this machine reaches it at. */
  private readonly previewHost: string;
  /** What `--publish` binds to. Loopback for loopback previews; every interface otherwise. */
  private readonly previewBindHost: string;
  /** See `RuntimeConfig.previewUrlTemplate`. */
  private readonly previewUrlTemplate: string | undefined;
  /** Projects whose container this process has already started. */
  private readonly started = new Set<string>();
  /** Files written from the host that the dev server in the sandbox is about to be told of. */
  private readonly unannounced = new Map<string, Set<string>>();
  /** See `ContainerOptions.keepPreviewsOnShutdown`. */
  private readonly keepPreviewsOnShutdown: boolean;
  /**
   * Projects adopted in a container made from an older image, because a
   * preview was running in it. Replaced the next time that preview stops or
   * restarts, never while someone is looking at it.
   */
  private readonly outdated = new Set<string>();
  /** Commands running now in each project's container, from this process. */
  private readonly commandsRunning = new Map<string, number>();
  /** The id of each image name, as `docker image inspect` gave it: one look per name. */
  private readonly imageIds = new Map<string, Promise<string | null>>();
  /** The preview port published on that container, if any. */
  private readonly containerPort = new Map<string, number>();
  /**
   * A start that failed before any process existed to track — a bad install,
   * a container that would not come up. There is no pid and no record file for
   * either, so without this a repeat status check would report "stopped"
   * rather than repeating the reason, which is what `local.ts` avoids by
   * keeping a failed attempt in memory too.
   */
  private readonly lastFailure = new Map<string, Preview>();
  /**
   * Serialises operations that change what a project's container *is* —
   * create, recreate, destroy. Held only around the mutation itself, inside
   * `ensureContainer`/`destroyContainer` — never around a caller of those,
   * which is what keeps this safe to acquire from inside `withPreviewLock`
   * below without the two deadlocking each other.
   */
  private readonly locks = new Map<string, Promise<unknown>>();
  /**
   * Serialises `startPreview` and `stopPreview` for one project, so two
   * concurrent calls cannot both decide nothing is running and both spawn a
   * server. A separate map from `locks`, deliberately: `startPreview` runs
   * *inside* this lock and calls `exec`, which acquires `locks` internally —
   * the same lock nested inside itself would never resolve.
   */
  private readonly previewLocks = new Map<string, Promise<unknown>>();
  /**
   * Memoised so the network is created at most once per process rather than
   * once per project — `docker network create` on a name that already exists
   * is an error, not a no-op, so every caller has to share one attempt rather
   * than each trying its own. `undefined` until the first project needs it;
   * cleared on failure so a transient docker error does not permanently wedge
   * every container creation for the rest of the process's life.
   */
  private networkReady: Promise<void> | undefined;
  /** Same memoisation shape as `networkReady`, for the metadata-block rule. */
  private metadataBlockReady: Promise<void> | undefined;
  private readonly blockMetadataEndpoint: boolean;
  /**
   * Set when the block could not be installed, so `health()` can say so
   * rather than the failure being silent. A container is still allowed to
   * start without it — see the call site in `ensureContainer` for why.
   */
  private metadataBlockFailure: string | undefined;
  /** Empty means disabled — see `ContainerOptions.egressAllowlist`. */
  private readonly egressAllowlist: string[];
  /** Same memoisation shape as `networkReady`/`metadataBlockReady`. */
  private egressAllowlistReady: Promise<void> | undefined;
  /** Same visibility contract as `metadataBlockFailure` — surfaced, not enforced. */
  private egressAllowlistFailure: string | undefined;
  /** Cleared on `dispose()` so refreshing an allowlist never outlives this driver. */
  private egressRefreshTimer: NodeJS.Timeout | undefined;
  /**
   * Same memoisation shape as `egressAllowlistReady`, for the opposite case —
   * see `teardownEgressAllowlist` for why this exists at all.
   */
  private egressAllowlistTornDown: Promise<void> | undefined;
  /** Each project's own PostgreSQL, for a stack that asks for one. */
  private readonly databases: PreviewDatabases;

  constructor(config: RuntimeConfig, options: ContainerOptions = {}) {
    this.local = new LocalRuntimeDriver(config);
    this.workspaceDir = path.resolve(config.workspaceDir);
    this.execTimeoutMs = config.execTimeoutMs;
    this.portRange = config.previewPortRange;
    this.previewHost = config.previewHost || "127.0.0.1";
    this.previewBindHost =
      this.previewHost === "127.0.0.1" || this.previewHost === "localhost"
        ? "127.0.0.1"
        : "0.0.0.0";
    this.previewUrlTemplate = config.previewUrlTemplate || undefined;
    this.image = options.image ?? DEFAULT_IMAGE;
    this.imageIsDefault = options.image === undefined;
    this.resolvedImage = this.image;
    this.memory = options.memory ?? DEFAULT_MEMORY;
    this.cpus = options.cpus ?? DEFAULT_CPUS;
    this.pidsLimit = options.pidsLimit ?? DEFAULT_PIDS;
    this.engine = options.engine ?? "docker";
    this.sandbox = options.sandbox ?? NO_SANDBOX;
    this.network = options.network ?? (this.sandbox.strict ? SANDBOX_NETWORK : DEFAULT_NETWORK);
    this.blockMetadataEndpoint = options.blockMetadataEndpoint ?? true;
    this.keepPreviewsOnShutdown = options.keepPreviewsOnShutdown ?? false;
    this.egressAllowlist = (options.egressAllowlist ?? [])
      .map((hostname) => hostname.trim())
      .filter(Boolean);
    this.databases = new PreviewDatabases(
      (args, timeoutMs, env) => this.engineRun(args, timeoutMs, env),
      this.workspaceDir,
      () => sandboxRunArgs(this.sandbox),
      options.databaseMemory ? { memory: options.databaseMemory } : {},
    );
  }

  /**
   * The project's manifest, if it has a valid one. A broken manifest must not
   * stop commands from running: the agent fixes it with one.
   */
  private async manifestOrNull(projectId: string) {
    return await readRuntimeManifest(this, projectId).catch(() => null);
  }

  /** The project's database variables, starting the database if it is not running. */
  private async databaseFor(projectId: string): Promise<Record<string, string> | null> {
    const manifest = await this.manifestOrNull(projectId);
    if (!manifest?.database) return null;
    return await this.databases.ensure(projectId, containerName(projectId));
  }

  /** The address a browser should load a running preview at. */
  private previewUrlFor(port: number): string {
    return previewUrl(this.previewUrlTemplate, this.previewHost, port);
  }

  /**
   * Runs `fn` after every operation already queued for this project has
   * settled, and queues `fn` itself for whatever comes next. A prior failure
   * does not block the next operation — only its own caller sees the
   * rejection — which is why the queued tail swallows errors while the
   * returned promise does not.
   */
  private withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    return chained(this.locks, projectId, fn);
  }

  /** Same mechanism, the other map — see the field comments for why they differ. */
  private withPreviewLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    return chained(this.previewLocks, projectId, fn);
  }

  async health(): Promise<RuntimeHealth> {
    const local = await this.local.health();
    if (!local.ok) return { ...local, kind: this.kind };

    const probe = await this.engineRun(["version", "--format", "{{.Server.Version}}"], 10_000);
    if (probe.exitCode !== 0) {
      return {
        kind: this.kind,
        ok: false,
        detail:
          `${this.engine} is not usable: ${firstLine(probe.stderr) || firstLine(probe.stdout)}. ` +
          "Agent commands cannot run without a container engine.",
      };
    }
    // Reported, not enforced here: a firewall problem should not also make
    // the instance report unhealthy, or a project could not be created while
    // someone diagnoses it. See the call site in `ensureContainer`.
    // Only worth a word when it went wrong: a working sandbox image is
    // already named in `image ...` just above.
    const imageStatus = this.imageFailure
      ? `sandbox image FAILED, project containers have no git: ${this.imageFailure}`
      : null;
    const metadataStatus = !this.blockMetadataEndpoint
      ? "metadata block disabled"
      : this.metadataBlockFailure
        ? `metadata block FAILED: ${this.metadataBlockFailure}`
        : "metadata block on";
    const egressStatus =
      this.egressAllowlist.length === 0
        ? // A failed teardown means a previous run's rules may still be
          // active despite nothing being configured now — worth surfacing,
          // not the silent `null` an intentionally-unfiltered instance gets.
          this.egressAllowlistFailure
          ? `egress allowlist teardown FAILED, may still be restricting traffic: ${this.egressAllowlistFailure}`
          : null
        : this.egressAllowlistFailure
          ? `egress allowlist FAILED: ${this.egressAllowlistFailure}`
          : `egress allowlist on (${this.egressAllowlist.length} host${
              this.egressAllowlist.length === 1 ? "" : "s"
            })`;

    const sandboxStatus = !this.sandbox.strict
      ? null
      : this.sandboxFailure
        ? `strict sandbox NOT READY, no project can start: ${this.sandboxFailure}`
        : `strict sandbox on (${this.sandbox.runtime ?? "default runtime"})`;

    return {
      kind: this.kind,
      ok: true,
      detail:
        `${local.detail} · ${this.engine} ${firstLine(probe.stdout)} · image ${this.resolvedImage} · ` +
        (this.imageFailure ? `${imageStatus} · ` : "") +
        metadataStatus +
        (egressStatus ? ` · ${egressStatus}` : "") +
        (sandboxStatus ? ` · ${sandboxStatus}` : ""),
      version: process.version,
      capabilities: [
        RUNTIME_CONTRACT_CAPABILITY,
        PREVIEW_POSTGRES_CAPABILITY,
        ...(await this.managedCapabilities()),
      ],
    };
  }

  /**
   * Python capability belongs to the *image*, not this host: the default
   * sandbox carries uv, but `ZELYQ_CONTAINER_IMAGE` can point anywhere, so ask
   * the image rather than assume. Cached per resolved image — the probe costs
   * a container start.
   *
   * Zelyq's own image is built on first use, so it is built before it is
   * asked. Found in review: on a fresh install the probe ran first, Docker
   * went to the registry for a tag that only ever exists locally, and "no
   * Python" hid the stack.
   *
   * A health check does not wait out that build, though — it can take
   * minutes, and the first page load and the server's own health check hung
   * behind it. While it runs, the answer comes from what the image is built
   * to contain (`SANDBOX_DOCKERFILE` copies uv in), and is not cached. If
   * the build then fails, the fallback image is probed like any other, and a
   * Python preview is refused with the reason.
   */
  private async managedCapabilities(): Promise<string[]> {
    if (this.imageIsDefault) {
      let timer: NodeJS.Timeout | undefined;
      const built = await Promise.race([
        this.ensureImage().then(
          () => true,
          () => true,
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), IMAGE_BUILD_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (!built) return [MANAGED_CAPABILITY];
    }
    const image = this.resolvedImage;
    return managedCapabilities(`container:${this.engine}:${image}`, async () => {
      const probe = await this.engineRun(
        ["run", "--rm", "--network", "none", image, "uv", "--version"],
        30_000,
      );
      return probe.exitCode === 0;
    });
  }

  /**
   * A command inside the project's container.
   *
   * The environment comes from `agentCommandEnv`, the same source the local
   * driver uses, so the two cannot drift. `PATH` is deliberately *not* carried
   * over from the host — the container has its own node, and pointing at the
   * host's would name paths that do not exist inside it.
   */
  async exec(projectId: string, options: ExecOptions): Promise<ExecResult> {
    const { root } = await this.local.ensureProject(projectId);
    // Unlocked at this level on purpose: `ensureContainer` locks only the
    // create/recreate it may need to do, not the check, so an ordinary
    // command that finds a container already there pays nothing for it.
    await this.ensureContainer(projectId, root);

    // Refused rather than resolved on the host: a `cwd` that escaped the
    // project would be silently created inside the container, which reads as
    // an empty directory rather than as the error it is.
    const cwd = containerCwd(options.cwd);
    // Tests and migrations the agent runs need the project's database too.
    const database = await this.databaseFor(projectId);
    const env = database
      ? withDatabaseEnv(agentCommandEnv(options.env), database)
      : agentCommandEnv(options.env);

    // Killing `docker exec` stops the client, not the command: it carried on
    // inside the container after a timeout or Stop, still installing or
    // building. So the command runs in its own session and leaves its pid in a
    // file, and a run cut short kills that group in the container too.
    const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const pidFile = `/tmp/zelyq-exec-${runId}.pid`;
    const wrapper = `setsid /bin/bash -c "$1" & p=$!; echo $p > ${pidFile}; wait $p; c=$?; rm -f ${pidFile}; exit $c`;
    const name = containerName(projectId);
    const args = ["exec", "--workdir", cwd, ...envNameArgs(env)];
    args.push(name, "/bin/bash", "-c", wrapper, "zelyq-exec", options.command);
    const run = () =>
      runCaptured(this.engine, args, {
        timeoutMs: options.timeoutMs ?? this.execTimeoutMs,
        maxOutputBytes: options.maxOutputBytes ?? 200_000,
        // Values travel in our own environment, never in argv — see `envNameArgs`.
        env: { ...cleanProcessEnv(), ...env },
        ...(options.signal ? { signal: options.signal } : {}),
        onStop: () => {
          void this.engineRun(["exec", name, "bash", "-c", killByPidFile(pidFile)], 15_000).catch(
            () => undefined,
          );
        },
      });

    this.commandsRunning.set(projectId, (this.commandsRunning.get(projectId) ?? 0) + 1);
    try {
      const result = await run();
      // The other half of Zelyq (agent or server, each with its own driver)
      // may have replaced the container since this one last looked: forget
      // it, make sure there is one, and run the command once more. Docker
      // says this before the command starts, so it never runs twice.
      if (result.exitCode !== 0 && containerGone(result.stderr)) {
        this.started.delete(projectId);
        this.databases.forget(projectId);
        this.containerPort.delete(projectId);
        this.outdated.delete(projectId);
        await this.ensureContainer(projectId, root);
        if (database) await this.databaseFor(projectId);
        return await run();
      }
      return result;
    } finally {
      const left = (this.commandsRunning.get(projectId) ?? 1) - 1;
      if (left > 0) this.commandsRunning.set(projectId, left);
      else this.commandsRunning.delete(projectId);
    }
  }

  async removeProject(projectId: string): Promise<void> {
    await this.stopPreview(projectId).catch(() => undefined);
    await this.withProjectLock(projectId, () => this.destroyContainer(projectId));
    await this.databases.remove(projectId);
    this.lastFailure.delete(projectId);
    await this.local.removeProject(projectId);
  }

  async dispose(): Promise<void> {
    if (this.egressRefreshTimer) clearInterval(this.egressRefreshTimer);
    if (this.keepPreviewsOnShutdown) {
      // Containers with a preview running stay, and their records with them:
      // the next process finds them and adopts them (`ensureContainer`). The
      // rest go, as before, so a deploy does not leave idle containers behind.
      for (const projectId of [...this.started]) {
        if (this.commandsRunning.has(projectId)) continue;
        if (await this.previewRunsIn(projectId, containerName(projectId)).catch(() => true)) {
          continue;
        }
        await this.withProjectLock(projectId, () => this.destroyContainer(projectId)).catch(
          () => undefined,
        );
        await this.databases.stop(projectId);
      }
      await this.local.dispose();
      return;
    }
    // Sequential on purpose: a machine with many projects should not be asked
    // to tear down fifty containers at once while it is already shutting down.
    // A project's database stops with it; its data stays in its volume.
    for (const projectId of [...this.started]) {
      await this.withProjectLock(projectId, () => this.destroyContainer(projectId)).catch(
        () => undefined,
      );
      await this.databases.stop(projectId);
    }
    await this.local.dispose();
  }

  // -------------------------------------------------------------------------
  // Delegated to the host, unchanged. These read and write files under the
  // project root — the same directory the container has mounted — so there is
  // nothing to gain by routing them through it.
  // -------------------------------------------------------------------------

  ensureProject(projectId: string): Promise<ProjectRuntime> {
    return this.local.ensureProject(projectId);
  }
  scaffold(projectId: string, files: ScaffoldFile[]): Promise<void> {
    return this.local.scaffold(projectId, files);
  }
  listFiles(projectId: string, options?: ListOptions): Promise<FileEntry[]> {
    return this.local.listFiles(projectId, options);
  }
  readFile(projectId: string, path: string): Promise<FileContent> {
    return this.local.readFile(projectId, path);
  }
  async writeFile(
    projectId: string,
    path: string,
    content: string,
    encoding?: "utf8" | "base64",
  ): Promise<void> {
    await this.local.writeFile(projectId, path, content, encoding);
    this.announceChange(projectId, path);
  }
  async deleteFile(projectId: string, path: string): Promise<void> {
    await this.local.deleteFile(projectId, path);
    this.announceChange(projectId, parentOf(path));
  }
  createSnapshot(projectId: string, label: string): Promise<Snapshot> {
    return this.local.createSnapshot(projectId, label);
  }

  deleteSnapshot(projectId: string, snapshotId: string): Promise<void> {
    return this.local.deleteSnapshot(projectId, snapshotId);
  }
  restoreSnapshot(projectId: string, snapshotId: string): Promise<void> {
    return this.local.restoreSnapshot(projectId, snapshotId);
  }
  readSnapshotFile(projectId: string, snapshotId: string, path: string): Promise<FileContent> {
    return this.local.readSnapshotFile(projectId, snapshotId, path);
  }

  async restoreSnapshotFile(projectId: string, snapshotId: string, path: string): Promise<void> {
    await this.local.restoreSnapshotFile(projectId, snapshotId, path);
    this.announceChange(projectId, path);
  }

  /**
   * Files are written from the host, into the folder the container has mounted. Under plain
   * Docker the dev server inside is told at once and shows the edit. Under gVisor it is never
   * told: gVisor delivers no file events for changes made outside the sandbox (measured on
   * production: plain Docker saw the edit, gVisor saw nothing until it read the file again).
   * Vite, Metro and the rest wait for that event, so no edit showed until the preview restarted.
   *
   * Touching the changed file from inside the sandbox makes gVisor raise the event the dev server
   * is waiting for, and it reads the new content. Only under a runtime of its own (gVisor): plain
   * Docker already raises it, and a second event would only rebuild twice. Changes that come
   * close together are announced together, in one command.
   */
  private announceChange(projectId: string, file: string): void {
    // Tried whether or not this process has seen the container yet (previews outlive a
    // restart of Zelyq); with no container running, the command just fails.
    if (isPlainRuntime(this.sandbox.runtime)) return;
    const pending = this.unannounced.get(projectId);
    if (pending) {
      pending.add(file);
      return;
    }
    this.unannounced.set(projectId, new Set([file]));
    setTimeout(() => {
      const paths = [...(this.unannounced.get(projectId) ?? [])];
      this.unannounced.delete(projectId);
      const inside = paths
        .map((one) => path.posix.join(CONTAINER_WORKSPACE, path.posix.normalize(`/${one}`)))
        .filter((one) => one === CONTAINER_WORKSPACE || one.startsWith(`${CONTAINER_WORKSPACE}/`));
      if (inside.length === 0) return;
      void this.engineRun(
        ["exec", containerName(projectId), "touch", "-c", "--", ...inside],
        10_000,
      ).catch(() => undefined);
    }, 50).unref();
  }
  archive(projectId: string): Promise<Buffer> {
    return this.local.archive(projectId);
  }

  /**
   * The dev server, inside the container.
   *
   * There is no live child-process object to hold — the process is started
   * detached via `docker exec` and outlives this call — so status is always
   * derived, the same way `local.ts` derives it for a preview *another*
   * process started: from the on-disk record plus a liveness check, here
   * always run through `docker exec` rather than the host's own pid table.
   */
  async startPreview(projectId: string, options: PreviewOptions = {}): Promise<Preview> {
    return await this.withPreviewLock(projectId, async () => {
      const quick = await this.previewStatus(projectId);
      const previous = await readPreviewRecord(this.workspaceDir, projectId);
      if (
        (quick.status === "running" || quick.status === "starting") &&
        previous?.configurationRevision === options.configurationRevision
      )
        return quick;
      if (previous) {
        await this.killInContainer(containerName(projectId), previous.pid);
        await clearPreviewRecord(this.workspaceDir, projectId);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      // Kept on an older image only while its preview ran; that preview is
      // being replaced, so the container is too.
      await this.replaceIfOutdated(projectId);

      const { root } = await this.local.ensureProject(projectId);
      this.lastFailure.delete(projectId);
      const name = containerName(projectId);

      // A container to install into. No port needed yet — that is decided
      // once the install has succeeded, and asking for one here would recreate
      // the container twice on a project's very first preview.
      await this.ensureContainer(projectId, root);

      const manifest = await readRuntimeManifest(this, projectId);
      if (manifest) {
        if (
          needsPython(manifest) &&
          !(await this.managedCapabilities()).includes(MANAGED_CAPABILITY)
        ) {
          // Zelyq's own sandbox image carries uv, so this only happens on an
          // image the operator chose. Naming it is the useful thing to say —
          // the fix is in their Dockerfile, not on this host.
          return this.fail(
            projectId,
            managedUnsupported(
              `the ${this.resolvedImage} image`,
              "that image has no uv. Add it (see docker/sandbox.Dockerfile), or unset " +
                "ZELYQ_CONTAINER_IMAGE to use Zelyq's own sandbox, which includes it",
            ).message,
          );
        }
        await prepareManagedRuntime(root, manifest);
        try {
          await installManagedDependencies(this, projectId, root, manifest);
        } catch (error) {
          return this.fail(projectId, (error as Error).message);
        }
      }
      const hasModules = await fs
        .access(path.join(root, "node_modules"))
        .then(() => true)
        .catch(() => false);
      if (!manifest && !hasModules) {
        const install = await this.exec(projectId, {
          command: "npm install --no-audit --no-fund --include=dev",
          timeoutMs: 10 * 60_000,
        });
        if (install.exitCode !== 0) {
          // The install's output never reaches the dev server's log: kept, so
          // the logs panel shows why instead of "No output yet".
          const output = [install.stdout, install.stderr].filter(Boolean).join("\n");
          await this.keepLog(projectId, output);
          return this.fail(
            projectId,
            `Dependency install failed (exit ${install.exitCode}).${lastLines(output)}`,
          );
        }
      }

      const requestedPort = normalizePreviewPort(options.port);
      // Ports of previews that outlived the last process are taken even where
      // the engine does not hold them open on the host.
      const port =
        requestedPort ??
        (await allocatePort(this.portRange, await recordedPreviewPorts(this.workspaceDir)));
      // The container must have exactly this port published. If it does not —
      // the common case, since the install above did not ask for one — it is
      // recreated. Safe: nothing lives in the container's own layer.
      await this.ensureContainer(projectId, root, port);

      // Joined after the container that will run the preview exists: a
      // recreate leaves the database's network behind.
      let backendEnv = options.backendEnv ?? {};
      if (manifest?.database) {
        try {
          backendEnv = withDatabaseEnv(
            backendEnv,
            await this.databases.ensure(projectId, containerName(projectId)),
          );
        } catch (error) {
          releasePort(port);
          return this.fail(projectId, (error as Error).message);
        }
      }

      // Inside the container the server always binds every interface; it is
      // `--publish` above, not this flag, that decides what the host can
      // reach. Binding `previewBindHost` here would tell the process to listen
      // only on the container's own loopback or its own single address, which
      // is not the interface docker's forwarding arrives on.
      const command = manifest
        ? "exec node .zelyq/supervisor.mjs"
        : (options.command ?? (await detectDevCommand(root, port, "0.0.0.0")));
      const env: Record<string, string> = {
        ...previewCommandEnv(agentCommandEnv(options.env)),
        PORT: String(port),
        HOST: "0.0.0.0",
        ...(manifest ? { ZELYQ_BACKEND_ENV: JSON.stringify(backendEnv) } : {}),
      };

      // The container's count of processes the kernel killed for memory, before this start:
      // a rise after it means this dev server ran out of memory.
      const oomBefore = await this.oomKills(name);
      const stateBefore = await this.containerState(name);
      const spawned = await this.spawnDetached(name, command, env);
      if (!spawned.pid) {
        releasePort(port);
        return this.fail(
          projectId,
          `Could not start the dev server: ${spawned.detail || "no process id was reported"}`,
        );
      }

      const startedAt = new Date().toISOString();
      await fs
        .rm(previewLogFile(this.workspaceDir, projectId), { force: true })
        .catch(() => undefined);
      await writePreviewRecord(this.workspaceDir, projectId, {
        pid: spawned.pid,
        port,
        startedAt,
        ownerPid: process.pid,
        configurationRevision: options.configurationRevision,
      });

      // The same shape as `local.ts`: keep waiting on the port we assigned:
      // an announced *different* port shortens the remaining wait to three
      // seconds rather than confirming the other port is reachable, because
      // it is a diagnosis, not a redirect.
      const deadline = Date.now() + PREVIEW_READY_TIMEOUT_MS;
      let shortDeadline: number | null = null;
      let elsewhere: number | null = null;
      let ready = false;
      let died = false;
      for (let round = 0; Date.now() < (shortDeadline ?? deadline); round++) {
        if (await this.probeInContainer(name, port)) {
          ready = true;
          break;
        }
        // A dev server that died (killed for memory, a crash) is not waited on for minutes.
        if (round % 10 === 9 && !(await this.processAliveInContainer(name, spawned.pid))) {
          died = true;
          break;
        }
        if (elsewhere === null) {
          const log = await this.readLog(name);
          const announced = announcedPort(log);
          if (announced !== null && announced !== port) {
            elsewhere = announced;
            shortDeadline = Date.now() + 3_000;
          }
        }
        // Each iteration is already at least one `docker exec` round trip;
        // this just keeps a fast engine from spinning tighter than there is
        // any reason to.
        await new Promise((resolve) => setTimeout(resolve, 300));
      }

      if (ready) {
        return {
          projectId,
          status: "running",
          url: this.previewUrlFor(port),
          port,
          pid: spawned.pid,
          startedAt,
          lastError: null,
        };
      }

      // Whatever it is doing, it is not serving this preview. Left alive it
      // holds a container-internal port and a live pid a later status check
      // would read back as "still starting" — the same reason `local.ts`
      // kills the child on this path.
      await this.killInContainer(name, spawned.pid);
      releasePort(port);
      await clearPreviewRecord(this.workspaceDir, projectId);

      const oomAfter = await this.oomKills(name);
      const log = await this.readLog(name);
      // Docker's own record, readable after the container stopped: where the kernel kills every
      // process of a container out of memory (not only the largest), the container goes too, and
      // nothing inside it (its log, its count of kills) can be read any more.
      const stateAfter = await this.containerState(name);
      // Kept on the host: the container's own copy goes with the container
      // (the next start recreates it for a new port), and a read of it can fail.
      await this.keepLog(projectId, log);
      if (
        (oomBefore !== null && oomAfter !== null && oomAfter > oomBefore) ||
        (stateAfter?.oomKilled === true && stateBefore?.oomKilled !== true) ||
        looksOutOfMemory(log)
      ) {
        return this.fail(projectId, outOfMemoryMessage(this.memory));
      }
      if (died) {
        return this.fail(
          projectId,
          `The dev server stopped while starting.${stateAfter?.running === false ? " Its container stopped with it." : ""}${lastLines(log)}`,
        );
      }
      return this.fail(
        projectId,
        elsewhere === null
          ? `The dev server did not open port ${port} within ${Math.round(PREVIEW_READY_TIMEOUT_MS / 1000)} seconds.${lastLines(log)}`
          : `The dev server started on port ${elsewhere}, not the ${port} Zelyq assigned it. ` +
              "That usually means the project's own config sets a fixed port.",
      );
    });
  }

  async stopPreview(projectId: string): Promise<Preview> {
    return await this.withPreviewLock(projectId, async () => {
      this.lastFailure.delete(projectId);
      // Not gated on whether *this* process started the container: the other
      // half of Zelyq (agent or server, each holding its own driver instance)
      // may have. A container that does not exist just fails the exec below,
      // caught the same way every other engine call is.
      const record = await readPreviewRecord(this.workspaceDir, projectId);
      if (record) {
        await this.killInContainer(containerName(projectId), record.pid);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        releasePort(record.port);
      }
      await clearPreviewRecord(this.workspaceDir, projectId);
      // A preview stops when someone stops it or it goes idle; its database
      // stops too, keeping its data, and starts again with whatever needs it
      // next. Not while one of this process's commands (a test run) uses it.
      if (
        !this.commandsRunning.has(projectId) &&
        (await this.manifestOrNull(projectId))?.database
      ) {
        await this.databases.stop(projectId);
      }
      // A container kept on an older image is not removed here: a command
      // may still be running in it. The next preview start replaces it, and
      // so does the next process, now that no preview runs in it.
      return stoppedPreview(projectId);
    });
  }

  async previewStatus(projectId: string): Promise<Preview> {
    const { root } = await this.local.ensureProject(projectId);
    return managedStatus(root, await this.checkPreview(projectId));
  }

  async previewLogs(projectId: string, lines = 200): Promise<string> {
    let text = await this.readLog(containerName(projectId));
    // The container's copy is gone or unreadable (the container was replaced,
    // or the engine is busy): the output kept when the last start failed.
    if (!text.trim()) {
      text = await fs
        .readFile(previewLogFile(this.workspaceDir, projectId), "utf8")
        .catch(() => "");
    }
    return text.split("\n").slice(-lines).join("\n");
  }

  /** The tail of a failed start's output, on the host, beside the preview record. */
  private async keepLog(projectId: string, text: string): Promise<void> {
    if (!text.trim()) return;
    const file = previewLogFile(this.workspaceDir, projectId);
    await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => undefined);
    await fs.writeFile(file, text.slice(-65536)).catch(() => undefined);
  }

  /**
   * Derives status the way `local.ts` does for a preview a *different*
   * process started: from the on-disk record and a liveness check, never from
   * memory this process might not hold.
   */
  private async checkPreview(projectId: string): Promise<Preview> {
    const record = await readPreviewRecord(this.workspaceDir, projectId);
    if (!record) return this.lastFailure.get(projectId) ?? stoppedPreview(projectId);

    const name = containerName(projectId);
    const alive = await this.processAliveInContainer(name, record.pid);
    if (!alive) {
      await clearPreviewRecord(this.workspaceDir, projectId);
      const log = await this.readLog(name);
      await this.keepLog(projectId, log);
      // Killed for memory while it ran (a big page, a heavy build): said, not shown as "stopped".
      if (looksOutOfMemory(log)) {
        return this.fail(projectId, outOfMemoryMessage(this.memory));
      }
      return this.lastFailure.get(projectId) ?? stoppedPreview(projectId);
    }

    // Checked from inside the container, not via a host-side `waitForPort`:
    // `docker-proxy` accepts the TCP handshake on the published host port
    // regardless of whether anything inside is listening, so a host-side
    // check here would report every live process as "running" forever.
    const listening = await this.probeInContainer(name, record.port);

    // A live process on a dead port, once it has had long enough to start, is
    // not "still starting" — reporting it as such is how a spinner becomes
    // permanent. Same reasoning as `local.ts`'s `adoptPreview`.
    const age = Date.now() - new Date(record.startedAt).getTime();
    if (!listening && Number.isFinite(age) && age > PREVIEW_READY_TIMEOUT_MS) {
      return {
        projectId,
        status: "crashed",
        url: null,
        port: record.port,
        pid: record.pid,
        startedAt: record.startedAt,
        lastError: `The dev server is running but nothing is listening on port ${record.port}.`,
      };
    }

    return {
      projectId,
      status: listening ? "running" : "starting",
      url: listening ? this.previewUrlFor(record.port) : null,
      port: record.port,
      pid: record.pid,
      startedAt: record.startedAt,
      lastError: null,
    };
  }

  private fail(projectId: string, message: string): Preview {
    const failed: Preview = {
      projectId,
      status: "crashed",
      url: null,
      port: null,
      pid: null,
      startedAt: new Date().toISOString(),
      lastError: message,
    };
    this.lastFailure.set(projectId, failed);
    return failed;
  }

  /**
   * Starts `command` in the background inside the container and returns its
   * pid, without a pidfile round trip: `setsid` makes the backgrounded process
   * its own session leader — killable as a group by that same pid, the
   * container-side equivalent of `killPidTree` — and its pid is `$!`, echoed
   * straight back on this call's own stdout before it returns.
   */
  private async spawnDetached(
    name: string,
    command: string,
    env: Record<string, string>,
  ): Promise<{ pid: number | null; detail: string }> {
    const escaped = command.replace(/'/g, `'\\''`);
    const script = `setsid bash -c '${escaped}' > /tmp/preview.log 2>&1 < /dev/null & echo $!`;

    const result = await this.engineRun(
      ["exec", ...envNameArgs(env), "--workdir", "/workspace", name, "/bin/bash", "-c", script],
      15_000,
      env,
    );
    const pid = Number.parseInt(result.stdout.trim(), 10);
    return {
      pid: Number.isFinite(pid) && pid > 0 ? pid : null,
      detail: firstLine(result.stderr) || firstLine(result.stdout),
    };
  }

  /** Bounded, so a dev server that never stops talking cannot grow this without limit. */
  /** How many processes the kernel killed for memory in this container, or null if unknown. */
  private async oomKills(name: string): Promise<number | null> {
    const result = await this.engineRun(
      [
        "exec",
        name,
        "bash",
        "-c",
        "cat /sys/fs/cgroup/memory.events 2>/dev/null || cat /sys/fs/cgroup/memory/memory.oom_control 2>/dev/null",
      ],
      5_000,
    ).catch(() => null);
    return result && result.exitCode === 0 ? oomKillCount(result.stdout) : null;
  }

  /**
   * Whether the container runs, and whether the kernel killed it for memory, as the engine
   * recorded it (Docker and Podman both keep `State.OOMKilled`); null when it would not say.
   */
  private async containerState(
    name: string,
  ): Promise<{ running: boolean; oomKilled: boolean } | null> {
    const result = await this.engineRun(
      ["inspect", "--format", "{{.State.Running}} {{.State.OOMKilled}}", name],
      10_000,
    ).catch(() => null);
    if (result?.exitCode !== 0) return null;
    const [running, oomKilled] = result.stdout.trim().split(/\s+/);
    return { running: running === "true", oomKilled: oomKilled === "true" };
  }

  private async readLog(name: string): Promise<string> {
    const result = await this.engineRun(
      ["exec", name, "tail", "-c", "65536", "/tmp/preview.log"],
      10_000,
    );
    return result.exitCode === 0 ? result.stdout : "";
  }

  /**
   * Whether something is listening on `port`, checked from *inside* the
   * container, by opening a TCP connection — the check `local.ts` makes with
   * `waitForPort`.
   *
   * A host-side connect is not valid here: `docker-proxy` accepts the TCP
   * handshake on the published host port the moment the container exists,
   * whether or not anything inside is listening. Inside the container there
   * is no proxy, so a connection that opens means the dev server is up.
   *
   * Not an HTTP request: a dev server that renders on request (Expo's
   * `web.output: "static"`, any SSR framework) answers its first page only
   * once a bundle is built — 55 s for a real Expo app under gVisor. Every
   * 5-second request timed out, each one left a render running, and a healthy
   * server was killed as "did not start in time" with no output shown.
   *
   * `node` is always present in the image; `curl`/`wget` are not.
   */
  private async probeInContainer(name: string, port: number): Promise<boolean> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
    // No shell: node runs directly, and the port arrives as an argument, not as code.
    const result = await this.engineRun(
      ["exec", name, "node", "-e", PORT_PROBE, String(port)],
      5_000,
    );
    return result.exitCode === 0;
  }

  /**
   * `kill` is a shell builtin, not a binary — `node:22-bookworm-slim` has no
   * `/bin/kill`, so every call here has to go through a shell. The first
   * version of this driver passed `kill` as the exec argument directly:
   * docker reported "executable file not found", every liveness check read as
   * dead, and every stop was a silent no-op that left the server running.
   */
  private async processAliveInContainer(name: string, pid: number): Promise<boolean> {
    const result = await this.engineRun(["exec", name, "bash", "-c", `kill -0 ${pid}`], 10_000);
    return result.exitCode === 0;
  }

  /**
   * The container-side equivalent of `killPidTree`: the same signal, the same
   * negative-pid process-group target, the same grace period. `setsid` in
   * `spawnDetached` is what makes the group exist — confirmed against a real
   * container, not assumed: `npm run dev` and its `sh`/`node` children all
   * shared one process group, and `kill -TERM -<pid>` took out every one.
   */
  private async killInContainer(name: string, pid: number): Promise<void> {
    await this.engineRun(["exec", name, "bash", "-c", `kill -TERM -${pid}`], 10_000);
    setTimeout(() => {
      void this.engineRun(["exec", name, "bash", "-c", `kill -KILL -${pid}`], 10_000).catch(
        () => undefined,
      );
    }, 3_000).unref();
  }

  // -------------------------------------------------------------------------

  /**
   * Idempotent, and — the part step one did not need — able to recreate.
   *
   * Docker publishes ports at creation time; there is no way to add one to a
   * container that is already running. So when `publishPort` names a port the
   * current container does not have, the only way to get it is to destroy and
   * recreate. Safe: nothing lives in the container's own writable layer, the
   * project is the bind mount, and the root filesystem is already read-only.
   *
   * Called directly — not wrapped in a caller's lock — because it locks only
   * the create/recreate itself, internally, once it knows one is needed. Any
   * caller may safely call it from inside `withPreviewLock`: that lock and
   * `locks` below are different maps, so nothing here can deadlock against it.
   */
  private async ensureContainer(
    projectId: string,
    root: string,
    publishPort?: number,
  ): Promise<void> {
    const name = containerName(projectId);

    if (this.hasWhatWeNeed(projectId, publishPort)) return;

    if (!this.started.has(projectId)) {
      const running = await this.engineRun(
        ["inspect", "--format", "{{.State.Running}} {{.Config.Image}} {{.Image}}", name],
        10_000,
      );
      const [state, ranFrom, ranFromId] = running.stdout.trim().split(/\s+/, 3);
      // A container left running by an *earlier* Zelyq — a restart, an
      // upgrade — is only reusable if it came from the image this driver
      // would create it from now. Without this check the fix that put git in
      // the image would not reach anyone who already had a container up:
      // their projects would keep silently failing every commit until
      // something else happened to recreate one. The same image under a new
      // name (every release names the sandbox after itself) is not stale.
      const staleImage = ranFrom !== undefined && !(await this.isCurrentImage(ranFrom, ranFromId));
      // Stale, but someone's preview runs in it: keep it until that preview
      // stops or restarts, rather than taking it away mid-session.
      const keepForPreview =
        state === "true" && staleImage && (await this.previewRunsIn(projectId, name));
      if (keepForPreview) this.outdated.add(projectId);
      else this.outdated.delete(projectId);
      if (state === "true" && staleImage && !keepForPreview) {
        await this.engineRun(["rm", "-f", name], 30_000);
      } else if (running.exitCode === 0 && state === "true") {
        if (publishPort === undefined) {
          this.started.add(projectId);
          return;
        }
        const published = await this.engineRun(["port", name, `${publishPort}/tcp`], 10_000);
        if (published.exitCode === 0 && published.stdout.trim() !== "") {
          this.started.add(projectId);
          this.containerPort.set(projectId, publishPort);
          return;
        }
        // Exists, from an earlier `exec`-only container — recreate below.
      } else if (running.exitCode === 0) {
        // Present but stopped: a machine that rebooted, or a previous crash.
        await this.engineRun(["rm", "-f", name], 30_000);
      }
    }

    // Only the mutation is serialised. A concurrent caller that reaches here
    // while a recreate is already running waits for it, then re-checks —
    // harmlessly finding it already done, rather than recreating twice.
    await this.withProjectLock(projectId, async () => {
      if (this.hasWhatWeNeed(projectId, publishPort)) return;
      // Whatever container comes out of this — made here, or adopted from the
      // other half of Zelyq — has to join the database's network again.
      this.databases.forget(projectId);

      // Before anything else that could create a container: `runArgs` reads
      // `resolvedImage`, which this is what sets.
      await this.ensureImage().catch((error: unknown) => {
        this.imageFailure = error instanceof Error ? error.message : String(error);
        this.resolvedImage = BASE_IMAGE;
      });
      if (this.sandbox.strict) {
        // Fails closed: no team container without gVisor and the firewall.
        try {
          await ensureSandbox(this.engine, this.sandbox);
          await ensureSandboxNetwork(this.engine, this.network);
          this.sandboxFailure = undefined;
        } catch (error) {
          this.sandboxFailure = error instanceof Error ? error.message : String(error);
          throw error;
        }
      } else {
        await this.ensureNetwork();
      }
      // The rule is scoped by source to this network's subnet, so it has to
      // exist first — but it does not have to succeed before a container can
      // be created. A firewall problem should not also be a "cannot open any
      // project" problem; it is surfaced through `health()` instead.
      if (this.blockMetadataEndpoint) {
        await this.ensureMetadataBlock().catch((error: unknown) => {
          this.metadataBlockFailure = error instanceof Error ? error.message : String(error);
        });
      }
      // Same non-blocking posture, same reason: an operator's allowlist going
      // stale should not also be a "cannot open any project" problem.
      if (this.egressAllowlist.length > 0) {
        await this.ensureEgressAllowlist().catch((error: unknown) => {
          this.egressAllowlistFailure = error instanceof Error ? error.message : String(error);
        });
      } else {
        // A driver that starts up with no allowlist must not silently
        // inherit whatever a *previous* run's allowlist left installed on
        // the host.
        await this.teardownEgressAllowlist().catch((error: unknown) => {
          this.egressAllowlistFailure = error instanceof Error ? error.message : String(error);
        });
      }
      // The other half of Zelyq may have made it meanwhile: use that one if
      // it is from the current image and has the port, rather than removing
      // what it may be starting a preview in.
      if (await this.adoptIfCurrent(projectId, name, publishPort)) return;
      await this.engineRun(["rm", "-f", name], 30_000).catch(() => undefined);
      const runArgs = this.runArgs(name, root, publishPort, await sandboxRunArgs(this.sandbox));
      let created = await this.engineRun(runArgs, ENGINE_TIMEOUT_MS);
      if (created.exitCode !== 0 && /is already in use/.test(created.stderr)) {
        // Made between our removal and our run: same choice once more.
        if (await this.adoptIfCurrent(projectId, name, publishPort)) return;
        await this.engineRun(["rm", "-f", name], 30_000).catch(() => undefined);
        created = await this.engineRun(runArgs, ENGINE_TIMEOUT_MS);
      }
      if (created.exitCode !== 0) {
        throw new ZelyqError(
          "runtime_unavailable",
          `Could not start a container for this project: ${
            firstLine(created.stderr) || firstLine(created.stdout) || "unknown error"
          }`,
        );
      }
      this.started.add(projectId);
      this.outdated.delete(projectId);
      if (publishPort === undefined) this.containerPort.delete(projectId);
      else this.containerPort.set(projectId, publishPort);
    });
  }

  /** A running container from the current image, with `publishPort` if one is asked for: taken as it is. */
  private async adoptIfCurrent(
    projectId: string,
    name: string,
    publishPort: number | undefined,
  ): Promise<boolean> {
    const found = await this.engineRun(
      ["inspect", "--format", "{{.State.Running}} {{.Config.Image}} {{.Image}}", name],
      10_000,
    );
    const [state, ranFrom, ranFromId] = found.stdout.trim().split(/\s+/, 3);
    if (found.exitCode !== 0 || state !== "true" || ranFrom === undefined) return false;
    if (!(await this.isCurrentImage(ranFrom, ranFromId))) return false;
    if (publishPort !== undefined) {
      const published = await this.engineRun(["port", name, `${publishPort}/tcp`], 10_000);
      if (published.exitCode !== 0 || published.stdout.trim() === "") return false;
      this.containerPort.set(projectId, publishPort);
    } else {
      this.containerPort.delete(projectId);
    }
    this.started.add(projectId);
    this.outdated.delete(projectId);
    return true;
  }

  /**
   * A container kept on an older image for its preview is replaced when that
   * preview restarts, unless the other half of Zelyq already replaced it.
   * (A preview start recreates its container for the new port anyway, so a
   * command still running in it ends either way, as it always has.)
   */
  private async replaceIfOutdated(projectId: string): Promise<void> {
    if (!this.outdated.has(projectId)) return;
    const name = containerName(projectId);
    const found = await this.engineRun(
      ["inspect", "--format", "{{.Config.Image}} {{.Image}}", name],
      10_000,
    );
    const [ranFrom, ranFromId] = found.stdout.trim().split(/\s+/, 2);
    if (
      found.exitCode !== 0 ||
      ranFrom === undefined ||
      (await this.isCurrentImage(ranFrom, ranFromId))
    ) {
      this.outdated.delete(projectId);
      this.started.delete(projectId);
      this.databases.forget(projectId);
      this.containerPort.delete(projectId);
      return;
    }
    await this.withProjectLock(projectId, () => this.destroyContainer(projectId));
  }

  /** Whether a container made from `name` (image id `id`) is from the image this driver uses now. */
  private async isCurrentImage(name: string, id: string | undefined): Promise<boolean> {
    if (name === this.image || name === this.resolvedImage) return true;
    if (!id) return false;
    const current = await this.imageId(this.resolvedImage);
    return current !== null && current === id;
  }

  private imageId(name: string): Promise<string | null> {
    let id = this.imageIds.get(name);
    if (!id) {
      id = this.engineRun(["image", "inspect", "--format", "{{.Id}}", name], 10_000).then(
        (result) => (result.exitCode === 0 ? result.stdout.trim() || null : null),
        () => null,
      );
      // A name not here yet (still being pulled or built) is asked again next time.
      void id.then((found) => {
        if (found === null) this.imageIds.delete(name);
      });
      this.imageIds.set(name, id);
    }
    return id;
  }

  /** A preview's process is alive in the container, by its record. */
  private async previewRunsIn(projectId: string, name: string): Promise<boolean> {
    const record = await readPreviewRecord(this.workspaceDir, projectId);
    return record ? await this.processAliveInContainer(name, record.pid) : false;
  }

  private hasWhatWeNeed(projectId: string, publishPort?: number): boolean {
    if (!this.started.has(projectId)) return false;
    return publishPort === undefined || this.containerPort.get(projectId) === publishPort;
  }

  /**
   * The dedicated, `enable_icc=false` network every project container joins.
   * Idempotent: `docker network create` on an existing name is an error, so
   * "already exists" is treated as success rather than propagated. Memoised
   * on `networkReady` so concurrent callers — different projects racing their
   * very first container — share one attempt instead of each making their
   * own; a failed attempt clears the memo so the next call tries again rather
   * than every container creation failing for the rest of the process.
   */
  /**
   * Guarantees the image containers are created from actually exists, building
   * the sandbox image if it does not. Memoised like `ensureNetwork` so the
   * check costs one `image inspect` per process, not one per project, and so
   * two projects starting at once share a single build rather than racing two.
   *
   * An operator-supplied image is never built or checked here — it is theirs,
   * and a missing one surfaces as `docker run`'s own error, which names it.
   *
   * A build that fails is reported, not fatal. The alternative — refusing to
   * open any project because a Debian mirror was unreachable — trades a
   * missing git for a completely unusable instance, which is worse. The
   * fallback is `BASE_IMAGE`; `health()` then says plainly that project
   * containers have no git, rather than leaving it to be discovered as a
   * "command not found" much later.
   */
  private ensureImage(): Promise<void> {
    if (!this.imageReady) {
      this.imageReady = this.buildImageIfMissing().catch((error: unknown) => {
        this.imageReady = undefined;
        throw error;
      });
    }
    return this.imageReady;
  }

  private async buildImageIfMissing(): Promise<void> {
    if (!this.imageIsDefault) return;

    const exists = await this.engineRun(["image", "inspect", this.image], 30_000);
    if (exists.exitCode === 0) {
      this.resolvedImage = this.image;
      this.imageFailure = undefined;
      return;
    }

    // A directory rather than a `-` stdin build: `runCaptured` does not write
    // to a child's stdin, and a two-line context is cheap enough that adding
    // that plumbing for it would be the larger change.
    const context = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-sandbox-"));
    try {
      const dockerfile = path.join(context, "Dockerfile");
      await fs.writeFile(dockerfile, SANDBOX_DOCKERFILE, "utf8");
      const built = await this.engineRun(
        ["build", "-t", this.image, "-f", dockerfile, context],
        IMAGE_BUILD_TIMEOUT_MS,
      );
      if (built.exitCode !== 0) {
        this.imageFailure =
          firstLine(built.stderr) || firstLine(built.stdout) || `exit ${built.exitCode}`;
        this.resolvedImage = BASE_IMAGE;
        return;
      }
      this.resolvedImage = this.image;
      this.imageFailure = undefined;
    } finally {
      await fs.rm(context, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private ensureNetwork(): Promise<void> {
    if (!this.networkReady) {
      this.networkReady = this.createNetworkIfMissing().catch((error: unknown) => {
        this.networkReady = undefined;
        throw error;
      });
    }
    return this.networkReady;
  }

  private async createNetworkIfMissing(): Promise<void> {
    const exists = await this.engineRun(["network", "inspect", this.network], 10_000);
    if (exists.exitCode === 0) return;

    const created = await this.engineRun(
      [
        "network",
        "create",
        // The whole point: one project's container must not be able to reach
        // another's. Verified live — on the default
        // bridge, a second container could connect to the first's internal
        // port directly, no publishing required, which is a cross-tenant leak
        // on the exact deployment this driver exists for.
        "--opt",
        "com.docker.network.bridge.enable_icc=false",
        this.network,
      ],
      30_000,
    );
    if (created.exitCode === 0) return;

    // Lost a race with another process creating the same network at the same
    // moment — not a failure, the network exists either way now.
    const raced = await this.engineRun(["network", "inspect", this.network], 10_000);
    if (raced.exitCode === 0) return;

    throw new ZelyqError(
      "runtime_unavailable",
      `Could not create the "${this.network}" network: ${
        firstLine(created.stderr) || firstLine(created.stdout) || "unknown error"
      }`,
    );
  }

  /**
   * Blocks project containers from reaching the cloud instance metadata
   * endpoint. See the class doc for the reasoning and the scope this was
   * deliberately kept to.
   *
   * The one thing this driver does that reaches past objects Zelyq itself
   * creates and destroys: a rule written into the *host's* `DOCKER-USER`
   * iptables chain, the chain Docker reserves for exactly this — operator
   * rules that survive `dockerd` restarts rather than being overwritten by
   * it. Applied through a privileged helper container with `--network host`,
   * never a direct `sudo` call from the Zelyq process itself: the same
   * "docker group access is root-equivalent" property every other privileged
   * operation in this file already relies on, used here for the first time to
   * touch something outside Docker's own object model.
   *
   * **Scoped by source to this driver's own network, not host-wide.** A
   * host-wide rule would protect every container on the machine, including
   * ones Zelyq did not create — which sounds like a bonus and is actually
   * scope creep: this driver has no business deciding network policy for
   * workloads it does not own. Scoping by source also makes the rule
   * genuinely idempotent to *check*: a second Zelyq instance on the same host
   * computes the same subnet from the same network and finds its own rule
   * already there, rather than each instance's host-wide rule silently
   * shadowing the other's.
   *
   * **`REJECT`, not `DROP`.** A dropped packet leaves the caller to hang until
   * its own timeout, which for arbitrary code reaching for this address on
   * purpose or by accident could be long or absent — burning into an agent
   * turn's exec budget for no visible reason. A reset closes the connection
   * immediately: the same protection, a debuggable failure instead of a
   * silent one.
   */
  private ensureMetadataBlock(): Promise<void> {
    if (!this.metadataBlockReady) {
      this.metadataBlockReady = this.installMetadataBlock().catch((error: unknown) => {
        this.metadataBlockReady = undefined;
        throw error;
      });
    }
    return this.metadataBlockReady;
  }

  private async installMetadataBlock(): Promise<void> {
    const subnet = await this.networkSubnet();
    const rule = [
      "-s",
      subnet,
      "-d",
      METADATA_ADDRESS,
      // Required by this host's nf_tables-backed iptables: `--reject-with
      // tcp-reset` only makes sense for TCP, and without an explicit `-p tcp`
      // the insert fails outright ("Invalid argument") rather than falling
      // back to any implicit protocol. Every cloud metadata endpoint is
      // HTTP/TCP, so this does not narrow what the rule actually needs to
      // cover.
      "-p",
      "tcp",
      "-j",
      "REJECT",
      "--reject-with",
      "tcp-reset",
    ];

    await this.withFirewallHelper(async (execIn) => {
      const check = await execIn(["iptables", "-C", "DOCKER-USER", ...rule]);
      if (check.exitCode === 0) return; // already present — nothing to do

      const insert = await execIn(["iptables", "-I", "DOCKER-USER", ...rule]);
      if (insert.exitCode !== 0) {
        throw new ZelyqError(
          "runtime_unavailable",
          `Could not block the metadata endpoint: ${
            firstLine(insert.stderr) || firstLine(insert.stdout) || "unknown error"
          }`,
        );
      }
    });
  }

  /** The shared helper: see `withFirewallHelper` in sandbox.ts. */
  private withFirewallHelper<T>(
    fn: (execIn: (args: string[]) => Promise<ExecResult>) => Promise<T>,
  ): Promise<T> {
    return withFirewallHelper(this.engine, fn);
  }

  /**
   * Blocks project containers from reaching anything not named in
   * `egressAllowlist` — see the class doc for why this ships as a mechanism,
   * opt-in, with no default list.
   *
   * Three rules, installed once each: two default-deny `REJECT`s scoped to
   * this driver's own network subnet, one per protocol (same reasoning as
   * `installMetadataBlock` — source-scoped, `REJECT` not `DROP`; split by
   * protocol for the same nf_tables reason `installMetadataBlock` needs
   * `-p tcp` — see `rejectRules` below), and an `ACCEPT` for anything in
   * `EGRESS_ALLOW_SET`, inserted *after* the deny rules so it lands above
   * them — iptables is first-match-wins. All three are permanent once
   * installed; only the set's *contents* change afterward, on entries with
   * their own expiry rather than a wholesale replace — see
   * `refreshEgressAllowlist` for why. This calls it once more before
   * returning so the set is never empty in the moment between "rules
   * installed" and "first refresh happens to run".
   *
   * DNS resolution itself is not expected to be blocked by the deny rules: a
   * container's queries go to Docker's own embedded resolver, which makes the
   * actual upstream query from the *host's* network namespace, not the
   * container's — so it never appears at `DOCKER-USER` with the container
   * subnet's source address in the first place. Documented Docker networking
   * behaviour, and consistent with what live testing on a real deployment
   * showed once these rules were active — `dns.resolve4` succeeded
   * throughout — but that is DNS resolution surviving *in practice*, not a
   * packet-level confirmation that a query never reaches this chain at all.
   */
  private ensureEgressAllowlist(): Promise<void> {
    if (!this.egressAllowlistReady) {
      this.egressAllowlistReady = this.installEgressAllowlist().catch((error: unknown) => {
        this.egressAllowlistReady = undefined;
        throw error;
      });
    }
    return this.egressAllowlistReady;
  }

  /**
   * Removes whatever `installEgressAllowlist` above installed, for a driver
   * that starts up with no allowlist configured. `installEgressAllowlist`'s
   * own doc calls its rules "permanent once installed," which holds only as
   * long as an allowlist, once turned on, is never turned off again — but
   * the allowlist is a Settings field an operator can flip off, and a driver
   * restarted with it removed would otherwise leave the previous run's
   * `DOCKER-USER` rules in place, rejecting everything they didn't cover,
   * indistinguishable from "still configured" to anyone who did not know to
   * check `iptables` directly.
   *
   * Best-effort and tolerant of nothing being there to remove — the common
   * case, an instance that has never enabled this, must not pay for a
   * teardown of rules that were never installed. `-D` and `ipset destroy`
   * both fail harmlessly against a rule or set that is already absent.
   */
  private teardownEgressAllowlist(): Promise<void> {
    if (!this.egressAllowlistTornDown) {
      this.egressAllowlistTornDown = this.removeEgressAllowlist().catch((error: unknown) => {
        this.egressAllowlistTornDown = undefined;
        throw error;
      });
    }
    return this.egressAllowlistTornDown;
  }

  private async removeEgressAllowlist(): Promise<void> {
    const subnet = await this.networkSubnet();
    const rejectRules = [
      ["-s", subnet, "-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"],
      ["-s", subnet, "-p", "udp", "-j", "REJECT", "--reject-with", "icmp-port-unreachable"],
    ];
    const acceptRule = [
      "-s",
      subnet,
      "-m",
      "set",
      "--match-set",
      EGRESS_ALLOW_SET,
      "dst",
      "-j",
      "ACCEPT",
    ];

    await this.withFirewallHelper(async (execIn) => {
      // The accept rule first — `ipset destroy` refuses a set a rule still
      // references, the same ordering `ensureEgressSet` already documents.
      await execIn(["iptables", "-D", "DOCKER-USER", ...acceptRule]);
      for (const rejectRule of rejectRules) {
        await execIn(["iptables", "-D", "DOCKER-USER", ...rejectRule]);
      }
      await execIn(["ipset", "destroy", EGRESS_ALLOW_SET]);
    });
  }

  /**
   * Creates `EGRESS_ALLOW_SET` with the timeout extension it needs, tolerant
   * of it already existing *without* one.
   *
   * `-exist` only reconciles a set created with the exact same options. An
   * earlier revision of this driver (before the timeout redesign above)
   * could leave a plain, non-timeout set behind on the host with a live
   * `ACCEPT` rule still pointing at it by name. Destroying and recreating
   * looks sufficient, but `ipset destroy` itself refuses a set an iptables
   * rule still references, so the accept rule has to be removed *first*.
   * Safe either way: for the instant
   * the set is absent, the accept rule that is about to be reinstalled by
   * the caller matches nothing, so traffic fails closed onto the `REJECT`
   * rules rather than open.
   */
  private async ensureEgressSet(
    execIn: (args: string[]) => Promise<ExecResult>,
    subnet: string,
  ): Promise<void> {
    const args = [
      "ipset",
      "create",
      EGRESS_ALLOW_SET,
      "hash:ip",
      "family",
      "inet",
      "timeout",
      String(EGRESS_ALLOW_TIMEOUT_SECONDS),
      "-exist",
    ];
    const create = await execIn(args);
    if (create.exitCode === 0) return;

    const staleAccept = [
      "-s",
      subnet,
      "-m",
      "set",
      "--match-set",
      EGRESS_ALLOW_SET,
      "dst",
      "-j",
      "ACCEPT",
    ];
    await execIn(["iptables", "-D", "DOCKER-USER", ...staleAccept]);
    await execIn(["ipset", "destroy", EGRESS_ALLOW_SET]);
    const retry = await execIn(args);
    if (retry.exitCode !== 0) {
      throw new ZelyqError(
        "runtime_unavailable",
        `Could not create the egress allowlist set: ${
          firstLine(retry.stderr) || firstLine(create.stderr) || "unknown error"
        }`,
      );
    }
  }

  private async installEgressAllowlist(): Promise<void> {
    const subnet = await this.networkSubnet();
    // Two rules, not one — the same nf_tables requirement that
    // installMetadataBlock hit: `--reject-with` needs a reject type that
    // actually applies to the packet's protocol, so one rule cannot cover
    // both. Left as a single TCP-only rule, this would silently not be a
    // default-deny at all for UDP (DNS-over-UDP does not reach this chain
    // regardless — see the class doc — but QUIC/HTTP3 and anything else over
    // UDP would sail straight through a rule that only matches TCP).
    const rejectRules = [
      ["-s", subnet, "-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"],
      ["-s", subnet, "-p", "udp", "-j", "REJECT", "--reject-with", "icmp-port-unreachable"],
    ];
    const acceptRule = [
      "-s",
      subnet,
      "-m",
      "set",
      "--match-set",
      EGRESS_ALLOW_SET,
      "dst",
      "-j",
      "ACCEPT",
    ];

    await this.withFirewallHelper(async (execIn) => {
      await this.ensureEgressSet(execIn, subnet);

      for (const rejectRule of rejectRules) {
        const rejectCheck = await execIn(["iptables", "-C", "DOCKER-USER", ...rejectRule]);
        if (rejectCheck.exitCode !== 0) {
          const insert = await execIn(["iptables", "-I", "DOCKER-USER", ...rejectRule]);
          if (insert.exitCode !== 0) {
            throw new ZelyqError(
              "runtime_unavailable",
              `Could not install the egress default-deny rule: ${firstLine(insert.stderr) || "unknown error"}`,
            );
          }
        }
      }

      // Checked and inserted after the deny rule exists, so `-I` places it
      // above — this must win the first-match race, not the catch-all.
      const acceptCheck = await execIn(["iptables", "-C", "DOCKER-USER", ...acceptRule]);
      if (acceptCheck.exitCode !== 0) {
        const insert = await execIn(["iptables", "-I", "DOCKER-USER", ...acceptRule]);
        if (insert.exitCode !== 0) {
          throw new ZelyqError(
            "runtime_unavailable",
            `Could not install the egress allow rule: ${firstLine(insert.stderr) || "unknown error"}`,
          );
        }
      }
    });

    await this.refreshEgressAllowlist();

    this.egressRefreshTimer = setInterval(() => {
      this.refreshEgressAllowlist().catch((error: unknown) => {
        this.egressAllowlistFailure = error instanceof Error ? error.message : String(error);
      });
    }, EGRESS_REFRESH_INTERVAL_MS);
    // Never keeps the process alive on its own — dispose() clears it, but a
    // process exiting for an unrelated reason should not be blocked by this.
    this.egressRefreshTimer.unref?.();
  }

  /**
   * Re-resolves every allowed hostname and re-adds whatever it gets back to
   * `EGRESS_ALLOW_SET`, refreshing each address's timeout rather than
   * replacing the set's contents wholesale.
   *
   * This used to swap in a freshly-resolved set each cycle, which is the
   * obviously-correct design right up until a hostname round-robins across
   * more addresses than one resolution happens to return — checked live, not
   * assumed: `github.com` answered three different addresses across three
   * independent queries a few minutes apart, and a wholesale-replace design
   * dropped whichever ones the *next* query didn't happen to repeat, which
   * is indistinguishable from a real address going bad. Letting `ipset`'s
   * own per-entry timeout do the aging instead means an address only drops
   * out after `EGRESS_ALLOW_TIMEOUT_SECONDS` of not being re-seen — three
   * refresh cycles of actual silence, not one cycle's incomplete sample.
   *
   * A hostname that fails to resolve this round is skipped, not fatal — a
   * transient DNS hiccup should not touch addresses this round did not ask
   * about, and it resolves again at the next interval regardless.
   */
  private async refreshEgressAllowlist(): Promise<void> {
    const subnet = await this.networkSubnet();
    await this.withFirewallHelper(async (execIn) => {
      await this.ensureEgressSet(execIn, subnet);

      for (const hostname of this.egressAllowlist) {
        // `dig +short A`, not `getent hosts`: checked live, not assumed —
        // this resolver hands `getent hosts` only the AAAA record for a
        // dual-stack name like registry.npmjs.org, silently dropping every
        // IPv4 address. `+short A` asks for the A records specifically and
        // gets them regardless of the resolver's own address preference.
        const resolved = await execIn(["dig", "+short", "A", hostname]);
        if (resolved.exitCode !== 0) continue;

        // IPv4 only: project containers have no IPv6 route on this network,
        // so an IPv6-only result is not reachable regardless, and
        // `hash:ip family inet` would reject it. The filter also drops a
        // CNAME line `+short` can print ahead of
        // the final A records for a name that is itself an alias.
        const ips = new Set(
          resolved.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((ip): ip is string => /^\d+\.\d+\.\d+\.\d+$/.test(ip)),
        );
        for (const ip of ips) {
          // Re-adding an entry that already exists, with `-exist`, refreshes
          // its timeout rather than erroring — that refresh is the whole
          // mechanism, not an incidental side effect.
          await execIn([
            "ipset",
            "add",
            EGRESS_ALLOW_SET,
            ip,
            "timeout",
            String(EGRESS_ALLOW_TIMEOUT_SECONDS),
            "-exist",
          ]);
        }
      }
    });
    this.egressAllowlistFailure = undefined;
  }

  private async networkSubnet(): Promise<string> {
    const result = await this.engineRun(
      ["network", "inspect", this.network, "--format", "{{(index .IPAM.Config 0).Subnet}}"],
      10_000,
    );
    const subnet = result.stdout.trim();
    if (result.exitCode !== 0 || !subnet) {
      throw new ZelyqError(
        "runtime_unavailable",
        `Could not read the "${this.network}" network's subnet: ${
          firstLine(result.stderr) || "unknown error"
        }`,
      );
    }
    return subnet;
  }

  /**
   * Every flag here is a decision, and the first one is the one that breaks.
   */
  private runArgs(
    name: string,
    root: string,
    publishPort?: number,
    sandboxArgs: string[] = [],
  ): string[] {
    return [
      "run",
      "--detach",
      "--name",
      name,
      ...(publishPort !== undefined
        ? ["--publish", `${this.previewBindHost}:${publishPort}:${publishPort}`]
        : []),
      // Not the default bridge. One project must not be able to reach
      // another's container — see the class doc and `ensureNetwork`.
      "--network",
      this.network,
      // Files the agent writes must be owned by the user Zelyq runs as. Without
      // this they come out root-owned on the host and Zelyq can no longer read
      // its own workspace — the single most common way this design fails.
      "--user",
      `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
      // The project, and nothing else on the host.
      "--volume",
      `${root}:/workspace`,
      "--workdir",
      "/workspace",
      // A runaway build cannot take the machine with it.
      "--memory",
      this.memory,
      "--cpus",
      this.cpus,
      "--pids-limit",
      String(this.pidsLimit),
      // No route from "runs a command" to "is root on the host".
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      // Nothing outside the project survives the container.
      "--read-only",
      "--tmpfs",
      "/tmp:exec,mode=1777,size=512m",
      // A read-only root filesystem still has to leave npm somewhere to write.
      // Both must be under the tmpfs; pointing them at the project would put
      // the package cache in the user's repository.
      "--env",
      "HOME=/tmp",
      "--env",
      "npm_config_cache=/tmp/.npm",
      // gVisor, and the name servers it needs, on a strict server.
      ...sandboxArgs,
      this.resolvedImage,
      // Something that stays up so `exec` has a container to enter. `sleep
      // infinity` is a bash builtin loop here, not a binary, so it survives an
      // image without coreutils.
      "/bin/bash",
      "-c",
      "while true; do sleep 3600; done",
    ];
  }

  private async destroyContainer(projectId: string): Promise<void> {
    this.started.delete(projectId);
    this.databases.forget(projectId);
    this.outdated.delete(projectId);
    this.containerPort.delete(projectId);
    await this.engineRun(["rm", "-f", containerName(projectId)], 60_000);
  }

  private engineRun(
    args: string[],
    timeoutMs: number,
    env?: Record<string, string>,
  ): Promise<ExecResult> {
    return runCaptured(this.engine, args, {
      timeoutMs,
      maxOutputBytes: 20_000,
      ...(env ? { env: { ...cleanProcessEnv(), ...env } } : {}),
    });
  }
}

/**
 * Project ids are `prj_` plus hex, so this is already safe for a container
 * name. Sanitised anyway: a name is passed to the engine as an argument, and a
 * rule that holds today because of a format decision elsewhere is not a rule.
 */
/**
 * Kills the process group whose leader's pid is in `pidFile`: TERM, then KILL
 * two seconds later. Waits briefly for the file, since a stop can arrive
 * before the command has written it.
 */
export function killByPidFile(pidFile: string): string {
  return [
    `for i in 1 2 3 4 5 6 7 8 9 10; do [ -s ${pidFile} ] && break; sleep 0.2; done`,
    `p=$(cat ${pidFile} 2>/dev/null) || exit 0`,
    `kill -TERM -$p 2>/dev/null || exit 0`,
    `sleep 2`,
    `kill -KILL -$p 2>/dev/null`,
    `rm -f ${pidFile}`,
    `exit 0`,
  ].join("; ");
}

/** What the engine says when the container a command was sent to no longer exists or runs. */
export function containerGone(stderr: string): boolean {
  // The daemon's own words, so a project command that merely prints
  // "is not running" is never mistaken for it and run twice.
  return /^Error response from daemon: (No such container: |container \S+ is not running)/m.test(
    stderr,
  );
}

export function containerName(projectId: string): string {
  return `zelyq-${projectId.replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
}

/**
 * A working directory inside the container.
 *
 * The path is resolved against `/workspace`, and anything that climbs out of it
 * is refused rather than clamped. Clamping would silently run the command
 * somewhere the caller did not ask for, and the caller is a language model.
 */
export function containerCwd(cwd?: string): string {
  if (!cwd || cwd === "." || cwd === "./") return "/workspace";
  const parts: string[] = [];
  for (const segment of cwd.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) throw ZelyqError.badRequest(`Path escapes the project: ${cwd}`);
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (cwd.startsWith("/")) throw ZelyqError.badRequest(`Path must be relative: ${cwd}`);
  return parts.length ? `/workspace/${parts.join("/")}` : "/workspace";
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}

/**
 * Runs `fn` after every operation already queued under `key` in `map` has
 * settled, and queues `fn` itself for whatever comes next. A prior rejection
 * does not block the next operation — only its own caller sees it — which is
 * why the stored tail swallows errors while the returned promise does not.
 */
function chained<T>(
  map: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const tail = (map.get(key) ?? Promise.resolve()).catch(() => undefined);
  const run = tail.then(fn);
  map.set(
    key,
    run.catch(() => undefined),
  );
  return run;
}

/** Exits 0 once a TCP connection to 127.0.0.1:<argv port> opens, 1 otherwise. */
const PORT_PROBE =
  "const s=require('net').connect(Number(process.argv[1]),'127.0.0.1');" +
  "s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));" +
  "setTimeout(()=>process.exit(1),3000)";

/** The last lines of a dev server's output, for a failure message. */
function lastLines(log: string, count = 5): string {
  const last = log.trim().split("\n").slice(-count).join("\n");
  return last ? ` Its last lines:\n${last}` : "";
}

/** Where a project's folder is mounted in its container. */
const CONTAINER_WORKSPACE = "/workspace";

/** The folder a path is in ("." for one at the top). */
function parentOf(file: string): string {
  const parent = path.posix.dirname(file.replace(/\\/g, "/"));
  return parent === "" ? "." : parent;
}

/**
 * The environment a preview's dev server runs in: the agent's commands' own, without `CI`.
 * Commands want it (no spinners, no prompts); a dev server must not have it: Expo's Metro reads
 * it as "reloads are disabled" and stops watching files, so an edit showed only after a restart.
 * A preview has no terminal, so nothing prompts without it. BROWSER=none: a dev server that
 * opens a browser on start (Expo's --web) has none to open here.
 */
export function previewCommandEnv(env: Record<string, string>): Record<string, string> {
  const { CI: _ci, ...rest } = env;
  return { ...rest, BROWSER: "none" };
}
