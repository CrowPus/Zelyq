import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough, type Readable } from "node:stream";
import {
  type AndroidSubmitPlan,
  androidSubmitPlan,
  decideBuildNumber,
  deployOptionsFrom,
  describeExpoPlan,
  expoAppFacts,
  expoBuildPlan,
  type PipelineFile,
  type PipelineShell,
  type PipelineStep,
  type PipelineTool,
  type PluginManifest,
  parseEasJson,
  parsePluginRef,
  pluginInputProblems,
  resolveEasProfile,
  stepKind,
  vaultReferenceName,
} from "@zelyq/core";
import type { PipelineRunRow } from "@zelyq/db";
import type { PipelineMachine } from "@zelyq/runtime";
import type { DeployService } from "../deploy.js";
import {
  bundleRefusal,
  GooglePlay,
  PLAY_TRACK_WORDS,
  type PlayServiceAccount,
  readServiceAccount,
  sendBundle,
} from "../stores/play.js";
import {
  checkoutCommands,
  isPosix,
  prepareCommand,
  shellCommand,
  unpackCommand,
} from "./scripts.js";
import type { ToolService } from "./tools.js";

/**
 * The step kinds a pipeline file can use, one handler each. The engine gives
 * every handler the same things — the machine, the step's folder and
 * variables, and ways to run a command whose output lands in the step's log —
 * so a handler only says *what* to run, never how the log, Cancel or timeouts
 * work.
 */

/** A machine a run is on: a VM over SSH, a fresh container, or this server. */
export type Machine = PipelineMachine & {
  kind: "ssh" | "container" | "host";
  /** Shells found on the machine; null when not known. */
  shells: string[] | null;
  /** The machine's own Zelyq folder (tools, caches, runs). */
  zelyqDir: string;
};

/** What earlier steps leave for later ones. */
export interface RunState {
  /** Folders in front of PATH, newest setup first. */
  path: string[];
  /** Variables such as JAVA_HOME. */
  env: Record<string, string>;
  /** Values steps wrote to $ZELYQ_OUTPUT, by step id. */
  outputs: Record<string, Record<string, string>>;
  /** Where each service container answers. */
  services: Record<string, { host: string; port: number }>;
  /** Work done after the last step, only when the run passed (saving caches). */
  post: ((
    machine: Machine,
    log: { add(stepId: null, stream: "system", text: string): void },
  ) => Promise<void>)[];
}

export interface StepResult {
  code: number | null;
  ended: "cancelled" | "timed_out" | null;
}

type Executed = StepResult & { stdout: string };

export interface StepContext {
  run: PipelineRunRow;
  file: PipelineFile;
  step: PipelineStep;
  stepId: string;
  machine: Machine;
  shell: PipelineShell;
  /** The step's folder (the run's folder, or its working-directory). */
  dir: string;
  env: Record<string, string>;
  state: RunState;
  secrets: Map<string, string>;
  /** A line in the step's log, in Zelyq's own voice. */
  system(text: string): void;
  /** Runs a command; with `quiet`, its output is returned rather than logged. */
  exec(
    command: string,
    stdin?: string | Buffer | Readable,
    options?: { quiet?: boolean },
  ): Promise<Executed>;
  /** Runs commands in the step's shell (or `shell`), folder and variables, like a run: step. */
  script(commands: string, env?: Record<string, string>, shell?: PipelineShell): Promise<Executed>;
  tools: ToolService;
  /** The local runner's caches, on this server. */
  cacheDir: string;
  deploys: DeployService;
  /** A line in the step's log, with its stream. */
  line(stream: "out" | "err" | "system", text: string): void;
  /** Aborted when the run is cancelled or times out. */
  signal: AbortSignal;
  /** Where a `download` step's artifact is kept on this server. */
  findArtifact(
    from: string,
    name: string,
  ): Promise<{ path: string; label: string } | { error: string }>;
  archive(projectId: string): Promise<Buffer>;
  appId(app: string): Promise<string>;
  /**
   * A number Zelyq keeps for the team between runs (an app's build number):
   * `decide` gets what is kept (null: nothing yet) and says what to keep.
   * One at a time per key.
   */
  count<T>(
    key: string,
    decide: (stored: number | null) => { keep: number | null; result: T },
  ): Promise<T>;
  /** A plugin the run's team installed, at that version. */
  findPlugin(
    pluginId: string,
    version: string,
  ): Promise<{ manifest: PluginManifest; path: string } | null>;
  /**
   * An app this step built for a store, noted with the run: the run's page offers Submit for it
   * until it is sent. Returns its id.
   */
  storeBuild(build: StoreBuildNote): Promise<string>;
  /** The pipeline sent it itself: Submit is not offered. */
  storeBuildSent(id: string, sent: StoreBuildSent): Promise<void>;
}

export interface StoreBuildNote {
  store: "googleplay";
  /** The built file's name, as the run's artifact holds it. */
  file: string;
  appId: string;
  version: string;
  buildNumber: string;
  plan: AndroidSubmitPlan;
  /** The Vault name of the store key the step named; null: none named. */
  keyName: string | null;
}

/** Where a store build went, as the store answered. */
export interface StoreBuildSent {
  track: string;
  versionCode: number;
  draft: boolean;
}

const OK: StepResult = { code: 0, ended: null };
const FAILED: StepResult = { code: 1, ended: null };

export async function runStepKind(context: StepContext): Promise<StepResult> {
  switch (stepKind(context.step)) {
    case "checkout":
      return checkout(context);
    case "setup":
      return setup(context);
    case "cache":
      return cache(context);
    case "docker":
      return docker(context);
    case "store-build":
      return storeBuild(context);
    case "expo-build":
      return expoBuild(context);
    case "deploy":
      return deploy(context);
    case "download":
      return download(context);
    case "plugin":
      return plugin(context);
    default:
      return context.script(context.step.run ?? "");
  }
}

function sep(machine: Machine): string {
  return machine.os === "windows" ? "\\" : "/";
}

function join(machine: Machine, ...parts: string[]): string {
  const s = sep(machine);
  return parts
    .filter(Boolean)
    .map((part, index) => (index === 0 ? part : part.replaceAll(/[\\/]/g, s)))
    .join(s);
}

function sq(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function psq(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

// ------------------------------------------------------------------ checkout

async function checkout(context: StepContext): Promise<StepResult> {
  const { file, machine, run, dir } = context;
  if (file.source?.app) {
    const archive = await context.archive(await context.appId(file.source.app));
    await machine.exec(prepareCommand(machine.os, dir));
    context.system(`Copying ${file.source.app} (${formatBytes(archive.length)}).`);
    return context.exec(unpackCommand(machine.os, dir), archive);
  }
  if (!file.source?.repo) {
    context.system("checkout needs a source: in the file (an app or a repo).");
    return FAILED;
  }
  await machine.exec(prepareCommand(machine.os, dir));
  const ref = run.ref ?? file.source.ref ?? null;
  const steps = checkoutCommands({ shell: context.shell, repo: file.source.repo, ref });
  const tokenName = file.source.token ? vaultReferenceName(file.source.token) : null;
  context.system(`Fetching ${file.source.repo}${ref ? ` at ${ref}` : ""}.`);
  return context.script(
    steps.commands,
    steps.env(context.secrets.get(tokenName ?? REPO_TOKEN) ?? null),
  );
}

// --------------------------------------------------------------------- setup

const TOOL_TITLES: Record<PipelineTool, string> = {
  node: "Node",
  python: "Python",
  java: "Java",
  go: "Go",
};

/** The command that proves a tool works, run once it is on PATH. */
const VERSION_COMMANDS: Record<PipelineTool, string> = {
  node: "node --version",
  python: "python --version",
  java: "java -version",
  go: "go version",
};

export interface LocatedTool {
  version: string;
  home: string;
  bins: string[];
  homeVariable: string | null;
}

/** Puts a tool on PATH (and its home variable) for the rest of the run. */
export function applyTool(tool: LocatedTool, _machine: Machine, state: RunState): void {
  state.path.unshift(...tool.bins);
  if (tool.homeVariable) state.env[tool.homeVariable] = tool.home;
}

async function setup(context: StepContext): Promise<StepResult> {
  const wanted = context.step.setup;
  if (!wanted) return FAILED;
  const title = TOOL_TITLES[wanted.tool];
  const located = await context.tools.ensure(context, wanted);
  if ("error" in located) {
    context.system(located.error);
    return FAILED;
  }
  applyTool(located, context.machine, context.state);
  context.system(`${title} ${located.version} is on PATH for the rest of the run.`);
  return context.script(VERSION_COMMANDS[wanted.tool]);
}

// --------------------------------------------------------------------- cache

/** Which files decide a cache, when the step does not say. */
const DEFAULT_KEYS: Record<string, string[]> = {
  node_modules: [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
  ],
  ".venv": ["requirements.txt", "poetry.lock", "uv.lock", "Pipfile.lock"],
  venv: ["requirements.txt", "poetry.lock", "uv.lock", "Pipfile.lock"],
  ".m2": ["pom.xml"],
  repository: ["pom.xml"],
  ".gradle": ["build.gradle", "build.gradle.kts", "gradle.lockfile", "settings.gradle"],
  vendor: ["composer.lock", "go.sum", "Gemfile.lock"],
  ".pnpm-store": ["pnpm-lock.yaml"],
};

/** Caches larger than this are not kept. */
/**
 * Where a run keeps the token Zelyq's GitHub App gave for its repository: a name no Vault
 * entry can have, so a file can never ask for it by name.
 */
export const REPO_TOKEN = "zelyq:github-app";

const MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
/** Saved copies kept per pipeline, branch and folder. */
const KEEP_CACHES = 3;

function slug(value: string): string {
  return value.replaceAll(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "_";
}

async function cache(context: StepContext): Promise<StepResult> {
  const wanted = context.step.cache;
  if (!wanted) return FAILED;
  const { machine } = context;
  const name =
    wanted.path
      .replace(/^~[\\/]/, "")
      .split(/[\\/]/)
      .filter(Boolean)
      .pop() ?? wanted.path;
  const keyFiles = wanted.key ?? DEFAULT_KEYS[name] ?? null;
  if (!keyFiles) {
    context.system(
      `Say which files decide this cache, for example: cache: {path: ${wanted.path}, key: package-lock.json}`,
    );
    return FAILED;
  }

  // What decides its key.
  const windows = machine.os === "windows";
  const hashes = await context.exec(
    shellCommand(windows ? "powershell" : "sh"),
    windows
      ? [
          `Set-Location -LiteralPath ${psq(context.dir)}`,
          ...keyFiles.map(
            (f) =>
              `if (Test-Path -LiteralPath ${psq(f)}) { ${psq(`${f} `)} + (Get-FileHash -Algorithm SHA256 -LiteralPath ${psq(f)}).Hash.ToLower() }`,
          ),
          "",
        ].join("\r\n")
      : [
          `cd ${sq(context.dir)} || exit 1`,
          ...keyFiles.map(
            (f) =>
              `[ -f ${sq(f)} ] && printf '%s %s\\n' ${sq(f)} "$( (sha256sum ${sq(f)} 2>/dev/null || shasum -a 256 ${sq(f)}) | cut -d' ' -f1)"`,
          ),
          "true",
          "",
        ].join("\n"),
    { quiet: true },
  );
  if (hashes.ended) return hashes;
  const lines = hashes.stdout.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length === 0) {
    context.system(`None of ${keyFiles.join(", ")} is in the step's folder; nothing to cache.`);
    return OK;
  }
  return keepFolder(context, wanted.path, lines);
}

/**
 * Restores a folder an earlier run kept under the key these lines make, or
 * keeps it once the run passes: the cache step's work, and expo-build's.
 */
async function keepFolder(
  context: StepContext,
  folder: string,
  lines: string[],
): Promise<StepResult> {
  const { machine, run, file } = context;
  const windows = machine.os === "windows";
  const name =
    folder
      .replace(/^~[\\/]/, "")
      .split(/[\\/]/)
      .filter(Boolean)
      .pop() ?? folder;
  const target = folder.startsWith("~")
    ? windows
      ? `$env:USERPROFILE${folder.slice(1).replaceAll("/", "\\")}`
      : `$HOME${folder.slice(1)}`
    : join(machine, context.dir, folder);
  const key = createHash("sha256")
    .update([machine.os, folder, ...lines.sort()].join("\n"))
    .digest("hex")
    .slice(0, 24);
  const defaultScope = slug(file.source?.ref ?? "default");
  const scope = slug(run.branch ?? file.source?.ref ?? "default");
  const scopes = scope === defaultScope ? [scope] : [scope, defaultScope];
  const entry = (s: string) => [run.pipelineId, s, slug(folder), `${key}.tar.gz`];

  // The archive holds just that folder, by its name, under its parent.
  const parentOf = `"$(dirname ${target.startsWith("$HOME") ? `"${target}"` : sq(target)})"`;
  const base = name;

  if (machine.kind === "ssh") {
    const root = join(machine, machine.zelyqDir, "cache");
    const candidates = scopes.map((s) => join(machine, root, ...entry(s)));
    const restore = await context.exec(
      shellCommand(windows ? "powershell" : "sh"),
      cacheRestoreScript(machine.os, target, candidates),
      { quiet: true },
    );
    if (restore.ended) return restore;
    if (restore.code !== 0) {
      context.system(`Could not restore the cache of ${folder}; going on without it.`);
    }
    const hit = restore.stdout.trim();
    if (hit) {
      context.system(
        `Cache hit: ${folder}${hit.includes(`${sep(machine)}${defaultScope}${sep(machine)}`) && scope !== defaultScope ? ` (from ${file.source?.ref ?? "default"})` : ""}.`,
      );
      return OK;
    }
    context.system(`Cache miss: ${folder}. It will be saved if the run passes.`);
    const destination = candidates[0] as string;
    context.state.post.push(async (onMachine, log) => {
      const keptIn = join(onMachine, root, ...entry(scope).slice(0, 3));
      // Sent as the shell's input, so no quoting through cmd.exe or ssh.
      const saved = await onMachine
        .exec(shellCommand(windows ? "powershell" : "sh"), {
          stdin: cacheSaveScript(machine.os, target, base, keptIn, destination),
        })
        .catch(() => ({ code: 1 }));
      log.add(
        null,
        "system",
        saved.code === 0
          ? `Saved the cache of ${folder}.`
          : saved.code === 3
            ? `The cache of ${folder} was not saved: there is no such folder.`
            : saved.code === 4
              ? `The cache of ${folder} was not saved: it is larger than 2 GB.`
              : `The cache of ${folder} could not be saved.`,
      );
    });
    return OK;
  }

  // The local runner: caches live on this server and are streamed in and out.
  const candidates = scopes.map((s) => path.join(context.cacheDir, ...entry(s)));
  for (const candidate of candidates) {
    const stat = await fs.stat(candidate).catch(() => null);
    if (!stat) continue;
    const restored = await context.exec(
      `p=${parentOf}; mkdir -p "$p" && tar -xzf - -C "$p"`,
      createReadStream(candidate),
      { quiet: true },
    );
    if (restored.ended) return restored;
    if (restored.code === 0) {
      await fs.utimes(candidate, new Date(), new Date()).catch(() => undefined);
      context.system(`Cache hit: ${folder} (${formatBytes(stat.size)}).`);
      return OK;
    }
  }
  context.system(`Cache miss: ${folder}. It will be saved if the run passes.`);
  const destination = candidates[0] as string;
  context.state.post.push(async (onMachine, log) => {
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const part = `${destination}.part`;
    const output = createWriteStream(part);
    let size = 0;
    const tooBig = new AbortController();
    const packed = await onMachine
      .exec(
        `t=${target.startsWith("$HOME") ? `"${target}"` : sq(target)}; [ -d "$t" ] || exit 3; tar -czf - -C "$(dirname "$t")" ${sq(base)}`,
        {
          signal: tooBig.signal,
          onStdout: (chunk) => {
            size += chunk.length;
            if (size > MAX_CACHE_BYTES) tooBig.abort();
            else output.write(chunk);
          },
        },
      )
      .catch(() => ({ code: null }));
    await new Promise((resolve) => output.end(resolve));
    if (packed.code !== 0 || tooBig.signal.aborted) {
      await fs.rm(part, { force: true });
      log.add(
        null,
        "system",
        tooBig.signal.aborted
          ? `The cache of ${folder} was not saved: it is larger than 2 GB.`
          : packed.code === 3
            ? `The cache of ${folder} was not saved: there is no such folder.`
            : `The cache of ${folder} could not be saved.`,
      );
      return;
    }
    await fs.rename(part, destination);
    const keptIn = path.dirname(destination);
    const kept = await Promise.all(
      (await fs.readdir(keptIn))
        .filter((entryName) => entryName.endsWith(".tar.gz"))
        .map(async (entryName) => ({
          file: path.join(keptIn, entryName),
          at: (await fs.stat(path.join(keptIn, entryName))).mtimeMs,
        })),
    );
    for (const old of kept.sort((a, b) => b.at - a.at).slice(KEEP_CACHES)) {
      await fs.rm(old.file, { force: true });
    }
    log.add(null, "system", `Saved the cache of ${folder} (${formatBytes(size)}).`);
  });
  return OK;
}

// -------------------------------------------------------------------- docker

/** The registry an image lives in: its first part when that is a host name. */
export function registryOf(image: string): string | null {
  const first = image.split("/")[0] ?? "";
  return image.includes("/") &&
    (first.includes(".") || first.includes(":") || first === "localhost")
    ? first
    : null;
}

async function docker(context: StepContext): Promise<StepResult> {
  const spec = context.step.docker;
  if (!spec) return FAILED;
  if (context.machine.kind === "container") {
    context.system(
      "docker steps need a machine with Docker. The local runner's container has none: use an SSH runner (runs-on: [docker]) or ask an instance admin.",
    );
    return FAILED;
  }
  const password = spec.login
    ? context.secrets.get(vaultReferenceName(spec.login.password) ?? "")
    : null;
  const registry = spec.login?.registry ?? registryOf(spec.image);
  const short = context.stepId.replace(/^[a-z]+_/, "").slice(0, 12);
  const posix = isPosix(context.shell);
  const env: Record<string, string> = password ? { ZELYQ_REGISTRY_PASSWORD: password } : {};

  if (posix) {
    // Inside double quotes, so $ZELYQ_RUN_NUMBER in a tag is filled in.
    const dq = (value: string) => `"${value.replaceAll(/["\\`]/g, "\\$&")}"`;
    const refs = spec.tags.map((tag) => dq(`${spec.image}:${tag}`));
    const lines = [
      'command -v docker >/dev/null 2>&1 || { echo "Docker is not installed on this machine." >&2; exit 1; }',
      'docker info >/dev/null 2>&1 || { echo "This user cannot use Docker. Add it to the docker group (run the machine setup command again), or start Docker." >&2; exit 1; }',
    ];
    if (spec.login) {
      lines.push(
        // A login of this step only: its own Docker config folder, removed at the end.
        `export DOCKER_CONFIG="$ZELYQ_WORKSPACE/.zelyq-docker-${short}"`,
        'mkdir -p "$DOCKER_CONFIG"',
        `trap 'rm -rf "$DOCKER_CONFIG"' EXIT`,
        '[ -d "$HOME/.docker/cli-plugins" ] && ln -s "$HOME/.docker/cli-plugins" "$DOCKER_CONFIG/cli-plugins"',
        `printf '%s' "$ZELYQ_REGISTRY_PASSWORD" | docker login ${registry ? sq(registry) : ""} --username ${sq(spec.login.username)} --password-stdin`,
      );
    }
    lines.push(
      [
        "docker build",
        `-f ${sq(spec.file ?? "Dockerfile")}`,
        ...refs.map((ref) => `-t ${ref}`),
        ...Object.entries(spec["build-args"] ?? {}).map(
          ([k, v]) => `--build-arg ${dq(`${k}=${v}`)}`,
        ),
        sq(spec.context ?? "."),
      ].join(" "),
    );
    if (spec.push) {
      for (const ref of refs) lines.push(`docker push ${ref}`);
      lines.push(
        `echo "Pushed $(docker inspect --format '{{index .RepoDigests 0}}' ${refs[0]} 2>/dev/null || echo ${refs[0]})"`,
      );
    }
    return context.script(lines.join("\n"), env);
  }

  // PowerShell: $NAME in a tag becomes $env:NAME.
  const ps = (value: string) =>
    `"${value
      .replaceAll("`", "``")
      .replaceAll('"', '`"')
      .replaceAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, "$($env:$1)")}"`;
  const refs = spec.tags.map((tag) => ps(`${spec.image}:${tag}`));
  const lines = [
    "if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Docker is not installed on this machine.' }",
    "docker info *> $null; if ($LASTEXITCODE -ne 0) { throw 'This user cannot use Docker. Start Docker Desktop, or add the user to docker-users.' }",
    spec.login
      ? `$env:DOCKER_CONFIG = Join-Path $env:ZELYQ_WORKSPACE '.zelyq-docker-${short}'`
      : "",
    spec.login ? "New-Item -ItemType Directory -Force -Path $env:DOCKER_CONFIG | Out-Null" : "",
    "try {",
    spec.login
      ? `  $env:ZELYQ_REGISTRY_PASSWORD | docker login ${registry ? psq(registry) : ""} --username ${psq(spec.login.username)} --password-stdin`
      : "",
    `  docker build -f ${psq(spec.file ?? "Dockerfile")} ${refs.map((ref) => `-t ${ref}`).join(" ")} ${Object.entries(
      spec["build-args"] ?? {},
    )
      .map(([k, v]) => `--build-arg ${ps(`${k}=${v}`)}`)
      .join(" ")} ${psq(spec.context ?? ".")}`,
    ...(spec.push ? refs.map((ref) => `  docker push ${ref}`) : []),
    "} finally {",
    spec.login
      ? "  Remove-Item -Recurse -Force -LiteralPath $env:DOCKER_CONFIG -ErrorAction SilentlyContinue"
      : "",
    "}",
  ].filter(Boolean);
  return context.script(lines.join("\r\n"), env);
}

