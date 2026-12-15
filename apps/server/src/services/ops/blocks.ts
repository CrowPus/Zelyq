import { parsePipelineFile } from "@zelyq/core";

/**
 * Pipelines Ops writes (072 §2.7). A pipeline step can run any command on a
 * machine, so a pipeline is the one place Ops could do anything at all. A
 * pipeline made only of Zelyq's own steps (checkout, setup, cache, docker,
 * deploy, …) and of the well-known commands below is "building blocks only"
 * and is an ordinary change. Anything else is a command Ops wrote itself: it
 * is shown to a person, word for word, and confirmed on its own.
 */

const EXACT = new Set([
  "npm ci",
  "npm install",
  "npm test",
  "npm run build",
  "pnpm install",
  "pnpm install --frozen-lockfile",
  "pnpm test",
  "yarn install",
  "yarn install --frozen-lockfile",
  "yarn test",
  "bun install",
  "bun test",
  "pip install -r requirements.txt",
  "python -m pip install -r requirements.txt",
  "pytest",
  "python -m pytest",
  "go test ./...",
  "go build ./...",
  "npx prisma migrate deploy",
  "npx prisma generate",
  "npx drizzle-kit migrate",
  "alembic upgrade head",
  "python manage.py migrate",
  "python manage.py migrate --noinput",
  "python manage.py collectstatic --noinput",
  "rails db:migrate",
  "bundle exec rails db:migrate",
  "bundle install",
]);

const PATTERNS: RegExp[] = [
  // A script the app itself defines.
  /^(npm|pnpm|bun) run [A-Za-z0-9:_.-]+$/,
  /^yarn [A-Za-z0-9:_.-]+$/,
  // A file of the app itself.
  /^node [A-Za-z0-9_./-]+\.(js|mjs|cjs)$/,
  /^python3? [A-Za-z0-9_./-]+\.py$/,
  /^python3? -m [A-Za-z0-9_.]+$/,
  /^(gunicorn|uvicorn) [A-Za-z0-9_.:]+( --[a-z-]+(=| )[A-Za-z0-9_.:/-]+)*$/,
];

/** Whether one command is a well-known one (several joined by && each count). */
export function isKnownCommand(command: string): boolean {
  const parts = command
    .trim()
    .split(/\s*&&\s*/)
    .map((part) => part.trim().replace(/\s+/g, " "));
  return (
    parts.length > 0 &&
    parts.every((part) => EXACT.has(part) || PATTERNS.some((pattern) => pattern.test(part)))
  );
}

export interface BlockCheck {
  ok: boolean;
  /** The file's own problem, when it is not a valid pipeline. */
  error: string | null;
  /** Commands Ops wrote itself: each is shown to a person before the pipeline is saved. */
  free: string[];
  /** The environments its deploy steps go to. */
  deploysTo: string[];
  /** Environments a deploy step puts on a website address (its own domain or url): live sites. */
  liveTo: string[];
  /** Machines named in runs-on (file or stage); "local" is the Zelyq server's own runner, not one. */
  machines: string[];
  /** Label lists in runs-on: any team machine with all of them may run it. */
  machineLabels: string[][];
  /** Apps whose code it checks out (source: {app: …}). */
  apps: string[];
  /** Other pipelines its steps start (pipeline: {run: …}). */
  pipelines: string[];
}

/** Reads a pipeline Ops wants to save: what it deploys to, and every command not from a block. */
export function checkBlocks(source: string): BlockCheck {
  const parsed = parsePipelineFile(source);
  if (!parsed.ok) {
    return {
      ok: false,
      error: parsed.issues
        .map((issue) => `${issue.line ? `line ${issue.line}: ` : ""}${issue.message}`)
        .join("; "),
      free: [],
      deploysTo: [],
      liveTo: [],
      machines: [],
      machineLabels: [],
      apps: [],
      pipelines: [],
    };
  }
  const free: string[] = [];
  const deploysTo = new Set<string>();
  const liveTo = new Set<string>();
  const note = (command: string | undefined) => {
    if (command && !isKnownCommand(command)) free.push(command);
  };
  const machines = new Set<string>();
  const machineLabels: string[][] = [];
  const pipelines = new Set<string>();
  const where = (target: string | string[] | undefined) => {
    if (target === undefined) return;
    if (Array.isArray(target)) machineLabels.push(target.map((label) => label.toLowerCase()));
    else if (target !== "local") machines.add(target);
  };
  where(parsed.file["runs-on"]);
  for (const stage of parsed.file.stages) {
    where(stage["runs-on"]);
    for (const step of stage.steps) {
      if (step.pipeline) pipelines.add(step.pipeline.run);
      if (step.run !== undefined) note(step.run);
      if (step.deploy) {
        deploysTo.add(step.deploy.to);
        if (step.deploy.domain || step.deploy.url) liveTo.add(step.deploy.to);
        note(step.deploy.start);
        note(step.deploy.migrate);
        for (const command of Object.values(step.deploy.processes ?? {})) note(command);
      }
    }
  }
  return {
    ok: true,
    error: null,
    free: [...new Set(free)],
    deploysTo: [...deploysTo],
    liveTo: [...liveTo],
    machines: [...machines],
    machineLabels,
    apps: parsed.file.source?.app ? [parsed.file.source.app] : [],
    pipelines: [...pipelines],
  };
}