// -------------------------------------------------------------------- store-build

/**
 * Puts the store's ids and numbers into the run's own copy of app.json (never
 * the app's files). Read from ZELYQ_STORE_FIELDS, so nothing is pasted into code.
 */
const PATCH_APP_JSON = [
  "const fs = require('fs');",
  "const p = JSON.parse(process.env.ZELYQ_STORE_FIELDS);",
  "if (fs.existsSync('app.config.js') || fs.existsSync('app.config.ts')) console.log('Note: app.config is used; it must read app.json for the store ids to apply.');",
  "const j = JSON.parse(fs.readFileSync('app.json', 'utf8'));",
  "const e = j.expo || (j.expo = {});",
  "e.version = p.version;",
  "if (p.platform === 'ios') e.ios = Object.assign({}, e.ios, { bundleIdentifier: p.bundleId, buildNumber: String(p.build) });",
  "else e.android = Object.assign({}, e.android, { package: p.package, versionCode: Number(p.build) });",
  "fs.writeFileSync('app.json', JSON.stringify(j, null, 2));",
  "console.log('Building ' + (p.bundleId || p.package) + ' ' + p.version + ' (' + p.build + ')');",
].join(" ");

const INSTALL_DEPENDENCIES =
  "[ -d node_modules ] || { if [ -f package-lock.json ]; then npm ci; elif [ -f pnpm-lock.yaml ]; then npx --yes pnpm install --frozen-lockfile; elif [ -f yarn.lock ]; then npx --yes yarn install --frozen-lockfile; else npm install; fi; }";

/**
 * The Android SDK: the machine's own ($ANDROID_HOME), or the command-line tools
 * installed once per machine in ~/.zelyq-android-sdk; licences accepted.
 */
const ANDROID_SDK_LINES = [
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, run as written.
  'SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"',
  'if [ -z "$SDK" ] || [ ! -d "$SDK" ]; then',
  '  SDK="$HOME/.zelyq-android-sdk"',
  '  if [ ! -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then',
  '    echo "Installing the Android SDK command-line tools in $SDK (once per machine)."',
  // Unpacks with whatever the machine has: unzip, Python, or the JDK's jar (Java is checked above).
  "    unpack() {",
  '      if command -v unzip >/dev/null 2>&1; then unzip -q "$1"',
  '      elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$1" .',
  '      elif command -v jar >/dev/null 2>&1; then jar xf "$1"',
  '      else echo "This machine cannot unpack a zip: install unzip (sudo apt-get install -y unzip)." >&2; return 1',
  "      fi",
  "    }",
  '    case "$(uname -s)" in Darwin) OSN=mac;; *) OSN=linux;; esac',
  '    mkdir -p "$SDK/cmdline-tools"',
  '    ZIP="$(mktemp)"',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, run as written.
  '    curl -fsSL -o "$ZIP" "https://dl.google.com/android/repository/commandlinetools-${OSN}-13114758_latest.zip"',
  '    (cd "$SDK/cmdline-tools" && rm -rf latest cmdline-tools && unpack "$ZIP" && chmod -R u+x cmdline-tools/bin && mv cmdline-tools latest)',
  '    rm -f "$ZIP"',
  "  fi",
  "fi",
  'export ANDROID_HOME="$SDK" ANDROID_SDK_ROOT="$SDK"',
  'if [ -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then',
  '  yes | "$SDK/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null 2>&1 || true',
  "fi",
];

/** The Android build, as a script: SDK (installed once per machine when missing), prebuild, signed bundle. */
export function androidStoreScript(): string {
  return [
    "set -e",
    '[ -f app.json ] || { echo "There is no app.json here: store-build builds Expo apps." >&2; exit 1; }',
    'command -v node >/dev/null 2>&1 || { echo "Node is not installed: put setup: node@22 before this step." >&2; exit 1; }',
    'command -v java >/dev/null 2>&1 || { echo "Java is not installed: put setup: java@17 before this step." >&2; exit 1; }',
    'node -e "$ZELYQ_PATCH_APP_JSON"',
    INSTALL_DEPENDENCIES,
    ...ANDROID_SDK_LINES,
    "[ -d android ] || CI=1 EXPO_NO_TELEMETRY=1 npx expo prebuild --platform android --no-install",
    'KS="$(mktemp -d)"',
    'trap \'rm -rf "$KS"; [ -f android/gradle.properties ] && sed -i.zelyq "/^android\\.injected\\.signing/d" android/gradle.properties && rm -f android/gradle.properties.zelyq\' EXIT',
    "printf '%s' \"$ZELYQ_KEYSTORE_B64\" | tr -d '\\r\\n ' | base64 -d > \"$KS/upload.keystore\" 2>/dev/null || printf '%s' \"$ZELYQ_KEYSTORE_B64\" | tr -d '\\r\\n ' | base64 -D > \"$KS/upload.keystore\"",
    "{",
    "  printf '\\nandroid.injected.signing.store.file=%s\\n' \"$KS/upload.keystore\"",
    "  printf 'android.injected.signing.store.password=%s\\n' \"$ZELYQ_KEYSTORE_PASSWORD\"",
    "  printf 'android.injected.signing.key.alias=%s\\n' \"$ZELYQ_KEY_ALIAS\"",
    "  printf 'android.injected.signing.key.password=%s\\n' \"$ZELYQ_KEY_PASSWORD\"",
    "} >> android/gradle.properties",
    "(cd android && chmod +x gradlew && ./gradlew --no-daemon :app:bundleRelease)",
    "mkdir -p store-build/android",
    "cp android/app/build/outputs/bundle/release/app-release.aab store-build/android/app-release.aab",
    'echo "Signed bundle: store-build/android/app-release.aab ($(du -h store-build/android/app-release.aab | cut -f1))"',
  ].join("\n");
}

/**
 * Zelyq's own keychain on the team's Mac, made once and kept, made the user's
 * default for the build (the caller's trap puts the old list back).
 */
const IOS_KEYCHAIN_LINES = [
  'KC="$HOME/Library/Keychains/zelyq-signing.keychain-db"',
  'KCPW_FILE="$HOME/.zelyq-signing-keychain"',
  '[ -f "$KCPW_FILE" ] || (umask 077; openssl rand -hex 24 > "$KCPW_FILE")',
  'KCPW="$(cat "$KCPW_FILE")"',
  '[ -f "$KC" ] || security create-keychain -p "$KCPW" "$KC"',
  'security unlock-keychain -p "$KCPW" "$KC"',
  'security set-keychain-settings -lut 21600 "$KC"',
  // A runner started as a background service has no keychain of its own yet: "security"
  // then fails, and with pipefail the build would stop here. There is nothing to restore.
  'OLD_LIST="$({ security list-keychains -d user 2>/dev/null || true; } | tr -d \'"\' | xargs)"',
  'OLD_DEFAULT="$({ security default-keychain -d user 2>/dev/null || true; } | tr -d \'"\' | xargs)"',
  'security list-keychains -d user -s "$KC" $OLD_LIST',
  'security default-keychain -d user -s "$KC"',
  // Xcode looks only in the keychain list macOS is using. In the system's session (a launchd
  // daemon started without a session of its own) that list ignores the user's, and the build
  // would fail much later, at signing. macOS may show a temporary folder under /private.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax (the path without "/private").
  'security list-keychains | grep -qF "${KC#/private}" || { echo "Xcode cannot see the build\'s keychain: this runner runs in macOS\'s system session, where the user\'s keychains are ignored. Update the runner: install it again from Pipelines → Runners, or on the Mac run: sudo /usr/libexec/PlistBuddy -c \\"Add :SessionCreate bool true\\" /Library/LaunchDaemons/dev.zelyq.runner.plist, then restart it (sudo launchctl bootout system/dev.zelyq.runner; sudo launchctl bootstrap system /Library/LaunchDaemons/dev.zelyq.runner.plist)." >&2; exit 1; }',
];

/**
 * A keychain of the run's own, in its temporary folder: made empty, made the user's default for
 * the build, and deleted with the run. A certificate from Vault goes in here, so nothing of it
 * stays on the Mac, and no keychain from an earlier run (perhaps made by another user) is written.
 */
const IOS_RUN_KEYCHAIN_LINES = [
  'KC="$KEYDIR/signing.keychain-db"',
  'KCPW="$(openssl rand -hex 24)"',
  'security create-keychain -p "$KCPW" "$KC" || { echo "This Mac would not make a keychain for the build (as $(id -un), in $KEYDIR)." >&2; exit 1; }',
  'security unlock-keychain -p "$KCPW" "$KC"',
  'security set-keychain-settings -lut 21600 "$KC"',
  ...IOS_KEYCHAIN_LINES.slice(-5),
];

/**
 * The team's certificates (from Vault, or credentials.json: KEYDIR/p12-N.path and its password)
 * into the run's keychain. macOS reads only the older .p12 format, so one written by OpenSSL 3 is
 * first written again in it, with macOS's own openssl (LibreSSL).
 */
const IOS_TEAM_CERTIFICATE_LINES = [
  'for P12_FILE in "$KEYDIR"/p12-*.path; do',
  '  [ -f "$P12_FILE" ] || continue',
  '  P12="$(cat "$P12_FILE")"',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax (the password file beside it).
  '  P12PW="$(cat "${P12_FILE%.path}.password")"',
  '  REPW="$(openssl rand -hex 16)"',
  '  if P12PW="$P12PW" /usr/bin/openssl pkcs12 -in "$P12" -passin env:P12PW -nodes -out "$KEYDIR/team.pem" 2>/dev/null \\',
  '    && REPW="$REPW" /usr/bin/openssl pkcs12 -export -in "$KEYDIR/team.pem" -out "$KEYDIR/legacy.p12" -passout env:REPW -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 2>/dev/null; then',
  '    P12="$KEYDIR/legacy.p12"; P12PW="$REPW"',
  "  fi",
  '  rm -f "$KEYDIR/team.pem"',
  '  security import "$P12" -k "$KC" -P "$P12PW" -T /usr/bin/codesign -T /usr/bin/security >/dev/null || { echo "The certificate could not be added to the build\'s keychain. Check its password, and that the .p12 holds the private key (export it from Keychain Access with its key)." >&2; exit 1; }',
  '  rm -f "$KEYDIR/legacy.p12"',
  "done",
  'security set-key-partition-list -S apple-tool:,apple: -s -k "$KCPW" "$KC" >/dev/null',
];

/**
 * The iOS build, on the team's Mac: prebuild, archive, then export straight
 * to App Store Connect. Signing is Xcode's own, with the team's API key: the
 * certificates live in a keychain of Zelyq's own on that Mac, made once and
 * kept, so Apple's certificates are not made again for every build.
 */
export function iosStoreScript(upload: boolean): string {
  return [
    "set -e",
    '[ "$(uname -s)" = Darwin ] || { echo "iOS builds need a Mac: run this stage on the team\'s Mac (runs-on: [macos])." >&2; exit 1; }',
    'command -v xcodebuild >/dev/null 2>&1 || { echo "Xcode is not installed on this Mac. Install it, open it once, then run: sudo xcodebuild -license accept" >&2; exit 1; }',
    'command -v pod >/dev/null 2>&1 || { echo "CocoaPods is not installed on this Mac: brew install cocoapods" >&2; exit 1; }',
    'command -v node >/dev/null 2>&1 || { echo "Node is not installed: put setup: node@22 before this step." >&2; exit 1; }',
    '[ -f app.json ] || { echo "There is no app.json here: store-build builds Expo apps." >&2; exit 1; }',
    'node -e "$ZELYQ_PATCH_APP_JSON"',
    INSTALL_DEPENDENCIES,
    'KEYDIR="$(mktemp -d)"',
    'printf \'%s\\n\' "$ZELYQ_ASC_KEY" > "$KEYDIR/AuthKey_$ZELYQ_KEY_ID.p8"',
    ...IOS_KEYCHAIN_LINES,
    // Putting the Mac's keychains back is best effort: under set -e a failure here (an old default
    // keychain since deleted) would stop the clean-up and fail a build that worked.
    'trap \'security list-keychains -d user -s $OLD_LIST 2>/dev/null || true; [ -f "$OLD_DEFAULT" ] && security default-keychain -d user -s "$OLD_DEFAULT" 2>/dev/null || true; rm -rf "$KEYDIR"\' EXIT',
    "[ -d ios ] || CI=1 EXPO_NO_TELEMETRY=1 npx expo prebuild --platform ios --no-install",
    "(cd ios && pod install)",
    'WS="$(ls -d ios/*.xcworkspace | head -n 1)"',
    '[ -n "$WS" ] || { echo "No Xcode workspace was made in ios/." >&2; exit 1; }',
    'SCHEME="$(basename "$WS" .xcworkspace)"',
    'AUTH="-allowProvisioningUpdates -authenticationKeyPath $KEYDIR/AuthKey_$ZELYQ_KEY_ID.p8 -authenticationKeyID $ZELYQ_KEY_ID -authenticationKeyIssuerID $ZELYQ_ISSUER_ID"',
    "mkdir -p store-build/ios",
    'xcodebuild -quiet -workspace "$WS" -scheme "$SCHEME" -configuration Release -destination generic/platform=iOS -archivePath store-build/ios/App.xcarchive DEVELOPMENT_TEAM="$ZELYQ_TEAM_ID" CODE_SIGN_STYLE=Automatic $AUTH archive',
    'cat > "$KEYDIR/ExportOptions.plist" <<PLIST',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "<key>method</key><string>app-store-connect</string>",
    `<key>destination</key><string>${upload ? "upload" : "export"}</string>`,
    "<key>teamID</key><string>$ZELYQ_TEAM_ID</string>",
    "<key>signingStyle</key><string>automatic</string>",
    "<key>uploadSymbols</key><true/>",
    "<key>manageAppVersionAndBuildNumber</key><false/>",
    "</dict></plist>",
    "PLIST",
    'xcodebuild -quiet -exportArchive -archivePath store-build/ios/App.xcarchive -exportPath store-build/ios/export -exportOptionsPlist "$KEYDIR/ExportOptions.plist" $AUTH',
    upload
      ? 'echo "Uploaded to App Store Connect. Apple now processes the build (usually 5 to 30 minutes)."'
      : 'echo "Exported: store-build/ios/export"',
  ].join("\n");
}

async function storeBuild(context: StepContext): Promise<StepResult> {
  const spec = context.step["store-build"];
  if (!spec) return FAILED;
  if (!isPosix(context.shell) || context.machine.os === "windows") {
    context.system(
      "store-build runs on Linux or macOS machines (iOS only on a Mac). Run this stage on one of those.",
    );
    return FAILED;
  }
  const secret = (value: string | undefined) =>
    value ? (context.secrets.get(vaultReferenceName(value) ?? "") ?? "") : "";
  const fields = {
    platform: spec.platform,
    version: spec.version,
    build: spec.build,
    bundleId: spec["bundle-id"] ?? null,
    package: spec.package ?? null,
  };
  if (spec.platform === "ios") {
    if (context.machine.kind === "container") {
      context.system("iOS builds need the team's Mac: run this stage there (runs-on: [macos]).");
      return FAILED;
    }
    const key = secret(spec["api-key"]);
    if (!key) {
      context.system(
        `${spec["api-key"]} is empty or missing in Vault: add the App Store Connect key (.p8) there.`,
      );
      return FAILED;
    }
    return context.script(iosStoreScript(spec.upload), {
      ZELYQ_PATCH_APP_JSON: PATCH_APP_JSON,
      ZELYQ_STORE_FIELDS: JSON.stringify(fields),
      ZELYQ_ASC_KEY: key,
      ZELYQ_KEY_ID: spec["key-id"] ?? "",
      ZELYQ_ISSUER_ID: spec["issuer-id"] ?? "",
      ZELYQ_TEAM_ID: spec["team-id"] ?? "",
    });
  }
  const keystore = secret(spec.keystore);
  if (!keystore) {
    context.system(
      `${spec.keystore} is empty or missing in Vault: add the upload keystore (base64) there.`,
    );
    return FAILED;
  }
  return context.script(androidStoreScript(), {
    ZELYQ_PATCH_APP_JSON: PATCH_APP_JSON,
    ZELYQ_STORE_FIELDS: JSON.stringify(fields),
    ZELYQ_KEYSTORE_B64: keystore,
    ZELYQ_KEYSTORE_PASSWORD: secret(spec["keystore-password"]),
    ZELYQ_KEY_ALIAS: spec["key-alias"] ?? "upload",
    ZELYQ_KEY_PASSWORD: secret(spec["key-password"]),
  });
}

// -------------------------------------------------------------------- expo-build

/** Whether the stages a machine serves build an Android app: they get the Android image. */
export function buildsAndroid(file: PipelineFile, lane: number | null): boolean {
  const stages = lane === null ? file.stages : file.stages.slice(lane, lane + 1);
  return stages.some((stage) =>
    stage.steps.some(
      (step) =>
        step["expo-build"]?.platform === "android" || step["store-build"]?.platform === "android",
    ),
  );
}

/**
 * The app's fingerprint, as Expo computes it (@expo/fingerprint, which comes
 * with expo), for one platform: the same native parts give the same hash.
 * Without that package, a hash of the files that decide the native project.
 */
export const EXPO_FINGERPRINT_JS = [
  "const fs = require('fs'), path = require('path'), crypto = require('crypto');",
  "const root = process.cwd();",
  "(async () => {",
  "  try {",
  "    const expo = path.dirname(require.resolve('expo/package.json', { paths: [root] }));",
  "    const fp = require(require.resolve('@expo/fingerprint', { paths: [root, expo] }));",
  "    const made = await fp.createFingerprintAsync(root, { platforms: [process.env.ZELYQ_PLATFORM] });",
  "    console.log(made.hash);",
  "    return;",
  "  } catch {}",
  "  const h = crypto.createHash('sha1');",
  "  for (const f of ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'app.json', 'app.config.js', 'app.config.ts']) {",
  "    try { h.update(f); h.update(fs.readFileSync(path.join(root, f))); } catch {}",
  "  }",
  "  console.log(h.digest('hex'));",
  "})();",
].join("\n");

/** Android: the version and build number (and an application id given by the step) into the native project. */
export const EXPO_ANDROID_VERSION_JS = [
  "const fs = require('fs');",
  "const file = ['android/app/build.gradle', 'android/app/build.gradle.kts'].find((f) => fs.existsSync(f));",
  "if (!file) { console.error('There is no android/app/build.gradle after prebuild.'); process.exit(1); }",
  "const n = process.env.ZELYQ_BUILD_NUMBER, v = process.env.ZELYQ_VERSION, id = process.env.ZELYQ_SET_APP_ID || '';",
  "let s = fs.readFileSync(file, 'utf8'), found = 0;",
  "s = s.replace(/(versionCode\\s*=?\\s*)\\d+/, (m, a) => { found++; return a + n; });",
  "s = s.replace(/(versionName\\s*=?\\s*)([\"'])[^\"']*\\2/, (m, a, q) => { found++; return a + q + v + q; });",
  "if (id) s = s.replace(/(applicationId\\s*=?\\s*)([\"'])[^\"']*\\2/, (m, a, q) => a + q + id + q);",
  "if (found < 2) { console.error('versionCode or versionName is not in ' + file + '.'); process.exit(1); }",
  "fs.writeFileSync(file, s);",
  "console.log('Version ' + v + ' (' + n + ') in ' + file + (id ? ', application id ' + id : '') + '.');",
].join("\n");

/** Android: expo-updates' channel, as `eas build` writes it, into the manifest. */
export const EXPO_ANDROID_CHANNEL_JS = [
  "const fs = require('fs');",
  "const file = 'android/app/src/main/AndroidManifest.xml';",
  "if (!fs.existsSync(file)) { console.error('There is no ' + file + '.'); process.exit(1); }",
  "const name = 'expo.modules.updates.UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY';",
  "const value = JSON.stringify({ 'expo-channel-name': process.env.ZELYQ_CHANNEL }).replace(/\"/g, '&quot;');",
  "const tag = '<meta-data android:name=\"' + name + '\" android:value=\"' + value + '\"/>';",
  "const existing = new RegExp('<meta-data[^>]*android:name=\"' + name.replace(/\\./g, '\\\\.') + '\"[^>]*/>');",
  "let s = fs.readFileSync(file, 'utf8');",
  "s = existing.test(s) ? s.replace(existing, tag) : s.replace('</application>', '  ' + tag + '\\n    </application>');",
  "fs.writeFileSync(file, s);",
  "console.log('Update channel: ' + process.env.ZELYQ_CHANNEL + '.');",
].join("\n");

/**
 * Android: the upload key into the run's copy of gradle.properties (the
 * script's trap takes it out again), from Vault or the repository's
 * credentials.json (eas.json credentialsSource: local).
 */
export const EXPO_ANDROID_SIGNING_JS = [
  "const fs = require('fs'), path = require('path');",
  "let file, storePassword, alias, keyPassword, from;",
  "if (process.env.ZELYQ_SIGNING === 'local') {",
  "  let k;",
  "  try { k = JSON.parse(fs.readFileSync('credentials.json', 'utf8')).android.keystore; } catch {}",
  "  if (!k || !k.keystorePath) { console.error('credentials.json has no android.keystore.keystorePath.'); process.exit(1); }",
  "  file = path.resolve(k.keystorePath); storePassword = k.keystorePassword; alias = k.keyAlias; keyPassword = k.keyPassword; from = 'credentials.json';",
  "} else {",
  "  file = process.env.ZELYQ_KS_FILE; storePassword = process.env.ZELYQ_KEYSTORE_PASSWORD; alias = process.env.ZELYQ_KEY_ALIAS; keyPassword = process.env.ZELYQ_KEY_PASSWORD; from = 'the upload key in Vault';",
  "}",
  "if (!file || !fs.existsSync(file)) { console.error('The keystore is not there: ' + file); process.exit(1); }",
  "const clean = (v) => String(v == null ? '' : v).replace(/\\\\/g, '\\\\\\\\').replace(/[\\r\\n]/g, '');",
  "const lines = [['store.file', file], ['store.password', storePassword], ['key.alias', alias], ['key.password', keyPassword]];",
  "fs.appendFileSync('android/gradle.properties', '\\n' + lines.map(([k, v]) => 'android.injected.signing.' + k + '=' + clean(v)).join('\\n') + '\\n');",
  "console.log('Signing with ' + from + ' (key ' + alias + ').');",
].join("\n");

/**
 * A plist in Apple's XML form, read into plain values (dict, array, string, number, true/false;
 * date and data stay text). For entitlements files and provisioning profiles, without a keychain
 * or macOS's own tools, so it can be tested anywhere.
 */
const PLIST_JS = String.raw`function parsePlist(xml) {
  const tokens = String(xml).replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->/g, '').match(/<[^>]+>|[^<]+/g) || [];
  let i = 0;
  const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const skip = () => { while (i < tokens.length && tokens[i][0] !== '<') i++; };
  const text = () => { let s = ''; while (i < tokens.length && tokens[i][0] !== '<') s += tokens[i++]; return unescape(s); };
  const value = () => {
    skip();
    if (i >= tokens.length) throw new Error('The plist ends too soon.');
    const tag = tokens[i++];
    if (tag === '<true/>') return true;
    if (tag === '<false/>') return false;
    if (tag === '<dict/>') return {};
    if (tag === '<array/>') return [];
    if (/^<\w+\/>$/.test(tag)) return '';
    const name = (tag.match(/^<(\w+)/) || [])[1];
    if (name === 'plist') return value();
    if (name === 'dict') {
      const out = {};
      for (;;) {
        skip();
        if (i >= tokens.length) throw new Error('The plist ends too soon.');
        if (tokens[i] === '</dict>') { i++; return out; }
        i++;
        const key = text();
        i++;
        out[key] = value();
      }
    }
    if (name === 'array') {
      const out = [];
      for (;;) {
        skip();
        if (i >= tokens.length) throw new Error('The plist ends too soon.');
        if (tokens[i] === '</array>') { i++; return out; }
        out.push(value());
      }
    }
    const s = text();
    i++;
    return name === 'integer' || name === 'real' ? Number(s) : s;
  };
  return value();
}`;

/**
 * The entitlements that are capabilities of an App ID, and the capability each turns on at Apple
 * (the App Store Connect API's capabilityType), as eas build syncs them.
 */