/** What Ops reads before writing a pipeline: the blocks it may use freely. */
export const BLOCKS_GUIDE = `Pipelines you write are built from blocks. Use only these and the pipeline is an ordinary change:
- Zelyq's own steps: checkout, setup (node@22, python@3.12, go@1.23, …), cache, docker, deploy (with database, migrate, volumes, processes, memory), approval, download.
- Well-known commands: ${[...EXACT].join("; ")}.
- A script the app defines: npm run <name>, pnpm run <name>, yarn <name>, bun run <name>.
- A file of the app: node <file>.js, python <file>.py, python -m <module>, gunicorn/uvicorn <module:app>.
Anything else is a command you wrote yourself: a person reads it word for word and confirms it on its own. Prefer a script in the app over a command of your own.

The deploy step, every field (exact names; nothing else is accepted):
  to: <environment>            (required)
  port: <the port the app listens on inside>   (required, a number)
  host-port: <the machine's port>   (only without a domain; a free one from machine_ports; differs per environment on one machine)
  health: /                    (a path the app answers on)
  database: postgres           (a database beside the app; DATABASE_URL given to it; data kept)
  migrate: npm run <script>    (runs in the new version before it takes traffic)
  volumes: [{name: uploads, path: /app/uploads}]   (folders kept across versions; uploads:/app/uploads also works)
  processes: {worker: node worker.js}   (other processes from the same image)
  memory: 512m
  start: <command>             (only when the app has no Dockerfile)

A launch pipeline, as a starting point (use npm install when the app has no package-lock.json; npm ci needs one):
name: <App> deploy
runs-on: <machine>
source: {app: <App>}
stages:
  - name: Test
    steps: [{checkout: true}, {setup: node@22}, {run: npm install}, {run: npm test}]
  - name: Staging
    needs: Test
    steps:
      - checkout: true
      - deploy: {to: staging, port: 3000, host-port: 3000, health: /, database: postgres, migrate: npm run migrate, volumes: [{name: uploads, path: /app/uploads}]}
  - name: Production
    needs: Staging
    steps:
      - checkout: true
      - deploy: {to: production, port: 3000, host-port: 3001, health: /, database: postgres, migrate: npm run migrate, volumes: [{name: uploads, path: /app/uploads}]}

Mobile apps (Expo) build with the expo-build block, in Zelyq, never with eas-cli or on Expo's servers. It reads the app's own eas.json and app config, as eas build does, so the profile decides APK or bundle, debug or release, its env and the build number:
  - expo-build: {platform: android, profile: preview}   (runs-on: local uses Zelyq's Android image; a Linux machine needs setup: java@17 before it)
  - expo-build: {platform: ios, profile: production, team-id: <id>, key-id: <id>, issuer-id: <id>, api-key: vault://APPSTORE_CONNECT_API_KEY}   (iOS: runs-on: [macos])
Fields: platform, profile (eas.json; default production), build-number (a number, or auto), version, package / bundle-id, build-type (apk or app-bundle), distribution (store, internal or simulator), architectures (Android CPU types, fewer is faster), keystore, keystore-password, key-alias, key-password (Vault), team-id, key-id, issuer-id, api-key (Vault), upload.
The built file lands in expo-build/<platform>/; keep it with artifacts: [{name: android-build, path: expo-build/android}]. For the stores, use store_pipeline: it writes this for you.
When a build fails, read its log and fix the cause (a key missing in Vault, the app config, eas.json, the machine); never switch to eas-cli.

When the plan is checked, a pipeline Zelyq cannot save is refused with the exact line and reason: fix that line, nothing else.`;