export const IOS_CAPABILITIES: Record<string, string> = {
  "aps-environment": "PUSH_NOTIFICATIONS",
  "com.apple.developer.ClassKit-environment": "CLASSKIT",
  "com.apple.developer.applesignin": "APPLE_ID_AUTH",
  "com.apple.developer.associated-domains": "ASSOCIATED_DOMAINS",
  "com.apple.developer.associated-domains.mdm-managed": "MDM_MANAGED_ASSOCIATED_DOMAINS",
  "com.apple.developer.authentication-services.autofill-credential-provider":
    "AUTOFILL_CREDENTIAL_PROVIDER",
  "com.apple.developer.coremedia.hls.low-latency": "COREMEDIA_HLS_LOW_LATENCY",
  "com.apple.developer.default-data-protection": "DATA_PROTECTION",
  "com.apple.developer.devicecheck.appattest-environment": "APP_ATTEST",
  "com.apple.developer.family-controls": "FAMILY_CONTROLS",
  "com.apple.developer.fileprovider.testing-mode": "FILEPROVIDER_TESTINGMODE",
  "com.apple.developer.group-session": "GROUP_ACTIVITIES",
  "com.apple.developer.healthkit": "HEALTHKIT",
  "com.apple.developer.healthkit.recalibrate-estimates": "HEALTHKIT_RECALIBRATE_ESTIMATES",
  "com.apple.developer.homekit": "HOMEKIT",
  "com.apple.developer.icloud-container-identifiers": "ICLOUD",
  "com.apple.developer.in-app-payments": "APPLE_PAY",
  "com.apple.developer.journal.allow": "JOURNALING_SUGGESTIONS",
  "com.apple.developer.kernel.extended-virtual-addressing": "EXTENDED_VIRTUAL_ADDRESSING",
  "com.apple.developer.kernel.increased-memory-limit": "INCREASED_MEMORY_LIMIT",
  "com.apple.developer.managed-app-distribution.install-ui": "MANAGED_APP_INSTALLATION_UI",
  "com.apple.developer.maps": "MAPS",
  "com.apple.developer.matter.allow-setup-payload": "MATTER_ALLOW_SETUP_PAYLOAD",
  "com.apple.developer.media-device-discovery-extension": "MEDIA_DEVICE_DISCOVERY",
  "com.apple.developer.networking.HotspotConfiguration": "HOT_SPOT",
  "com.apple.developer.networking.custom-protocol": "NETWORK_CUSTOM_PROTOCOL",
  "com.apple.developer.networking.multipath": "MULTIPATH",
  "com.apple.developer.networking.networkextension": "NETWORK_EXTENSIONS",
  "com.apple.developer.networking.slicing.appcategory": "NETWORK_SLICING",
  "com.apple.developer.networking.slicing.trafficcategory": "NETWORK_SLICING",
  "com.apple.developer.networking.vpn.api": "PERSONAL_VPN",
  "com.apple.developer.networking.wifi-info": "ACCESS_WIFI_INFORMATION",
  "com.apple.developer.nfc.readersession.formats": "NFC_TAG_READING",
  "com.apple.developer.on-demand-install-capable": "ONDEMANDINSTALL_EXTENSIONS",
  "com.apple.developer.pass-type-identifiers": "WALLET",
  "com.apple.developer.pay-later-merchandising": "APPLE_PAY_LATER_MERCHANDISING",
  "com.apple.developer.proximity-reader.identity.display": "TAP_TO_DISPLAY_ID",
  "com.apple.developer.proximity-reader.payment.acceptance": "TAP_TO_PAY_ON_IPHONE",
  "com.apple.developer.push-to-talk": "PUSH_TO_TALK",
  "com.apple.developer.sensitivecontentanalysis.client": "SENSITIVE_CONTENT_ANALYSIS",
  "com.apple.developer.shared-with-you": "SHARED_WITH_YOU",
  "com.apple.developer.shared-with-you.collaboration": "MESSAGES_COLLABORATION",
  "com.apple.developer.siri": "SIRIKIT",
  "com.apple.developer.submerged-shallow-depth-and-pressure": "SHALLOW_DEPTH_PRESSURE",
  "com.apple.developer.system-extension.install": "SYSTEM_EXTENSION_INSTALL",
  "com.apple.developer.user-fonts": "FONT_INSTALLATION",
  "com.apple.developer.user-management": "USER_MANAGEMENT",
  "com.apple.developer.usernotifications.communication": "USERNOTIFICATIONS_COMMUNICATION",
  "com.apple.developer.usernotifications.time-sensitive": "USERNOTIFICATIONS_TIMESENSITIVE",
  "com.apple.developer.weatherkit": "WEATHERKIT",
  "com.apple.external-accessory.wireless-configuration": "WIRELESS_ACCESSORY_CONFIGURATION",
  "com.apple.security.application-groups": "APP_GROUPS",
  "inter-app-audio": "INTER_APP_AUDIO",
};

/**
 * Entitlements whose values are identifiers of the team's, each assigned to the App ID by hand at
 * Apple (the App Store Connect API cannot, with a key or otherwise), and where to do it.
 */
const IOS_ASSIGNED_IDS: Record<string, string> = {
  "com.apple.security.application-groups": "App Groups",
  "com.apple.developer.in-app-payments": "Apple Pay (Merchant IDs)",
  "com.apple.developer.icloud-container-identifiers": "iCloud (containers)",
};

/** Entitlements a profile always carries once the capability is on: without them, export fails. */
const IOS_PROFILE_MUST_CARRY: Record<string, string> = {
  "aps-environment": "Push Notifications",
  "com.apple.developer.associated-domains": "Associated Domains",
  "com.apple.developer.applesignin": "Sign in with Apple",
};

/** The App Store Connect key from Vault (the .p8 text, or its base64) as PEM, or the step stops. */
const ASC_PEM_JS = [
  "const raw = String(process.env.ZELYQ_ASC_KEY || '').trim();",
  "const pem = raw.includes('BEGIN') ? raw : Buffer.from(raw, 'base64').toString('utf8');",
  "if (!pem.includes('PRIVATE KEY')) { console.error('The App Store Connect key in Vault is not a .p8 key (its text starts with -----BEGIN PRIVATE KEY-----).'); process.exit(1); }",
].join("\n");

/** iOS: the App Store Connect key as the file xcodebuild reads (signing, upload), in KEYDIR. */
export const IOS_ASC_KEY_JS = [
  "const fs = require('fs'), path = require('path');",
  ASC_PEM_JS,
  "fs.writeFileSync(path.join(process.env.KEYDIR, 'AuthKey_' + process.env.ZELYQ_KEY_ID + '.p8'), pem.endsWith('\\n') ? pem : pem + '\\n', { mode: 0o600 });",
].join("\n");

/**
 * iOS: credentials.json's certificates and profiles, as files the script reads: one entry for the
 * app (ios.provisioningProfilePath), or one per target, by its name in Xcode (ios.MyApp,
 * ios.MyAppShare), as eas build reads them.
 */
export const EXPO_IOS_CREDENTIALS_JS = String.raw`const fs = require('fs'), path = require('path');
const fail = (m) => { console.error(m); process.exit(1); };
let ios;
try { ios = JSON.parse(fs.readFileSync('credentials.json', 'utf8')).ios; } catch {}
if (!ios || typeof ios !== 'object') fail('credentials.json has no ios: give its provisioningProfilePath and distributionCertificate.');
const entries = ios.provisioningProfilePath || ios.distributionCertificate ? [['', ios]] : Object.entries(ios);
if (entries.length === 0) fail('credentials.json has no ios: give its provisioningProfilePath and distributionCertificate.');
const dir = process.env.KEYDIR, profiles = {}, certificates = [];
for (const [name, c] of entries) {
  const where = 'credentials.json' + "'s ios" + (name ? '.' + name : '');
  if (!c || !c.provisioningProfilePath || !c.distributionCertificate || !c.distributionCertificate.path)
    fail(where + ' has no provisioningProfilePath and distributionCertificate.path.');
  profiles[name] = path.resolve(c.provisioningProfilePath);
  const p12 = path.resolve(c.distributionCertificate.path);
  if (certificates.includes(p12)) continue;
  const n = certificates.push(p12) - 1;
  fs.writeFileSync(path.join(dir, 'p12-' + n + '.path'), p12);
  fs.writeFileSync(path.join(dir, 'p12-' + n + '.password'), String(c.distributionCertificate.password || ''), { mode: 0o600 });
}
fs.writeFileSync(path.join(dir, 'credentials-profiles.json'), JSON.stringify(profiles));
console.log('Signing with credentials.json' + (entries.length > 1 ? ' (' + entries.map(([n]) => n).join(', ') + ')' : '') + '.');`;

/**
 * iOS, after prebuild: every target the build signs, read from the Xcode project as eas build
 * does (the scheme's app and, through its dependencies, its extensions, widgets, App Clip and
 * watch app), each with its bundle id and entitlements, as Xcode resolves them.
 *
 * `find` writes them to KEYDIR/targets.json; the step's bundle-id replaces the app's, and its
 * prefix in the others (com.acme.shop.share), target by target. `apply` reads each target's
 * profile (made at Apple, from Vault, or from credentials.json), checks that it fits the target,
 * installs it, and sets the target to sign with it and the certificate it names.
 */
export const IOS_TARGETS_JS = String.raw`const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
${PLIST_JS}
const root = process.cwd(), dir = process.env.KEYDIR, conf = process.env.ZELYQ_CONFIGURATION || 'Release';
const fail = (m) => { throw new Error(m); };
const quote =(v) => '"' + String(v).replace(/"/g, '\\"') + '"';
let IOSConfig = null;
try {
  const expo = path.dirname(require.resolve('expo/package.json', { paths: [root] }));
  IOSConfig = require(require.resolve('@expo/config-plugins', { paths: [root, expo] })).IOSConfig;
} catch {}
const canEdit = Boolean(IOSConfig && IOSConfig.Target && IOSConfig.Target.findApplicationTargetWithDependenciesAsync && IOSConfig.XcodeUtils && IOSConfig.ProvisioningProfile);
const label = (t) => (t.name ? t.name + ' (' + t.bundleId + ')' : t.bundleId);

function settingsOf(args) {
  const out = cp.execFileSync('xcodebuild', [...args, '-configuration', conf, '-showBuildSettings', '-json'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out.slice(out.indexOf('[')));
}

function setForTarget(name, settings) {
  const project = IOSConfig.XcodeUtils.getPbxproj(root);
  const [, target] = IOSConfig.Target.findNativeTargetByName(project, name);
  for (const [, item] of IOSConfig.XcodeUtils.getBuildConfigurationsForListId(project, target.buildConfigurationList))
    if (String(item.name).replace(/"/g, '') === conf) Object.assign(item.buildSettings, settings);
  fs.writeFileSync(project.filepath, project.writeSync());
}

async function find() {
  const scheme = process.env.SCHEME;
  let entries;
  if (canEdit) {
    const app = await IOSConfig.Target.findApplicationTargetWithDependenciesAsync(root, scheme);
    const names = [];
    const walk = (t) => { if (t.signable !== false && !names.includes(t.name)) names.push(t.name); for (const d of t.dependencies || []) walk(d); };
    walk(app);
    const project = fs.readdirSync('ios').find((f) => f.endsWith('.xcodeproj') && f !== 'Pods.xcodeproj');
    const all = settingsOf(['-project', path.join('ios', project), ...names.flatMap((n) => ['-target', n])]);
    entries = names.map((n) => all.find((e) => e.target === n)).filter(Boolean);
  } else {
    entries = settingsOf([process.env.ZELYQ_XFLAG, process.env.ZELYQ_XPATH, '-scheme', scheme]);
  }
  let targets = [];
  for (const e of entries) {
    const s = e.buildSettings || {};
    if (!['app', 'appex'].includes(s.WRAPPER_EXTENSION) || !s.PRODUCT_BUNDLE_IDENTIFIER) continue;
    if (targets.some((t) => t.name === e.target)) continue;
    targets.push({ name: e.target, bundleId: s.PRODUCT_BUNDLE_IDENTIFIER, kind: s.WRAPPER_EXTENSION, settings: s });
  }
  // The app first: its bundle id is the one the others are named after.
  targets = [...targets.filter((t) => t.kind === 'app'), ...targets.filter((t) => t.kind !== 'app')];
  if (targets.length === 0) fail('The scheme ' + scheme + ' builds no app: set eas.json ios.scheme to the app\'s scheme.');

  const main = targets[0].bundleId, wanted = process.env.ZELYQ_BUNDLE_ID || '';
  if (wanted && wanted !== main) {
    for (const t of targets)
      t.bundleId = t.bundleId === main ? wanted : t.bundleId.startsWith(main + '.') ? wanted + t.bundleId.slice(main.length) : t.bundleId;
    if (canEdit) for (const t of targets) setForTarget(t.name, { PRODUCT_BUNDLE_IDENTIFIER: quote(t.bundleId) });
    else if (targets.length > 1) fail('The step gives bundle-id, and this app has ' + targets.length + ' targets: their ids are set one by one with Expo\'s project tools (@expo/config-plugins, which comes with expo), and they could not be loaded. Install the app\'s dependencies, or leave bundle-id out.');
    else fs.writeFileSync(path.join(dir, 'bundle-id-everywhere'), wanted);
  }

  // The version and build number in every target, as Apple wants an extension's to be its app's.
  const version = process.env.ZELYQ_VERSION, build = process.env.ZELYQ_BUILD_NUMBER;
  if (version && build)
    for (const t of targets) {
      if (canEdit) setForTarget(t.name, { MARKETING_VERSION: quote(version), CURRENT_PROJECT_VERSION: quote(build) });
      const info = t.settings.INFOPLIST_FILE && path.resolve(t.settings.SRCROOT || path.join(root, 'ios'), t.settings.INFOPLIST_FILE);
      if (!info || !fs.existsSync(info)) continue;
      cp.execFileSync('plutil', ['-replace', 'CFBundleShortVersionString', '-string', version, info]);
      cp.execFileSync('plutil', ['-replace', 'CFBundleVersion', '-string', build, info]);
    }

  for (const t of targets) {
    const vars = Object.assign({}, t.settings,{ PRODUCT_BUNDLE_IDENTIFIER: t.bundleId, CFBundleIdentifier: t.bundleId });
    let entitlements = {};
    if (t.settings.CODE_SIGN_ENTITLEMENTS) {
      const file = path.resolve(t.settings.SRCROOT || path.join(root, 'ios'), t.settings.CODE_SIGN_ENTITLEMENTS);
      try { entitlements = parsePlist(cp.execFileSync('plutil', ['-convert', 'xml1', '-o', '-', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })); }
      catch (error) { fail('The entitlements of ' + label(t) + ' could not be read (' + file + '): ' + error.message); }
    }
    const fill = (v) => typeof v === 'string' ? v.replace(/\$\((\w+)\)|\$\{(\w+)\}/g, (m, a, b) => (vars[a || b] !== undefined ? String(vars[a || b]) : m)) : Array.isArray(v) ? v.map(fill) : v;
    t.entitlements = Object.fromEntries(Object.entries(entitlements || {}).map(([k, v]) => [k, fill(v)]));
    delete t.settings;
  }
  fs.writeFileSync(path.join(dir, 'targets.json'), JSON.stringify({ canEdit, targets }, null, 2));
  console.log(targets.length === 1 ? 'To sign: ' + label(targets[0]) + '.' : 'To sign, ' + targets.length + ' targets: ' + targets.map((t) => label(t) + (t.kind === 'appex' ? ', an extension' : '')).join('; ') + '.');
}

const ASSIGNED = ${JSON.stringify(IOS_ASSIGNED_IDS)};
const MUST_CARRY = ${JSON.stringify(IOS_PROFILE_MUST_CARRY)};
const CAPABILITIES = ${JSON.stringify(IOS_CAPABILITIES)};

function apply() {
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'targets.json'), 'utf8'));
  const given = JSON.parse(process.env.ZELYQ_GIVEN_PROFILES || '{}');
  let fromCredentials = null;
  try { fromCredentials = JSON.parse(fs.readFileSync(path.join(dir, 'credentials-profiles.json'), 'utf8')); } catch {}
  const identities = String(process.env.IDENTITIES || '').toUpperCase().split(/\s+/).filter(Boolean);
  const method = process.env.ZELYQ_METHOD;
  const installed = path.join(process.env.HOME || '', 'Library', 'MobileDevice', 'Provisioning Profiles');
  const problems = [], exported = [], signed = [];
  let team = null;
  const ids = data.targets.map((t) => t.bundleId);
  for (const id of Object.keys(given))
    if (!ids.includes(id)) problems.push('provisioning-profiles has one for ' + id + ', which this app does not build. Its targets are: ' + ids.join(', ') + '.');
  data.targets.forEach((t, n) => {
    let file = t.profile, source = 'made at Apple';
    if (!file && given[t.bundleId]) {
      file = path.join(dir, 'given-' + n + '.mobileprovision');
      fs.writeFileSync(file, Buffer.from(String(given[t.bundleId]).replace(/\s+/g, ''), 'base64'));
      source = 'from Vault';
    }
    if (!file && fromCredentials) {
      file = fromCredentials[t.name] || (n === 0 ? fromCredentials[''] : undefined);
      source = 'from credentials.json';
    }
    if (!file) {
      problems.push(fromCredentials
        ? 'credentials.json has no profile for ' + label(t) + ': add ios.' + t.name + ' with its provisioningProfilePath and distributionCertificate (one entry per target, as for eas build).'
        : 'provisioning-profiles has none for ' + label(t) + ': add ' + t.bundleId + ': vault://NAME, its .mobileprovision in base64.');
      return;
    }
    let text;
    try { text = fs.readFileSync(file, 'latin1'); } catch { problems.push('The profile for ' + label(t) + ' is not there: ' + file); return; }
    const start = text.indexOf('<?xml'), end = text.indexOf('</plist>');
    if (start < 0 || end < start) { problems.push('The profile for ' + label(t) + ' (' + source + ') is not a provisioning profile.'); return; }
    const p = parsePlist(text.slice(start, end + '</plist>'.length));
    const ents = p.Entitlements || {}, pteam = (p.TeamIdentifier || [])[0];
    const appId = String(ents['application-identifier'] || '');
    const forId = appId.slice(appId.indexOf('.') + 1);
    if (!(forId === t.bundleId || (forId.endsWith('*') && t.bundleId.startsWith(forId.slice(0, -1)))))
      problems.push('The profile for ' + label(t) + ' (' + source + ', "' + p.Name + '") is for ' + forId + '.');
    const all = p.ProvisionsAllDevices === true, devices = Array.isArray(p.ProvisionedDevices);
    if (method === 'enterprise' && !all)
      problems.push(label(t) + ': its profile ("' + p.Name + '") is not an in-house one, and this build is signed in-house (eas.json enterpriseProvisioning: universal).');
    if (method === 'app-store-connect' && (all || devices))
      problems.push(label(t) + ': its profile ("' + p.Name + '") is ' + (all ? 'an in-house' : 'an ad hoc or development') + ' one; a store build needs an App Store profile.');
    if (method === 'release-testing' && !devices)
      problems.push(label(t) + ': its profile ("' + p.Name + '") is not an ad hoc one, which an internal build needs (or, with an Apple Enterprise account, eas.json enterpriseProvisioning: universal).');
    const allowed = (p.DeveloperCertificates || []).map((c) => crypto.createHash('sha1').update(Buffer.from(String(c).replace(/\s+/g, ''), 'base64')).digest('hex').toUpperCase());
    const identity = allowed.find((h) => identities.includes(h));
    if (!identity)
      problems.push(label(t) + ': its profile ("' + p.Name + '") was made for another certificate than the one given. Make the profile again for this certificate' + (source === 'made at Apple' ? '' : ' and replace it') + '.');
    if (team && pteam !== team) problems.push('The profiles are of two teams, ' + team + ' and ' + pteam + ': every target is signed by one.');
    team = team || pteam;
    const again = source === 'made at Apple' ? 'then run the build again: Zelyq makes the profile anew.' : 'then download its profile again and replace it (' + source + ').';
    const prefix = pteam + '.';
    for (const [key, what] of Object.entries(ASSIGNED)) {
      if (!t.entitlements || !t.entitlements[key]) continue;
      const have = [].concat(ents[key] || []);
      const missing = [].concat(t.entitlements[key]).map((v) => String(v).replace(/\$\((TeamIdentifierPrefix|AppIdentifierPrefix)\)/g, prefix)).filter((v) => !have.includes(v) && !have.includes('*'));
      if (missing.length)
        problems.push(label(t) + ' uses ' + missing.join(', ') + ', which its profile does not allow. At developer.apple.com, under Identifiers, open ' + t.bundleId + ', and assign ' + missing.join(', ') + ' in ' + what + ' (Apple keeps that step out of its API); ' + again);
    }
    for (const [key, what] of Object.entries(MUST_CARRY))
      if (t.entitlements && t.entitlements[key] && ents[key] === undefined)
        problems.push(label(t) + ' uses ' + what + ', which its profile does not include. At developer.apple.com, under Identifiers, open ' + t.bundleId + ' and turn on ' + what + '; ' + again);
    for (const key of Object.keys(t.entitlements || {}))
      if (CAPABILITIES[key] && !MUST_CARRY[key] && !ASSIGNED[key] && t.entitlements[key] !== false && ents[key] === undefined)
        console.log('Note: ' + label(t) + ' uses ' + key + ', which its profile does not list. If the export stops on it, turn on ' + CAPABILITIES[key] + ' for ' + t.bundleId + ' at developer.apple.com.');
    if (!identity || !p.UUID) return;
    fs.mkdirSync(installed, { recursive: true });
    fs.copyFileSync(file, path.join(installed, p.UUID + '.mobileprovision'));
    exported.push('<key>' + t.bundleId + '</key><string>' + p.UUID + '</string>');
    signed.push({ t, uuid: p.UUID, name: p.Name, identity, team: pteam, source });
  });
  if (problems.length) fail('The build cannot be signed:\n' + problems.map((m) => '  - ' + m).join('\n'));
  if (data.canEdit) {
    for (const s of signed)
      IOSConfig.ProvisioningProfile.setProvisioningProfileForPbxproj(root, { targetName: s.t.name, profileName: s.uuid, appleTeamId: s.team, buildConfiguration: conf, codeSignIdentity: s.identity });
  } else if (signed.length > 1) {
    fail('This app has ' + signed.length + ' targets to sign, each with its own profile, and Expo\'s project tools (@expo/config-plugins, which comes with expo) could not be loaded to set them. Install the app\'s dependencies before this step.');
  } else {
    fs.writeFileSync(path.join(dir, 'global'), signed[0].uuid + ' ' + signed[0].identity + '\n');
  }
  fs.writeFileSync(path.join(dir, 'team'), String(team));
  fs.writeFileSync(path.join(dir, 'export-profiles.xml'), exported.join(''));
  for (const s of signed) console.log('Signing ' + label(s.t) + ' with "' + s.name + '" (' + s.source + ').');
}

(async () => {
  if (process.argv[1] === 'find') await find();
  else if (process.argv[1] === 'apply') apply();
  else fail('Use find or apply.');
})().catch((error) => {
  // Where Xcode signs, a project Expo's tools cannot read is built as before: the app's id for all.
  if (process.argv[1] === 'find' && process.env.ZELYQ_FIND_SOFT) {
    console.log('Note: the targets could not be read from the Xcode project (' + error.message + '); Xcode signs them as it finds them.');
    if (process.env.ZELYQ_BUNDLE_ID) fs.writeFileSync(path.join(dir, 'bundle-id-everywhere'), process.env.ZELYQ_BUNDLE_ID);
    process.exit(0);
  }
  console.error(error.message);
  process.exit(1);
});`;

/**
 * iOS, signed with the team's certificate: for every target in KEYDIR/targets.json (the app, its
 * extensions), its App ID at Apple (registered when missing), the capabilities its entitlements
 * use turned on, and its profile for that certificate, made fresh: App Store, ad hoc for the
 * iPhones registered, or in-house (Apple Enterprise). The certificate is the one the run's
 * keychain holds, in KEYDIR/certs.pem. As eas build does, but nothing is turned off.
 */
export const IOS_PROFILE_JS = String.raw`const crypto = require('crypto'), fs = require('fs'), path = require('path');
const dir = process.env.KEYDIR;
${ASC_PEM_JS}
const norm = (s) => String(s || '').toUpperCase().replace(/^0+/, '');
const held = (fs.readFileSync(path.join(dir, 'certs.pem'), 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [])
  .map((text) => new crypto.X509Certificate(text)).filter((cert) => /Distribution/.test(cert.subject));
if (held.length === 0) { console.error('The certificate in Vault is not an Apple Distribution certificate.'); process.exit(1); }
const b64u = (s) => Buffer.from(s).toString('base64url');
function token() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: process.env.ZELYQ_KEY_ID, typ: 'JWT' }));
  const body = b64u(JSON.stringify({ iss: process.env.ZELYQ_ISSUER_ID, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: pem, dsaEncoding: 'ieee-p1363' });
  return head + '.' + body + '.' + sig.toString('base64url');
}
async function api(method, p, body) {
  const res = await fetch('https://api.appstoreconnect.apple.com' + p, { method, headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (res.status === 401) throw new Error('Apple did not accept the App Store Connect key: check key-id, issuer-id and the key in Vault.');
  if (!res.ok) { let why = text; try { why = JSON.parse(text).errors.map((e) => e.detail || e.title).join(' '); } catch {} throw new Error('Apple answered ' + res.status + ': ' + why); }
  return text ? JSON.parse(text) : {};
}
const CAPABILITIES = ${JSON.stringify(IOS_CAPABILITIES)};
const PROTECTION = { NSFileProtectionComplete: 'COMPLETE_PROTECTION', NSFileProtectionCompleteUnlessOpen: 'PROTECTED_UNLESS_OPEN', NSFileProtectionCompleteUntilFirstUserAuthentication: 'PROTECTED_UNTIL_FIRST_USER_AUTH' };
function settingsFor(type, value) {
  if (type === 'ICLOUD') return [{ key: 'ICLOUD_VERSION', options: [{ key: 'XCODE_6' }] }];
  if (type === 'APPLE_ID_AUTH') return [{ key: 'APPLE_ID_AUTH_APP_CONSENT', options: [{ key: 'PRIMARY_APP_CONSENT' }] }];
  if (type === 'DATA_PROTECTION' && PROTECTION[value]) return [{ key: 'DATA_PROTECTION_PERMISSION_LEVEL', options: [{ key: PROTECTION[value] }] }];
  return undefined;
}
async function turnOn(bundle, id, entitlements) {
  const wanted = Object.entries(entitlements || {}).filter(([key, v]) => CAPABILITIES[key] && v !== false && v !== '' && !(Array.isArray(v) && v.length === 0));
  if (wanted.length === 0) return;
  const on = new Set(((await api('GET', '/v1/bundleIds/' + bundle.id + '/bundleIdCapabilities?limit=200')).data || []).map((c) => c.attributes && c.attributes.capabilityType));
  for (const [key, value] of wanted) {
    const type = CAPABILITIES[key];
    if (on.has(type)) continue;
    const settings = settingsFor(type, value);
    try {
      await api('POST', '/v1/bundleIdCapabilities', { data: { type: 'bundleIdCapabilities', attributes: Object.assign({ capabilityType: type }, settings ? { settings } : {}), relationships: { bundleId: { data: { type: 'bundleIds', id: bundle.id } } } } });
      on.add(type);
      console.log('Turned on ' + type + ' for ' + id + ' (its entitlements use ' + key + ').');
    } catch (error) {
      console.log('Could not turn on ' + type + ' for ' + id + ': ' + error.message);
    }
  }
}
const SUFFIX = { IOS_APP_STORE: ' App Store', IOS_APP_ADHOC: ' Ad Hoc', IOS_APP_INHOUSE: ' In House' };
(async () => {
  const listed = path.join(dir, 'targets.json');
  const data = fs.existsSync(listed) ? JSON.parse(fs.readFileSync(listed, 'utf8')) : { targets: [{ name: '', bundleId: process.env.ZELYQ_APP_ID, entitlements: {} }] };
  const type = process.env.ZELYQ_PROFILE_TYPE;
  const serials = held.map((cert) => norm(cert.serialNumber));
  const cert = (await api('GET', '/v1/certificates?limit=200')).data.find((c) => serials.includes(norm(c.attributes.serialNumber)));
  if (!cert) throw new Error('The certificate in Vault is not one of this team: it was revoked, or is another team. Export the current Apple Distribution certificate with its key as a .p12, and replace it in Vault.');
  let devices = null;
  if (type === 'IOS_APP_ADHOC') {
    devices = (await api('GET', '/v1/devices?limit=200&filter[platform]=IOS&filter[status]=ENABLED')).data;
    if (devices.length === 0) throw new Error('An internal build installs only on registered iPhones, and this team has none: add them under Devices in your Apple Developer account.');
    console.log('For the ' + devices.length + ' registered device' + (devices.length === 1 ? '' : 's') + '.');
  }
  for (const [n, t] of data.targets.entries()) {
    const id = t.bundleId;
    let bundle = (await api('GET', '/v1/bundleIds?limit=200&filter[identifier]=' + encodeURIComponent(id))).data.find((b) => b.attributes.identifier === id);
    if (!bundle) {
      try {
        bundle = (await api('POST', '/v1/bundleIds', { data: { type: 'bundleIds', attributes: { identifier: id, name: 'Zelyq ' + id.replace(/[^A-Za-z0-9]+/g, ' ').trim(), platform: 'IOS' } } })).data;
      } catch (error) {
        throw new Error('Apple would not register ' + id + ': ' + error.message + ' Register it under Identifiers in your Apple Developer account, or create the app in App Store Connect.');
      }
      console.log('Registered ' + id + ' at Apple.');
    }
    await turnOn(bundle, id, t.entitlements);
    const relationships = { bundleId: { data: { type: 'bundleIds', id: bundle.id } }, certificates: { data: [{ type: 'certificates', id: cert.id }] } };
    if (devices) relationships.devices = { data: devices.map((d) => ({ type: 'devices', id: d.id })) };
    const name = 'Zelyq ' + id + (SUFFIX[type] || ' App Store');
    for (const old of (await api('GET', '/v1/profiles?limit=200&filter[name]=' + encodeURIComponent(name))).data)
      if (old.attributes.name === name) await api('DELETE', '/v1/profiles/' + old.id);
    const profile = (await api('POST', '/v1/profiles', { data: { type: 'profiles', attributes: { name, profileType: type }, relationships } })).data;
    t.profile = path.join(dir, 'profile-' + n + '.mobileprovision');
    fs.writeFileSync(t.profile, Buffer.from(profile.attributes.profileContent, 'base64'));
    console.log('Profile ' + name + '.');
  }
  fs.writeFileSync(listed, JSON.stringify(data, null, 2));
  console.log('Signing with ' + cert.attributes.name + ' (valid until ' + String(cert.attributes.expirationDate).slice(0, 10) + ').');
})().catch((error) => { console.error(error.message); process.exit(1); });`;

/** Tools, dependencies, the app config and its fingerprint, into .zelyq-expo/. */
export function expoPrepareScript(): string {
  return [
    "set -e",
    'command -v node >/dev/null 2>&1 || { echo "Node is not installed: put setup: node@22 before this step." >&2; exit 1; }',
    '[ -f package.json ] || { echo "There is no package.json here: run expo-build in the app\'s folder (working-directory)." >&2; exit 1; }',
    "mkdir -p .zelyq-expo",
    INSTALL_DEPENDENCIES,
    'node -e "require.resolve(\'expo/package.json\', { paths: [process.cwd()] })" 2>/dev/null || { echo "expo is not among this app\'s dependencies: expo-build builds Expo apps." >&2; exit 1; }',
    'echo "Reading the app config (npx expo config)."',
    'if ! CI=1 EXPO_NO_TELEMETRY=1 npx expo config --json --type public > .zelyq-expo/config.json 2> .zelyq-expo/config.err; then cat .zelyq-expo/config.err >&2; echo "The app config could not be read." >&2; exit 1; fi',
    'node -e "$ZELYQ_FINGERPRINT_JS" > .zelyq-expo/fingerprint.txt 2>/dev/null || true',
  ].join("\n");
}

/** expo doctor's advice, in the log; the build goes on whatever it says. */
const EXPO_DOCTOR_LINES = [
  'echo "expo doctor (advice only: the build goes on whatever it says):"',
  "CI=1 EXPO_NO_TELEMETRY=1 npx --yes expo-doctor 2>&1 | tail -n 60 || true",
];

/** prebuild, as eas build does it: skipped when the native folder is in the repository. */
function expoPrebuildLines(platform: "android" | "ios"): string[] {
  return [
    `if [ -d ${platform} ]; then`,
    `  echo "${platform}/ is in the repository: prebuild is skipped, as eas build does."`,
    'elif [ -n "$ZELYQ_PREBUILD" ]; then',
    '  case "$ZELYQ_PREBUILD" in prebuild*) P="npx expo $ZELYQ_PREBUILD";; *) P="$ZELYQ_PREBUILD";; esac',
    '  echo "Prebuild (eas.json prebuildCommand): $P"',
    '  CI=1 EXPO_NO_TELEMETRY=1 sh -c "$P"',
    "else",
    `  CI=1 EXPO_NO_TELEMETRY=1 npx expo prebuild --platform ${platform} --no-install`,
    "fi",
  ];
}

/** The step's outputs, for later steps: steps.ID.outputs.artifact and the rest. */
const EXPO_OUTPUT_LINES = [
  'if [ -n "$ZELYQ_OUTPUT" ]; then',
  '  { echo "artifact=$ARTIFACT"; echo "version=$ZELYQ_VERSION"; echo "build_number=$ZELYQ_BUILD_NUMBER"; echo "fingerprint=$ZELYQ_FINGERPRINT"; echo "profile=$ZELYQ_PROFILE"; } >> "$ZELYQ_OUTPUT"',
  "fi",
];

/** The Android build: SDK, expo doctor, prebuild, versions, signing, Gradle, the built file. */
export function androidExpoScript(): string {
  return [
    "set -e",
    'command -v java >/dev/null 2>&1 || { echo "Java is not installed: put setup: java@17 before this step, or build on the local runner (its Android image has it)." >&2; exit 1; }',
    ...ANDROID_SDK_LINES,
    ...EXPO_DOCTOR_LINES,
    ...expoPrebuildLines("android"),
    'node -e "$ZELYQ_ANDROID_VERSION_JS"',
    '[ -z "$ZELYQ_CHANNEL" ] || node -e "$ZELYQ_ANDROID_CHANNEL_JS"',
    'KS="$(mktemp -d)"',
    'trap \'rm -rf "$KS"; [ -f android/gradle.properties ] && sed -i.zelyq "/^android\\.injected\\.signing/d" android/gradle.properties && rm -f android/gradle.properties.zelyq\' EXIT',
    'case "$ZELYQ_SIGNING" in',
    "  vault)",
    "    printf '%s' \"$ZELYQ_KEYSTORE_B64\" | tr -d '\\r\\n ' | base64 -d > \"$KS/upload.keystore\" 2>/dev/null || printf '%s' \"$ZELYQ_KEYSTORE_B64\" | tr -d '\\r\\n ' | base64 -D > \"$KS/upload.keystore\"",
    '    ZELYQ_KS_FILE="$KS/upload.keystore" node -e "$ZELYQ_ANDROID_SIGNING_JS"',
    "    ;;",
    '  local) node -e "$ZELYQ_ANDROID_SIGNING_JS" ;;',
    '  *) echo "Signed with the debug key: a test build (withoutCredentials or a development build)." ;;',
    "esac",
    'ARCH=""',
    '[ -z "$ZELYQ_ARCHITECTURES" ] || ARCH="-PreactNativeArchitectures=$ZELYQ_ARCHITECTURES"',
    'echo "Gradle: $ZELYQ_GRADLE_COMMAND $ARCH"',
    "(cd android && chmod +x gradlew && ./gradlew --no-daemon $ZELYQ_GRADLE_COMMAND $ARCH)",
    'if [ "$ZELYQ_BUILD_TYPE" = app-bundle ]; then EXT=aab; OUTS=android/app/build/outputs/bundle; else EXT=apk; OUTS=android/app/build/outputs/apk; fi',
    'OUT="$({ find "$OUTS" -type f -name "*.$EXT" ! -name "*unsigned*" -exec ls -t {} + 2>/dev/null || true; } | head -n 1)"',
    '[ -n "$OUT" ] || { echo "Gradle made no .$EXT under $OUTS: look at gradleCommand in eas.json." >&2; exit 1; }',
    "mkdir -p expo-build/android",
    'ARTIFACT="expo-build/android/$ZELYQ_FILE.$EXT"',
    'cp "$OUT" "$ARTIFACT"',
    'echo "Built: $ARTIFACT ($(du -h "$ARTIFACT" | cut -f1))"',
    ...EXPO_OUTPUT_LINES,
  ].join("\n");
}

/**
 * The iOS build, on the team's Mac: expo doctor, prebuild, pods, versions;
 * then a simulator .app, or an archive signed with the team's certificate (its profile made
 * with the App Store Connect key), with the key alone
 * (Xcode's automatic signing) or credentials.json, exported as an .ipa or
 * uploaded to App Store Connect.
 */
export function iosExpoScript(): string {
  return [
    "set -e",
    '[ "$(uname -s)" = Darwin ] || { echo "iOS builds need a Mac: run this stage on the team\'s Mac (runs-on: [macos])." >&2; exit 1; }',
    'command -v xcodebuild >/dev/null 2>&1 || { echo "Xcode is not installed on this Mac. Install it, open it once, then run: sudo xcodebuild -license accept" >&2; exit 1; }',
    // CocoaPods stops without a UTF-8 language, which an SSH session often lacks.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, run as written.
    'case "${LC_ALL:-${LANG:-}}" in *UTF-8* | *utf8* | *UTF8*) ;; *) export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 ;; esac',
    ...EXPO_DOCTOR_LINES,
    ...expoPrebuildLines("ios"),
    "if [ -f ios/Podfile ]; then",
    '  command -v pod >/dev/null 2>&1 || { echo "CocoaPods is not installed on this Mac: brew install cocoapods" >&2; exit 1; }',
    "  (cd ios && pod install)",
    "fi",
    'XPATH="$({ ls -d ios/*.xcworkspace 2>/dev/null || true; } | head -n 1)"',
    'if [ -n "$XPATH" ]; then FLAG=-workspace; NAME="$(basename "$XPATH" .xcworkspace)"; else',
    '  XPATH="$({ ls -d ios/*.xcodeproj 2>/dev/null || true; } | head -n 1)"',
    '  [ -n "$XPATH" ] || { echo "There is no Xcode project in ios/." >&2; exit 1; }',
    '  FLAG=-project; NAME="$(basename "$XPATH" .xcodeproj)"',
    "fi",
    'SCHEME="$ZELYQ_SCHEME"; [ -n "$SCHEME" ] || SCHEME="$NAME"',
    'CONF="$ZELYQ_CONFIGURATION"',
    'KEYDIR="$(mktemp -d)"',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax (stop, never remove "/", when unset).
    "trap 'rm -rf \"${KEYDIR:?}\"' EXIT",
    // Every target the build makes (the app, its extensions, widgets, App Clip), with its id and
    // entitlements, and each given the version and build number. Needed to sign with a certificate;
    // otherwise Xcode signs, and a project Expo's tools cannot read is built as before.
    'case "$ZELYQ_SIGNING" in local | certificate) FIND_SOFT="" ;; *) FIND_SOFT=1 ;; esac',
    'KEYDIR="$KEYDIR" SCHEME="$SCHEME" ZELYQ_XFLAG="$FLAG" ZELYQ_XPATH="$XPATH" ZELYQ_FIND_SOFT="$FIND_SOFT" node -e "$ZELYQ_IOS_TARGETS_JS" find',
    'INFO="$({ xcodebuild $FLAG "$XPATH" -scheme "$SCHEME" -configuration "$CONF" -showBuildSettings 2>/dev/null || true; } | awk -F\' = \' \'/^ *INFOPLIST_FILE = /{print $2; exit}\')"',
    '[ -n "$INFO" ] && [ -f "ios/$INFO" ] || { echo "Could not find the Info.plist of the scheme $SCHEME." >&2; exit 1; }',
    '/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $ZELYQ_VERSION" -c "Set :CFBundleVersion $ZELYQ_BUILD_NUMBER" "ios/$INFO"',
    'echo "Version $ZELYQ_VERSION ($ZELYQ_BUILD_NUMBER) in ios/$INFO."',
    'if [ -n "$ZELYQ_CHANNEL" ]; then',
    '  EXPO_PLIST="$({ find ios -name Expo.plist -not -path "*/Pods/*" 2>/dev/null || true; } | head -n 1)"',
    '  if [ -n "$EXPO_PLIST" ]; then',
    '    /usr/libexec/PlistBuddy -c "Delete :EXUpdatesRequestHeaders" "$EXPO_PLIST" 2>/dev/null || true',
    '    /usr/libexec/PlistBuddy -c "Add :EXUpdatesRequestHeaders dict" -c "Add :EXUpdatesRequestHeaders:expo-channel-name string $ZELYQ_CHANNEL" "$EXPO_PLIST"',
    '    echo "Update channel: $ZELYQ_CHANNEL."',
    '  else echo "There is no Expo.plist: the channel is not written (expo-updates is not set up)."; fi',
    "fi",
    'DD="$(mktemp -d)"',
    "mkdir -p expo-build/ios",
    'if [ "$ZELYQ_DISTRIBUTION" = simulator ]; then',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax (stop, never remove "/", when unset).
    '  trap \'rm -rf "${DD:?}" "${KEYDIR:?}"\' EXIT',
    "  set -- CODE_SIGNING_ALLOWED=NO",
    '  if [ -f "$KEYDIR/bundle-id-everywhere" ]; then set -- "$@" PRODUCT_BUNDLE_IDENTIFIER="$ZELYQ_BUNDLE_ID"; fi',
    '  xcodebuild -quiet $FLAG "$XPATH" -scheme "$SCHEME" -configuration "$CONF" -sdk iphonesimulator -destination "generic/platform=iOS Simulator" -derivedDataPath "$DD" "$@" build',
    '  APP="$({ find "$DD/Build/Products" -maxdepth 2 -type d -name "*.app" -path "*iphonesimulator*" 2>/dev/null || true; } | head -n 1)"',
    '  [ -n "$APP" ] || { echo "The build made no .app." >&2; exit 1; }',
    '  ARTIFACT="expo-build/ios/$ZELYQ_FILE.tar.gz"',
    '  tar -czf "$ARTIFACT" -C "$(dirname "$APP")" "$(basename "$APP")"',
    '  echo "Built: $ARTIFACT, for the simulator ($(du -h "$ARTIFACT" | cut -f1))"',
    "else",
    // Xcode's automatic signing keeps what it makes in Zelyq's lasting keychain; a certificate
    // from Vault or credentials.json goes into one of the run's own.
    '  if [ "$ZELYQ_SIGNING" = automatic ]; then',
    ...IOS_KEYCHAIN_LINES.map((line) => `    ${line}`),
    "  else",
    ...IOS_RUN_KEYCHAIN_LINES.map((line) => `    ${line}`),
    "  fi",
    // Best effort, every part: under set -e one failure (an old default keychain since deleted)
    // would skip the rest, leaving the certificate and key on the Mac, and fail a build that worked.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax (stop, never remove "/", when unset).
    '  trap \'security list-keychains -d user -s $OLD_LIST 2>/dev/null || true; [ -f "$OLD_DEFAULT" ] && security default-keychain -d user -s "$OLD_DEFAULT" 2>/dev/null || true; [ "$ZELYQ_SIGNING" = automatic ] || security delete-keychain "$KC" 2>/dev/null || true; rm -rf "${KEYDIR:?}" "${DD:?}"\' EXIT',
    '  if [ "$ZELYQ_SIGNING" = local ] || [ "$ZELYQ_SIGNING" = certificate ]; then',
    '    if [ "$ZELYQ_SIGNING" = certificate ]; then',
    "      printf '%s' \"$ZELYQ_P12\" | tr -d '\\r\\n ' | base64 -D > \"$KEYDIR/team.p12\" 2>/dev/null || printf '%s' \"$ZELYQ_P12\" | tr -d '\\r\\n ' | base64 -d > \"$KEYDIR/team.p12\"",
    '      printf \'%s\' "$KEYDIR/team.p12" > "$KEYDIR/p12-0.path"',
    '      (umask 077; printf \'%s\' "$ZELYQ_P12_PASSWORD" > "$KEYDIR/p12-0.password")',
    "    else",
    '      KEYDIR="$KEYDIR" node -e "$ZELYQ_IOS_CREDENTIALS_JS"',
    "    fi",
    ...IOS_TEAM_CERTIFICATE_LINES.map((line) => `    ${line}`),
    '    [ -z "$ZELYQ_ASC_KEY" ] || KEYDIR="$KEYDIR" node -e "$ZELYQ_IOS_ASC_KEY_JS"',
    // Each target found above signs with its own profile.
    '    if [ "$ZELYQ_MAKE_PROFILES" = 1 ]; then',
    '      security find-certificate -a -p "$KC" > "$KEYDIR/certs.pem"',
    '      KEYDIR="$KEYDIR" node -e "$ZELYQ_IOS_PROFILE_JS"',
    "    fi",
    // The identities in the run's keychain, by fingerprint: each target signs with the one its
    // profile names. Not "security cms -D" to read a profile: it also saves Apple's certificates
    // into the default keychain, and a Mac reached over SSH refuses that.
    '    IDENTITIES="$(security find-identity -v -p codesigning "$KC" | awk \'$2 ~ /^[0-9A-F]+$/ {print $2}\' | xargs)"',
    '    KEYDIR="$KEYDIR" IDENTITIES="$IDENTITIES" node -e "$ZELYQ_IOS_TARGETS_JS" apply',
    '    TEAM="$(cat "$KEYDIR/team")"',
    '    set -- DEVELOPMENT_TEAM="$TEAM"',
    '    if [ -f "$KEYDIR/global" ]; then',
    '      read -r UUID IDENTITY < "$KEYDIR/global"',
    '      set -- "$@" CODE_SIGN_STYLE=Manual PROVISIONING_PROFILE_SPECIFIER="$UUID" CODE_SIGN_IDENTITY="$IDENTITY"',
    "    fi",
    '    SIGNING="<key>signingStyle</key><string>manual</string><key>provisioningProfiles</key><dict>$(cat "$KEYDIR/export-profiles.xml")</dict>"',
    "  else",
    '    KEYDIR="$KEYDIR" node -e "$ZELYQ_IOS_ASC_KEY_JS"',
    '    TEAM="$ZELYQ_TEAM_ID"',
    '    set -- DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic -allowProvisioningUpdates -authenticationKeyPath "$KEYDIR/AuthKey_$ZELYQ_KEY_ID.p8" -authenticationKeyID "$ZELYQ_KEY_ID" -authenticationKeyIssuerID "$ZELYQ_ISSUER_ID"',
    '    SIGNING="<key>signingStyle</key><string>automatic</string>"',
    "  fi",
    '  if [ -f "$KEYDIR/bundle-id-everywhere" ]; then set -- "$@" PRODUCT_BUNDLE_IDENTIFIER="$ZELYQ_BUNDLE_ID"; fi',
    '  xcodebuild -quiet $FLAG "$XPATH" -scheme "$SCHEME" -configuration "$CONF" -destination generic/platform=iOS -archivePath "$DD/App.xcarchive" "$@" archive',
    '  STORE=""',
    '  [ "$ZELYQ_METHOD" = app-store-connect ] && STORE="<key>uploadSymbols</key><true/><key>manageAppVersionAndBuildNumber</key><false/>"',
    '  cat > "$KEYDIR/ExportOptions.plist" <<PLIST',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "<key>method</key><string>$ZELYQ_METHOD</string>",
    "<key>destination</key><string>$ZELYQ_DESTINATION</string>",
    "<key>teamID</key><string>$TEAM</string>",
    "$SIGNING",
    "$STORE",
    "</dict></plist>",
    "PLIST",
    '  if [ "$ZELYQ_SIGNING" = local ] || [ -z "$ZELYQ_KEY_ID" ]; then',
    '    xcodebuild -quiet -exportArchive -archivePath "$DD/App.xcarchive" -exportPath "$DD/export" -exportOptionsPlist "$KEYDIR/ExportOptions.plist"',
    "  else",
    '    xcodebuild -quiet -exportArchive -archivePath "$DD/App.xcarchive" -exportPath "$DD/export" -exportOptionsPlist "$KEYDIR/ExportOptions.plist" -allowProvisioningUpdates -authenticationKeyPath "$KEYDIR/AuthKey_$ZELYQ_KEY_ID.p8" -authenticationKeyID "$ZELYQ_KEY_ID" -authenticationKeyIssuerID "$ZELYQ_ISSUER_ID"',
    "  fi",
    '  if [ "$ZELYQ_DESTINATION" = upload ]; then',
    '    ARTIFACT=""',
    '    echo "Uploaded to App Store Connect. Apple now processes the build (usually 5 to 30 minutes)."',
    "  else",
    '    IPA="$({ find "$DD/export" -maxdepth 1 -name "*.ipa" 2>/dev/null || true; } | head -n 1)"',
    '    [ -n "$IPA" ] || { echo "The export made no .ipa." >&2; exit 1; }',
    '    ARTIFACT="expo-build/ios/$ZELYQ_FILE.ipa"',
    '    cp "$IPA" "$ARTIFACT"',
    '    echo "Built: $ARTIFACT ($(du -h "$ARTIFACT" | cut -f1))"',
    "  fi",
    "fi",
    ...EXPO_OUTPUT_LINES,
  ].join("\n");
}

/** Hashes of the files that are there, as "file hash" lines: a cache key. */
async function fileHashes(context: StepContext, files: string[]): Promise<string[]> {
  const hashed = await context.exec(
    shellCommand("sh"),
    [
      `cd ${sq(context.dir)} || exit 1`,
      ...files.map(
        (f) =>
          `[ -f ${sq(f)} ] && printf '%s %s\\n' ${sq(f)} "$( (sha256sum ${sq(f)} 2>/dev/null || shasum -a 256 ${sq(f)}) | cut -d' ' -f1)"`,
      ),
      "true",
      "",
    ].join("\n"),
    { quiet: true },
  );
  return hashed.stdout.split(/\r?\n/).filter((line) => line.trim());
}

/** An app id as the stores take it: com.acme.shop. */
const APP_ID = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_-]*)+$/;

/** The largest app bundle read from a machine to send to Google Play. */
const MAX_BUNDLE_BYTES = 1_500_000_000;

/** A file on the run's machine, read whole onto this server; null when missing or too large. */
async function readFromMachine(
  context: StepContext,
  file: string,
  maxBytes: number,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await context.machine
      .exec(`cat ${sq(file)}`, {
        signal: stop.signal,
        onStdout: (chunk) => {
          size += chunk.length;
          if (size > maxBytes) stop.abort();
          else chunks.push(chunk);
        },
      })
      .catch(() => ({ code: null }));
    return result.code === 0 && !stop.signal.aborted ? Buffer.concat(chunks) : null;
  } finally {
    context.signal.removeEventListener("abort", onAbort);
  }
}

/** Where a build goes with no submit profile: Internal testing, released. */
function androidDefaultSubmitPlan(): AndroidSubmitPlan {
  const read = androidSubmitPlan(null, "production");
  if (!read.ok) throw new Error(read.error);
  return read.plan;
}

/** How a Google Play release goes out, in words. */
export function describeRelease(plan: AndroidSubmitPlan): string {
  const how =
    plan.releaseStatus === "draft"
      ? "as a draft, for a person to release in Play Console"
      : plan.releaseStatus === "inProgress"
        ? `to ${Math.round((plan.rollout ?? 0) * 1000) / 10}% of people (a staged rollout)`
        : plan.releaseStatus === "halted"
          ? "halted"
          : "released";
  return `${how}${plan.changesNotSentForReview ? ", changes not sent for review" : ""}`;
}

/**
 * The built .aab, read from the machine onto this server and sent to Google
 * Play with the service account. The account's key never goes to the machine.
 */
async function sendToPlay(
  context: StepContext,
  input: {
    account: PlayServiceAccount;
    plan: AndroidSubmitPlan;
    file: string;
    packageName: string;
    version: string;
    /** The run's note of this build (storeBuild), marked sent once Google Play takes it. */
    noteId: string | null;
  },
): Promise<StepResult> {
  const bytes = await readFromMachine(context, `${context.dir}/${input.file}`, MAX_BUNDLE_BYTES);
  if (context.signal.aborted) return FAILED;
  if (!bytes || bytes.length === 0) {
    context.system(
      `${input.file} could not be read from the machine (or is over 1.5 GB): it was not sent to Google Play.`,
    );
    return FAILED;
  }
  const track = PLAY_TRACK_WORDS[input.plan.track] ?? input.plan.track;
  context.system(
    `Sending ${path.posix.basename(input.file)} (${formatBytes(bytes.length)}) to Google Play.`,
  );
  try {
    const sent = await sendBundle(new GooglePlay(input.account, input.packageName), bytes, {
      track: input.plan.track,
      status: input.plan.releaseStatus,
      userFraction: input.plan.rollout,
      name: (code) => `${input.version} (${code})`,
      changesNotSentForReview: input.plan.changesNotSentForReview,
    });
    context.system(
      sent.draft && input.plan.releaseStatus !== "draft"
        ? `Version code ${sent.versionCode} is in ${track} as a draft: the app was never published on Google Play, so a person releases this first one in Play Console.`
        : `Version code ${sent.versionCode} is on Google Play: ${track}, ${describeRelease(input.plan)}.`,
    );
    if (input.noteId)
      await context
        .storeBuildSent(input.noteId, {
          track: input.plan.track,
          versionCode: sent.versionCode,
          draft: sent.draft,
        })
        .catch(() => undefined);
    return OK;
  } catch (error) {
    context.system(
      bundleRefusal(error, input.packageName) ??
        `Google Play did not take the build: ${(error as Error).message}`,
    );
    return FAILED;
  }
}

async function expoBuild(context: StepContext): Promise<StepResult> {
  const spec = context.step["expo-build"];
  if (!spec) return FAILED;
  const { machine } = context;
  const fail = (text: string): StepResult => {
    context.system(text);
    return FAILED;
  };
  if (!isPosix(context.shell) || machine.os === "windows") {
    return fail(
      "expo-build runs on Linux or macOS machines (iOS only on a Mac). Run this stage on one of those.",
    );
  }
  if (spec.platform === "ios" && (machine.kind === "container" || machine.os !== "macos")) {
    return fail("iOS builds need the team's Mac: run this stage there (runs-on: [macos]).");
  }
  const read = async (name: string): Promise<string | null> => {
    const result = await context.exec(`cd ${sq(context.dir)} && cat ${sq(name)}`, undefined, {
      quiet: true,
    });
    return result.code === 0 ? result.stdout : null;
  };

  // eas.json, read as eas build reads it.
  const easText = await read("eas.json");
  let eas: unknown = null;
  if (easText !== null) {
    const parsed = parseEasJson(easText);
    if (!parsed.ok) return fail(parsed.error);
    eas = parsed.value;
  }
  const resolved = resolveEasProfile(eas, spec.profile);
  if (!resolved.ok) return fail(resolved.error);
  const planned = expoBuildPlan(resolved.profile, spec.platform, spec.profile, {
    ...(spec["build-type"] ? { buildType: spec["build-type"] } : {}),
    ...(spec.distribution ? { distribution: spec.distribution } : {}),
  });
  if (!planned.ok) return fail(planned.error);
  const plan = planned.plan;
  context.system(
    resolved.noFile
      ? `There is no eas.json: Expo's defaults, ${describeExpoPlan(plan)}.`
      : `eas.json, profile ${resolved.chain.join(" → ")}: ${describeExpoPlan(plan)}.`,
  );
  if (Object.keys(plan.env).length > 0) {
    context.system(`The profile's env: ${Object.keys(plan.env).sort().join(", ")}.`);
  }
  if (plan.notes.length > 0) context.system(`Done Zelyq's way: ${plan.notes.join("; ")}.`);
  // To Google Play after the build, as eas submit sends it. Checked first, before anything long.
  let submit: {
    account: PlayServiceAccount;
    plan: AndroidSubmitPlan;
  } | null = null;
  if (spec.platform === "android" && spec["service-account"] && spec.upload !== false) {
    if (plan.distribution !== "store" || plan.buildType !== "app-bundle") {
      return fail(
        `Google Play takes store builds as an app bundle (.aab); this profile makes ${describeExpoPlan(plan)}. Use a store profile, or give the step distribution: store and build-type: app-bundle.`,
      );
    }
    if (!spec.keystore && (plan.developmentClient || plan.withoutCredentials)) {
      return fail(
        "Google Play refuses a build signed with the debug key: give the step the upload key from Vault (keystore, keystore-password, key-alias, key-password).",
      );
    }
    let account: PlayServiceAccount;
    try {
      account = readServiceAccount(
        context.secrets.get(vaultReferenceName(spec["service-account"]) ?? "") ?? "",
      );
    } catch (error) {
      return fail(
        `${spec["service-account"]}: ${(error as Error).message.replace("GOOGLE_PLAY_SERVICE_ACCOUNT", "This")}`,
      );
    }
    const submitted = androidSubmitPlan(eas, spec.profile);
    if (!submitted.ok) return fail(submitted.error);
    const sendPlan = { ...submitted.plan, ...(spec.track ? { track: spec.track } : {}) };
    submit = { account, plan: sendPlan };
    context.system(
      `Once built, it goes to Google Play: ${PLAY_TRACK_WORDS[sendPlan.track] ?? sendPlan.track}, ${describeRelease(sendPlan)}${submitted.plan.chain.length ? ` (eas.json, submit profile ${submitted.plan.chain.join(" → ")})` : ""}.`,
    );
    if (sendPlan.keyFile) {
      context.system(
        `eas.json names a key file (${sendPlan.keyFile}): Zelyq never reads keys from the repository, and uses ${spec["service-account"]} instead.`,
      );
    }
  }

  if (plan.node) {
    const located = await context.tools.ensure(context, { tool: "node", version: plan.node });
    if ("error" in located) {
      context.system(
        `eas.json asks for Node ${plan.node}: ${located.error} The machine's own Node is used.`,
      );
    } else {
      applyTool(located, machine, context.state);
      context.system(`Node ${located.version}, as eas.json asks.`);
    }
  }

  // The profile's env, under the step's own (the pipeline file has the last word).
  const own = new Set(Object.keys(context.step.env ?? {}));
  const base: Record<string, string> = {
    ...Object.fromEntries(Object.entries(plan.env).filter(([key]) => !own.has(key))),
    EAS_BUILD_PROFILE: spec.profile,
    EAS_BUILD_PLATFORM: spec.platform,
    ZELYQ_PLATFORM: spec.platform,
    ZELYQ_FINGERPRINT_JS: EXPO_FINGERPRINT_JS,
  };
  const prepared = await context.script(expoPrepareScript(), base);
  if (prepared.code !== 0 || prepared.ended) return prepared;

  const facts = expoAppFacts((await read(".zelyq-expo/config.json")) ?? "");
  if (!facts) return fail("The app config (npx expo config) did not print JSON.");
  const fingerprint =
    ((await read(".zelyq-expo/fingerprint.txt")) ?? "").trim().split(/\s+/)[0] ?? "";
  const android = spec.platform === "android";
  const appId = android
    ? (spec.package ?? facts.androidPackage)
    : (spec["bundle-id"] ?? facts.iosBundleId);
  if (!appId || !APP_ID.test(appId)) {
    return fail(
      android
        ? "The app config has no android.package: add it to app.json (expo.android.package), or give the step package:."
        : "The app config has no ios.bundleIdentifier: add it to app.json (expo.ios.bundleIdentifier), or give the step bundle-id:.",
    );
  }
  const version = spec.version ?? facts.version ?? "1.0.0";
  if (!android && !/^\d+(\.\d+){0,2}$/.test(version)) {
    return fail(`iOS needs a version like 1.2.3; the app config says ${version}.`);
  }
  const written = spec["build-number"];
  const decided = await context.count(
    `expoBuild:${context.run.teamId}:${spec.platform}:${appId}`,
    (stored) => {
      const result = decideBuildNumber({
        source: resolved.appVersionSource,
        autoIncrement: plan.autoIncrement,
        configured: android ? facts.androidVersionCode : facts.iosBuildNumber,
        stored,
        override: written === undefined ? null : written === "auto" ? "auto" : Number(written),
      });
      return { keep: result.keep, result };
    },
  );
  context.system(
    `${facts.name ?? appId} ${version} (${decided.build}): the build number ${decided.how}.${facts.sdkVersion ? ` Expo SDK ${facts.sdkVersion}.` : ""}${fingerprint ? ` Fingerprint ${fingerprint.slice(0, 7)}.` : ""}`,
  );

  const secret = (value: string | undefined) =>
    value ? (context.secrets.get(vaultReferenceName(value) ?? "") ?? "") : "";
  const env: Record<string, string> = {
    ...base,
    ZELYQ_VERSION: version,
    ZELYQ_BUILD_NUMBER: String(decided.build),
    ZELYQ_APP_ID: appId,
    ZELYQ_FILE: `${(facts.slug ?? appId).replace(/[^A-Za-z0-9._-]+/g, "-")}-${version}-${decided.build}`,
    ZELYQ_FINGERPRINT: fingerprint,
    ZELYQ_PROFILE: spec.profile,
    ZELYQ_PREBUILD: plan.prebuildCommand ?? "",
    ZELYQ_CHANNEL: plan.channel ?? "",
  };

  if (android) {
    // The key the step names wins; then the profile's say.
    let signing: "debug" | "vault" | "local";
    if (spec.keystore) signing = "vault";
    else if (plan.developmentClient || plan.withoutCredentials) signing = "debug";
    else if (plan.credentialsSource === "local") signing = "local";
    else {
      return fail(
        "This profile builds a signed release. Give the step the upload key from Vault (keystore, keystore-password, key-alias, key-password; the Store page makes them), or set credentialsSource: local in eas.json with a credentials.json, or withoutCredentials: true for a test build signed with the debug key.",
      );
    }
    if (signing === "vault") {
      const keystore = secret(spec.keystore);
      if (!keystore) {
        return fail(
          `${spec.keystore} is empty or missing in Vault: add the upload keystore (base64) there.`,
        );
      }
      Object.assign(env, {
        ZELYQ_KEYSTORE_B64: keystore,
        ZELYQ_KEYSTORE_PASSWORD: secret(spec["keystore-password"]),
        ZELYQ_KEY_ALIAS: spec["key-alias"] ?? "upload",
        ZELYQ_KEY_PASSWORD: secret(spec["key-password"]),
      });
    }
    Object.assign(env, {
      ZELYQ_SIGNING: signing,
      ZELYQ_GRADLE_COMMAND: plan.gradleCommand,
      ZELYQ_BUILD_TYPE: plan.buildType,
      ZELYQ_ARCHITECTURES: (spec.architectures ?? []).join(","),
      ZELYQ_SET_APP_ID: spec.package ?? "",
      ZELYQ_ANDROID_VERSION_JS: EXPO_ANDROID_VERSION_JS,
      ZELYQ_ANDROID_CHANNEL_JS: EXPO_ANDROID_CHANNEL_JS,
      ZELYQ_ANDROID_SIGNING_JS: EXPO_ANDROID_SIGNING_JS,
    });
    // A fresh container keeps nothing: Gradle's downloads are kept for the next run.
    if (machine.kind === "container") {
      const lines = await fileHashes(context, [
        "package-lock.json",
        "yarn.lock",
        "pnpm-lock.yaml",
        "bun.lockb",
      ]);
      for (const folder of ["~/.gradle/caches/modules-2", "~/.gradle/wrapper"]) {
        const kept = await keepFolder(context, folder, ["expo-build gradle 1", ...lines]);
        if (kept.ended) return kept;
      }
    }
    const built = await context.script(androidExpoScript(), env);
    if (built.code !== 0 || built.ended) return built;
    const file = `expo-build/android/${env.ZELYQ_FILE}.aab`;
    // A signed store bundle is noted with the run, so its page can offer Submit until it is sent.
    let noteId: string | null = null;
    if (plan.distribution === "store" && plan.buildType === "app-bundle" && signing !== "debug") {
      const fromFile = androidSubmitPlan(eas, spec.profile);
      const notePlan = submit?.plan ?? {
        ...(fromFile.ok ? fromFile.plan : androidDefaultSubmitPlan()),
        ...(spec.track ? { track: spec.track } : {}),
      };
      noteId = await context
        .storeBuild({
          store: "googleplay",
          file: path.posix.basename(file),
          appId,
          version,
          buildNumber: String(decided.build),
          plan: notePlan,
          keyName: spec["service-account"] ? vaultReferenceName(spec["service-account"]) : null,
        })
        .catch(() => null);
      if (!submit && noteId)
        context.system(
          "To send it to Google Play later, keep expo-build/android with artifacts: and press Submit beside it on the run's page once the run has passed.",
        );
    }
    if (!submit) return built;
    return sendToPlay(context, { ...submit, file, packageName: appId, version, noteId });
  }

  // eas.json's enterpriseProvisioning: universal signs an internal build in-house (Apple Enterprise).
  const method = plan.developmentClient
    ? "debugging"
    : plan.distribution === "store"
      ? "app-store-connect"
      : plan.enterpriseProvisioning === "universal"
        ? "enterprise"
        : "release-testing";
  let signing: "none" | "automatic" | "local" | "certificate" = "none";
  if (plan.distribution !== "simulator") {
    if (spec.certificate) signing = "certificate";
    else if (spec["api-key"]) signing = "automatic";
    else if (plan.credentialsSource === "local") signing = "local";
    else {
      return fail(
        "A build for a device is signed. Give the step the team's certificate with the App Store Connect key (certificate, certificate-password, api-key, key-id, issuer-id, from Vault) or with the team's profiles (provisioning-profiles), or the key alone for Xcode's automatic signing (with team-id), or set credentialsSource: local in eas.json with a credentials.json.",
      );
    }
  }
  const givenProfiles = spec["provisioning-profiles"];
  if (signing === "certificate") {
    if (method === "debugging")
      return fail(
        "A development build is signed with a development certificate, not the team's distribution certificate: build it with the App Store Connect key alone (team-id, key-id, issuer-id, api-key), or a credentials.json.",
      );
    const p12 = secret(spec.certificate);
    if (!p12)
      return fail(
        `${spec.certificate} is empty or missing in Vault: add the Apple Distribution certificate there (the .p12 file, as base64).`,
      );
    Object.assign(env, {
      ZELYQ_P12: p12,
      ZELYQ_P12_PASSWORD: secret(spec["certificate-password"]),
      ZELYQ_MAKE_PROFILES: givenProfiles ? "0" : "1",
      ZELYQ_PROFILE_TYPE:
        method === "app-store-connect"
          ? "IOS_APP_STORE"
          : method === "enterprise"
            ? "IOS_APP_INHOUSE"
            : "IOS_APP_ADHOC",
      ZELYQ_IOS_PROFILE_JS: IOS_PROFILE_JS,
    });
    if (givenProfiles) {
      const profiles: Record<string, string> = {};
      for (const [bundleId, reference] of Object.entries(givenProfiles)) {
        const profile = secret(reference);
        if (!profile)
          return fail(
            `${reference} is empty or missing in Vault: add the provisioning profile for ${bundleId} there (the .mobileprovision file, as base64).`,
          );
        profiles[bundleId] = profile;
      }
      env.ZELYQ_GIVEN_PROFILES = JSON.stringify(profiles);
    }
    // The key makes the profiles at Apple; with the team's own profiles, it only uploads.
    if (spec["api-key"]) {
      const key = secret(spec["api-key"]);
      if (!key)
        return fail(
          `${spec["api-key"]} is empty or missing in Vault: add the App Store Connect key (.p8) there.`,
        );
      Object.assign(env, {
        ZELYQ_ASC_KEY: key,
        ZELYQ_KEY_ID: spec["key-id"] ?? "",
        ZELYQ_ISSUER_ID: spec["issuer-id"] ?? "",
      });
    }
  }
  if (signing === "automatic") {
    const key = secret(spec["api-key"]);
    if (!key) {
      return fail(
        `${spec["api-key"]} is empty or missing in Vault: add the App Store Connect key (.p8) there.`,
      );
    }
    Object.assign(env, {
      ZELYQ_ASC_KEY: key,
      ZELYQ_KEY_ID: spec["key-id"] ?? "",
      ZELYQ_ISSUER_ID: spec["issuer-id"] ?? "",
      ZELYQ_TEAM_ID: spec["team-id"] ?? "",
    });
  }
  const withKey =
    signing === "automatic" || (signing === "certificate" && Boolean(spec["api-key"]));
  const upload = method === "app-store-connect" && withKey && spec.upload !== false;
  if (method === "app-store-connect" && !withKey && signing !== "none" && spec.upload !== false) {
    context.system(
      `Signed with ${signing === "local" ? "credentials.json" : "the team's profiles"}: the .ipa is kept. To upload it to App Store Connect too, give the step the App Store Connect key (api-key, key-id, issuer-id).`,
    );
  }
  Object.assign(env, {
    ZELYQ_SIGNING: signing,
    ZELYQ_DISTRIBUTION: plan.distribution,
    ZELYQ_CONFIGURATION: plan.buildConfiguration,
    ZELYQ_SCHEME: plan.scheme ?? "",
    ZELYQ_BUNDLE_ID: spec["bundle-id"] ?? "",
    ZELYQ_METHOD: method,
    ZELYQ_DESTINATION: upload ? "upload" : "export",
    ZELYQ_IOS_CREDENTIALS_JS: EXPO_IOS_CREDENTIALS_JS,
    ZELYQ_IOS_TARGETS_JS: IOS_TARGETS_JS,
    ZELYQ_IOS_ASC_KEY_JS: IOS_ASC_KEY_JS,
  });
  return context.script(iosExpoScript(), env);
}

/** A cache folder as the shell writes it: `$HOME/…`/`$env:USERPROFILE\…` stay unquoted for the shell to fill in. */
function targetIn(os: string, target: string): string {
  if (os === "windows") return target.startsWith("$env:") ? `"${target}"` : psq(target);
  return target.startsWith("$HOME") ? `"${target}"` : sq(target);
}

/**
 * Unpacks the first saved copy that exists into the folder's parent, and
 * prints which one it was (nothing on a miss). Exported for the machine tests.
 */
export function cacheRestoreScript(os: string, target: string, candidates: string[]): string {
  if (os === "windows") {
    return [
      "$ErrorActionPreference = 'Stop'",
      `$p = Split-Path -Parent ${targetIn(os, target)}`,
      ...candidates.map(
        (c) =>
          `if (Test-Path -LiteralPath ${psq(c)}) { New-Item -ItemType Directory -Force -Path $p | Out-Null; tar -xzf ${psq(c)} -C $p; if ($LASTEXITCODE -ne 0) { exit 1 }; (Get-Item -LiteralPath ${psq(c)}).LastWriteTime = Get-Date; Write-Output ${psq(c)}; exit 0 }`,
      ),
      "exit 0",
      "",
    ].join("\r\n");
  }
  return [
    "set -e",
    `p="$(dirname ${targetIn(os, target)})"`,
    ...candidates.map(
      (c) =>
        `if [ -f ${sq(c)} ]; then mkdir -p "$p"; tar -xzf ${sq(c)} -C "$p"; touch ${sq(c)}; echo ${sq(c)}; exit 0; fi`,
    ),
    "exit 0",
    "",
  ].join("\n");
}

/**
 * Packs the folder into `destination` (via a .part file, so a half-written
 * cache is never used) and keeps only the newest few. Exit 3: no such folder;
 * 4: larger than the limit. Exported for the machine tests.
 */
export function cacheSaveScript(
  os: string,
  target: string,
  base: string,
  folder: string,
  destination: string,
): string {
  if (os === "windows") {
    return [
      `$t = ${targetIn(os, target)}`,
      "if (-not (Test-Path -LiteralPath $t)) { exit 3 }",
      "$size = (Get-ChildItem -LiteralPath $t -Recurse -File -Force | Measure-Object -Sum Length).Sum",
      `if ($size -gt ${MAX_CACHE_BYTES}) { exit 4 }`,
      `New-Item -ItemType Directory -Force -Path ${psq(folder)} | Out-Null`,
      `tar -czf ${psq(`${destination}.part`)} -C (Split-Path -Parent $t) ${psq(base)}`,
      "if ($LASTEXITCODE -ne 0) { exit 1 }",
      `Move-Item -Force -LiteralPath ${psq(`${destination}.part`)} -Destination ${psq(destination)}`,
      `Get-ChildItem -LiteralPath ${psq(folder)} -Filter *.tar.gz | Sort-Object LastWriteTime -Descending | Select-Object -Skip ${KEEP_CACHES} | Remove-Item -Force`,
      "exit 0",
      "",
    ].join("\r\n");
  }
  return [
    "set -e",
    `t=${targetIn(os, target)}`,
    '[ -d "$t" ] || exit 3',
    `[ "$(du -sk "$t" | cut -f1)" -le ${MAX_CACHE_BYTES / 1024} ] || exit 4`,
    `mkdir -p ${sq(folder)}`,
    `tar -czf ${sq(`${destination}.part`)} -C "$(dirname "$t")" ${sq(base)}`,
    `mv ${sq(`${destination}.part`)} ${sq(destination)}`,
    `ls -t ${sq(folder)}/*.tar.gz 2>/dev/null | tail -n +${KEEP_CACHES + 1} | while read -r old; do rm -f "$old"; done`,
    "exit 0",
    "",
  ].join("\n");
}

// -------------------------------------------------------------------- deploy

/** An app's name on a machine: lower-case letters, digits and '-'. */
export function appSlug(value: string): string {
  return (
    value
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 40) || "app"
  );
}

async function deploy(context: StepContext): Promise<StepResult> {
  const spec = context.step.deploy;
  if (!spec) return FAILED;
  const { machine, run, file } = context;
  const environment = await context.deploys.environmentFor(run.teamId, spec.to);
  if ("error" in environment) {
    context.system(environment.error);
    return FAILED;
  }
  const app = spec.app ?? appSlug(file.source?.app ?? file.name);

  // The step's folder, packed where the run is and streamed to the environment's machine.
  const source = new PassThrough();
  const windows = machine.os === "windows";
  const packing = machine
    .exec(
      windows
        ? `cd /d "${context.dir}" && tar -czf - --exclude=node_modules --exclude=.git .`
        : `cd ${sq(context.dir)} && tar -czf - --exclude=./node_modules --exclude=./.git .`,
      {
        onStdout: (chunk) => {
          source.write(chunk);
        },
        signal: context.signal,
      },
    )
    .catch(() => ({ code: null }))
    .finally(() => source.end());

  const result = await context.deploys.deploy({
    teamId: run.teamId,
    environment,
    app,
    port: spec.port,
    hostPort: spec["host-port"] ?? spec.port,
    healthPath: spec.health,
    healthTimeoutS: spec["health-timeout"] ?? 60,
    url: spec.url ?? null,
    domain: spec.domain ?? null,
    start: spec.start ?? null,
    runId: run.id,
    triggeredBy: run.triggeredBy,
    source,
    reuse: null,
    options: deployOptionsFrom(spec),
    onLine: (stream, text) => context.line(stream, text),
    signal: context.signal,
  });
  source.resume();
  await packing;
  if (context.signal.aborted) return { code: null, ended: "cancelled" };
  return result.ok ? OK : FAILED;
}

// ------------------------------------------------------------------ download

/** Unpacks an artifact another run kept into the step's folder (or `path:`). */
async function download(context: StepContext): Promise<StepResult> {
  const spec = context.step.download;
  if (!spec) return FAILED;
  const found = await context.findArtifact(spec.from, spec.artifact);
  if ("error" in found) {
    context.system(found.error);
    return FAILED;
  }
  const { machine } = context;
  const target = spec.path ? join(machine, context.dir, spec.path) : context.dir;
  await machine.exec(prepareCommand(machine.os, target));
  context.system(`Unpacking ${found.label}.`);
  return context.exec(unpackCommand(machine.os, target), createReadStream(found.path));
}

/**
 * A `plugin:` step: the team's installed copy is unpacked into the run's
 * folder (`.zelyq/plugins/<publisher>/<name>`), and its steps run one after
 * another as part of this step. Inputs reach them only as variables,
 * `ZELYQ_INPUT_<NAME>`, never pasted into a script; a vault:// input is the
 * secret's value, masked like every secret.
 */
async function plugin(context: StepContext): Promise<StepResult> {
  const ref = parsePluginRef(context.step.plugin ?? "");
  if (!ref) return FAILED;
  const found = await context.findPlugin(ref.pluginId, ref.version);
  if (!found) {
    context.system(
      `${ref.pluginId}@${ref.version} is not installed for this team. An admin installs it in Pipelines → Plugins.`,
    );
    return FAILED;
  }
  const { manifest } = found;
  const { machine } = context;
  const systems = manifest["runs-on"]?.os;
  if (systems && !systems.includes(machine.os)) {
    context.system(
      `${manifest.name} runs on ${systems.join(", ")}; this machine is ${machine.os}.`,
    );
    return FAILED;
  }
  const given = context.step.with ?? {};
  const problems = pluginInputProblems(manifest, given);
  if (problems.length > 0) {
    for (const problem of problems) context.system(problem);
    return FAILED;
  }

  const folder = join(machine, machine.workspace, ".zelyq", "plugins", ...ref.pluginId.split("/"));
  await machine.exec(prepareCommand(machine.os, folder));
  const unpacked = await context.exec(
    unpackCommand(machine.os, folder),
    createReadStream(found.path),
    {
      quiet: true,
    },
  );
  if (unpacked.ended) return unpacked;
  if (unpacked.code !== 0) {
    context.system(`Could not unpack ${manifest.id} on this machine (it needs tar).`);
    return FAILED;
  }

  const env: Record<string, string> = { ZELYQ_PLUGIN_DIR: folder };
  // A plugin may always write outputs; they are kept only when the step has an id.
  if (!context.env.ZELYQ_OUTPUT) env.ZELYQ_OUTPUT = join(machine, folder, ".zelyq-output");
  for (const [name, input] of Object.entries(manifest.inputs)) {
    const value = given[name] ?? input.default;
    if (value === undefined) continue;
    const secret = vaultReferenceName(value);
    env[`ZELYQ_INPUT_${name.toUpperCase()}`] = secret ? (context.secrets.get(secret) ?? "") : value;
  }
  context.system(`${manifest.name} ${manifest.version} (${manifest.id})`);
  for (const [index, inner] of manifest.steps.entries()) {
    const label =
      inner.name ?? (inner.run ? (inner.run.trim().split("\n")[0] ?? "") : `Step ${index + 1}`);
    context.system(`› ${label}`);
    const innerEnv = { ...env, ...(inner.env ?? {}) };
    let result: StepResult;
    if (inner.run !== undefined) {
      if (inner.shell && machine.shells && !machine.shells.includes(inner.shell)) {
        context.system(`${inner.shell} is not installed on this machine.`);
        return FAILED;
      }
      result = await context.script(inner.run, innerEnv, inner.shell);
    } else {
      result = await runStepKind({
        ...context,
        step: { ...context.step, plugin: undefined, with: undefined, ...inner } as PipelineStep,
        env: { ...context.env, ...innerEnv },
      });
    }
    if (result.ended || result.code !== 0) return result;
  }
  return OK;
}
