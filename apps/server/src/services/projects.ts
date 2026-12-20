import {
  appSlug,
  type CreateProjectInput,
  newId,
  type Project,
  type Session,
  type Snapshot,
  type User,
  ZelyqError,
} from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { RuntimeDriver } from "@zelyq/runtime";
import { readRuntimeManifest } from "@zelyq/runtime";
import type { ServerConfig } from "../config.js";
import {
  GIT_MISSING_MESSAGE,
  GIT_TOKEN_HELPER,
  GitService,
  gitIsMissing,
  gitWhereOf,
} from "./git.js";
import { loadTemplate, templateManifest } from "./templates.js";

/** What a runtime without `capability` lacks, and what usually causes it. */
const CAPABILITY_HELP: Record<string, string> = {
  "react-fastapi-v1":
    "Zelyq sets up the Python toolchain itself where it can, so this usually means it could not " +
    "reach the download, or the configured container image or remote runtime host has no uv.",
  "managed-runtime-v2":
    "The runtime host is older than this stack: upgrade the runtime host to the version of Zelyq " +
    "the server runs.",
  "preview-postgres-v1":
    "The stack needs a PostgreSQL of its own while it is built, which only the container runtime " +
    "gives (ZELYQ_RUNTIME=container, with Docker or Podman). A remote runtime host must be " +
    "upgraded to the version of Zelyq the server runs.",
};

/** The refusal when the runtime cannot run a template: what is missing, and why. */
export function missingCapabilityMessage(title: string, capability: string): string {
  return (
    `The "${title}" stack needs a runtime that supports ${capability}, and this one does not. ` +
    `${CAPABILITY_HELP[capability] ?? "Upgrade the runtime to the version of Zelyq the server runs."} ` +
    "The runtime health detail says which."
  );
}

/**
 * Project lifecycle. Creation is the one flow that has to keep two systems in
 * step — a database row and a directory of files — so it owns the failure
 * handling: if scaffolding fails, the project is marked `error` with the reason
 * rather than being left silently empty.
 */
export class ProjectService {
  constructor(
    private readonly store: Store,
    private readonly runtime: RuntimeDriver,
    private readonly config: ServerConfig,
  ) {
    this.gitService = new GitService(runtime);
  }

  private readonly gitService: GitService;

  /**
   * Two apps in one team may not share a name: their cards look the same, and
   * an app's page finds its deployments by name, so each would show the
   * other's. Case and outer spaces do not make a name different. Other teams
   * are never consulted — in the cloud, one team's names never block
   * another's, and preview addresses carry the app's id, so they never clash.
   */
  private async assertNameFree(teamId: string, name: string, exceptId?: string): Promise<void> {
    const key = (value: string) => value.trim().toLowerCase();
    const siblings = (await this.store.projects.listForTeams([teamId], 10_000)).filter(
      (project) => project.id !== exceptId,
    );
    const taken = new Set(siblings.map((project) => key(project.name)));
    if (!taken.has(key(name))) return;
    let n = 2;
    while (taken.has(key(`${name.trim()} ${n}`))) n++;
    const suggestion = `${name.trim()} ${n}`;
    throw new ZelyqError(
      "conflict",
      `This team already has an app called "${name.trim()}". Pick another name, for example "${suggestion}".`,
      { reason: "name_taken", suggestion },
    );
  }

  async create(input: CreateProjectInput & { teamId: string }): Promise<Project> {
    await this.assertNameFree(input.teamId, input.name);
    const id = newId("project");
    // A cloned repository is not one of ours: its preview starts public, as before.
    const fromTemplate = input.gitUrl
      ? null
      : await templateManifest(this.config.templatesDir, input.template);
    const project = await this.store.projects.create({
      id,
      teamId: input.teamId,
      name: input.name,
      slug: appSlug(input.name),
      // Off until someone turns it on: generating images spends real money
      // against the instance's image key.
      imageGenerationEnabled: false,
      description: input.description ?? null,
      template: input.template,
      previewAccess: fromTemplate?.previewAccess === "team" ? "team" : "public",
      status: "creating",
      statusMessage: null,
    });

    try {
      await this.runtime.ensureProject(id);
      if (input.gitUrl) {
        await this.cloneInto(id, input.gitUrl, input.gitToken);
        await this.assertZelyqCanWorkHere(id);
      } else {
        // The list route already hides these, but creation is reachable
        // directly. Refuse before scaffolding rather than leave a project that
        // can never start a preview.
        const manifest = fromTemplate;
        if (manifest?.requiresCapability) {
          let health = await this.runtime.health();
          // A host still fetching its toolchain answers health before it is done; this is
          // the one place that needs the answer, so it waits (the download is capped at
          // two minutes) rather than refuse a stack that is about to work.
          for (
            const until = Date.now() + 150_000;
            health.provisioning && Date.now() < until;
            health = await this.runtime.health()
          ) {
            await new Promise((resolve) => setTimeout(resolve, 3_000));
          }
          if (!health.capabilities?.includes(manifest.requiresCapability)) {
            throw ZelyqError.badRequest(
              missingCapabilityMessage(manifest.title, manifest.requiresCapability),
            );
          }
        }
        const files = await loadTemplate(this.config.templatesDir, input.template, {
          projectName: project.name,
          projectSlug: project.slug,
          projectId: project.id,
        });
        await this.runtime.scaffold(id, files);
      }
      await this.store.projects.setStatus(id, "ready");
    } catch (error) {
      if (input.gitUrl) {
        // A repository that was refused, or failed to clone, leaves nothing
        // behind: no half-project in the list, and no files on a disk that
        // would otherwise collect every repository we declined. The caller
        // gets the reason in the response.
        await this.runtime.removeProject(id).catch(() => undefined);
        await this.store.projects.remove(id).catch(() => undefined);
        throw error;
      }
      await this.store.projects.setStatus(id, "error", (error as Error).message);
      throw error;
    }

    return (await this.store.projects.findById(id)) ?? project;
  }

  /** Only projects in teams the user belongs to. */
  async listForUser(user: User): Promise<Project[]> {
    const teams = await this.store.teams.listForUser(user.id);
    return await this.store.projects.listForTeams(teams.map((team) => team.id));
  }

  /**
   * The stack a project is on, for the agent (066). `template` is the row's
   * own value; `stack` / `agentSkill` come from that template's `template.json`
   * if it declares them. A cloned project, or one whose template has no
   * manifest fields, comes back with just `template` — the agent then falls
   * back to its built-in default stack line and force-weaves nothing.
   */
  async stackFor(id: string): Promise<{
    template: string;
    stack?: string;
    agentSkill?: string;
    projectName?: string;
    projectDescription?: string;
  }> {
    const project = await this.store.projects.findById(id);
    const named = {
      ...(project?.name ? { projectName: project.name } : {}),
      ...(project?.description?.trim() ? { projectDescription: project.description.trim() } : {}),
    };
    const runtimeManifest = await readRuntimeManifest(this.runtime, id);
    if (runtimeManifest)
      return {
        ...named,
        template: "react-fastapi",
        stack:
          "React + Vite + TypeScript; Python 3.11 + FastAPI API; user-selected PostgreSQL/MySQL/SQLite or Supabase",
        agentSkill: "python-backend",
      };
    const template = project?.template ?? "vite-react";
    const manifest = await templateManifest(this.config.templatesDir, template);
    return {
      ...named,
      template,
      ...(manifest?.stack ? { stack: manifest.stack } : {}),
      ...(manifest?.agentSkill ? { agentSkill: manifest.agentSkill } : {}),
    };
  }

  async get(id: string): Promise<Project> {
    const project = await this.store.projects.findById(id);
    if (!project) throw ZelyqError.notFound("Project", id);
    return project;
  }

  async update(
    id: string,
    patch: {
      name?: string;
      description?: string | null;
      modelProvider?: string | null;
      model?: string | null;
      previewAccess?: "public" | "team";
    },
  ): Promise<Project> {
    const current = await this.get(id);
    if (
      patch.name !== undefined &&
      patch.name.trim().toLowerCase() !== current.name.trim().toLowerCase()
    ) {
      await this.assertNameFree(current.teamId, patch.name, id);
    }
    // The address follows the name. Links to the old one keep working: an address is found by
    // the id tail at its end, not by the words before it.
    const updated = await this.store.projects.update(
      id,
      patch.name !== undefined ? { ...patch, slug: appSlug(patch.name) } : patch,
    );
    if (!updated) throw ZelyqError.notFound("Project", id);
    return updated;
  }

  /**
   * Refuses a repository Zelyq cannot honestly work in.
   *
   * The agent is told, as fact, that it is in a React project. That was harmless
   * while every project came from one template and is a lie the moment a real
   * repository arrives. Teaching the agent five stacks is a different company;
   * saying so in ten seconds costs a person nothing and misleading them for an
   * hour costs their trust.
   *
   * "Is there a package.json with react in it" is the obvious test and it refuses
   * this project's own repository — the root manifest has no react, because the
   * web app is a workspace. Monorepos are normal in exactly the codebases this
   * feature is for, so every manifest in the tree is considered, not just the
   * one at the top.
   */
  private async assertZelyqCanWorkHere(id: string): Promise<void> {
    const entries = await this.runtime.listFiles(id, { depth: 3 });
    const paths = entries.filter((entry) => entry.type === "file").map((entry) => entry.path);

    const manifests = paths.filter((file) => file.endsWith("package.json")).slice(0, 30);
    for (const manifest of manifests) {
      const file = await this.runtime.readFile(id, manifest).catch(() => null);
      if (file?.encoding !== "utf8") continue;
      try {
        const parsed = JSON.parse(file.content) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const deps = { ...parsed.dependencies, ...parsed.devDependencies };
        if ("react" in deps) return;
      } catch {
        // A manifest we cannot parse tells us nothing; keep looking.
      }
    }

    // Name what was found rather than what was missing. "Unsupported" tells
    // somebody nothing; "this looks like a Python project" tells them why.
    const looksLike = describeStack(paths, manifests.length > 0);
    throw ZelyqError.badRequest(
      `${looksLike} Zelyq only works on React projects at the moment — support for others is planned.`,
    );
  }

  /**
   * Clones a repository into a project, through the runtime rather than around
   * it — so this works identically whether execution is local or on a remote
   * host, and the clone lands wherever that runtime keeps projects.
   *
   * Shallow on purpose: the agent needs the code, not the history, and a deep
   * clone of a long-lived repository is minutes of waiting before anything can
   * happen.
   *
   * A token, when configured, is passed through the environment and read by a
   * credential helper. It never appears in the command line, because the command
   * is logged and its output is returned to callers.
   */
  private async cloneInto(id: string, gitUrl: string, token?: string): Promise<void> {
    // An empty value first, which resets the list rather than adding to it.
    //
    // Without this, git uses whatever credentials the machine already has —
    // and a machine that has ever run `gh auth login` has some. Two
    // consequences, both bad: a private repository clones with no token at all,
    // using the *server's* identity, so anyone on a shared Zelyq reaches every
    // repository that identity can see; and a token that is supplied is
    // ignored, because the machine's helper answers first. The second one looks
    // like "repository not found", because the server's identity genuinely
    // cannot see somebody else's private repository.
    const helper = token ? GIT_TOKEN_HELPER : "-c credential.helper= ";

    const safeUrl = `'${gitUrl.replaceAll("'", "'\\''")}'`;
    const env = {
      GIT_TERMINAL_PROMPT: "0",
      // The token goes only to the host of the address being cloned.
      ...(token
        ? {
            ZELYQ_GIT_TOKEN: token,
            ZELYQ_GIT_HOST: gitWhereOf(gitUrl)?.host ?? "",
            ZELYQ_GIT_PROTOCOL: gitWhereOf(gitUrl)?.protocol ?? "https",
          }
        : {}),
    };

    const clone = (depth: boolean) =>
      this.runtime.exec(id, {
        command: `git ${helper}clone ${depth ? "--depth 1 --single-branch " : ""}-- ${safeUrl} .`,
        timeoutMs: 10 * 60_000,
        env,
      });

    let result = await clone(true);

    // Older servers, and anything serving a repository as plain files, cannot
    // do a shallow clone. Falling back costs a slower first clone and is far
    // better than refusing a repository somebody can plainly reach.
    if (result.exitCode !== 0 && /shallow|dumb http/i.test(result.stderr + result.stdout)) {
      await this.runtime.exec(id, { command: "rm -rf ./* ./.[!.]* 2>/dev/null || true" });
      result = await clone(false);
    }

    if (result.exitCode !== 0) {
      const output = result.stderr || result.stdout;

      // A private repository refuses in several dialects, and none of them tell
      // somebody what to do about it. Repeating git's wording here would be
      // accurate and useless.
      // `403` is matched only as an HTTP status. git echoes the remote URL
      // back in its failure output, so a bare `403` matched the digits of a
      // port (40312) or a repository name, and a plain non-fast-forward came
      // back as "this repository needs a token" — flaky exactly as often as
      // either happened to contain those digits.
      if (
        /authentication failed|could not read username|invalid credentials|http\W{0,3}403\b/i.test(
          output,
        )
      ) {
        throw ZelyqError.badRequest(
          token
            ? "That token was refused. Check it has read access to this repository and has not expired."
            : "This repository needs a token. Create one with read access to it — read is enough, " +
                "Zelyq never pushes — and paste it into the token field.",
        );
      }
      if (/repository not found|not found|does not exist/i.test(output)) {
        // GitHub answers 404 for a private repository the caller cannot see,
        // rather than admitting it exists. So "not found" with a token supplied
        // usually means the token cannot reach it, not that it is missing.
        throw ZelyqError.badRequest(
          token
            ? "That repository was not found, which usually means this token cannot reach it. " +
                "Check the address, and that the token has read access to this repository."
            : "That repository was not found. Check the address, and if it is private, paste a " +
                "token with read access to it.",
        );
      }

      if (gitIsMissing(output)) throw ZelyqError.badRequest(GIT_MISSING_MESSAGE);

      const detail = output.trim().split("\n").slice(-3).join(" ");
      throw ZelyqError.badRequest(
        `Could not clone that repository. ${detail || `git exited with code ${result.exitCode}`}`,
      );
    }

    // The credential was a one-shot `-c` flag and a variable in the environment,
    // so nothing should have been written into the clone. Checked rather than
    // assumed: a token in .git/config is readable by the agent and usable to
    // push, which is the one thing this feature promises not to do.
    if (token) {
      const config = await this.runtime
        .readFile(id, ".git/config")
        .then((file) => file.content)
        .catch(() => "");
      if (config.includes(token)) {
        await this.runtime.exec(id, {
          command: "git config --unset-all credential.helper || true",
        });
        throw ZelyqError.badRequest(
          "The clone stored your token in the project, which Zelyq does not allow. " +
            "The project has been discarded; please revoke that token.",
        );
      }
    }
  }

  /**
   * Copies the project's files and records it. Used before every agent turn so
   * the turn can be undone, and by the manual snapshot button.
   */
  /** Saves a text into the app (a long message the agent works from), returning nothing. */
  async writeText(id: string, path: string, text: string): Promise<void> {
    await this.runtime.writeFile(id, path, text, "utf8");
  }

  async snapshot(id: string, label: string): Promise<Snapshot> {
    const snapshot = await this.runtime.createSnapshot(id, label);
    await this.store.snapshots.create(snapshot);
    // Only the newest are kept (Server settings → Runtime); best effort, never failing the turn.
    const keep = (await this.keepSnapshots?.().catch(() => 0)) ?? 0;
    if (keep > 0) await this.pruneSnapshots(id, keep).catch(() => undefined);
    return snapshot;
  }

  /** How many undo points each app keeps (set by the app); 0 or none: every one. */
  keepSnapshots?: () => Promise<number>;

  /**
   * Removes all but the newest `keep` undo points of an app. The newest one is
   * kept whatever `keep` says: the next undo point is built from it.
   */
  async pruneSnapshots(id: string, keep: number): Promise<number> {
    const all = await this.store.snapshots.listForProject(id, 100_000);
    let removed = 0;
    for (const old of all.slice(Math.max(1, keep))) {
      await this.runtime.deleteSnapshot(id, old.id);
      await this.store.snapshots.remove(old.id);
      removed += 1;
    }
    return removed;
  }

  /**
   * Every git operation lives in `GitService` — one place that owns the rules
   * about remotes, conflicts and never force-pushing, rather than those rules
   * being spread across whichever caller needed one. These stay here because
   * `gateway.ts` and the project routes already hold a `ProjectService` and a
   * project's git is part of what a project *is*.
   */
  get git(): GitService {
    return this.gitService;
  }

  /** @see GitService.ensureRepo */
  ensureGitRepo(id: string): Promise<void> {
    return this.gitService.ensureRepo(id);
  }

  /** @see GitService.commitTurn */
  commitTurn(id: string, prompt: string) {
    return this.gitService.commitTurn(id, prompt);
  }

  /** @see GitService.push */
  pushToRemote(id: string, gitUrl?: string, token?: string) {
    return this.gitService.push(id, gitUrl, token);
  }

  async remove(id: string): Promise<void> {
    // Existence first. Deleting a project's backend configuration before
    // establishing there is a project to delete means a `get` that throws
    // still costs the user their saved connection and secrets.
    await this.get(id);
    for (const environment of ["development", "test", "production"])
      await this.store.settings.remove(`project-backend:${id}:${environment}`);
    await this.runtime.removeProject(id);
    await this.store.projects.remove(id);
  }

  /**
   * Returns the project's live session, creating one if this is the first
   * connection. Sessions are per project, not per browser tab, so two tabs
   * watch the same conversation.
   */
  async ensureSession(projectId: string): Promise<Session> {
    const existing = await this.store.sessions.findLatestForProject(projectId);
    if (existing && existing.status !== "closed") return existing;

    return await this.store.sessions.create({
      id: newId("session"),
      projectId,
      status: "idle",
      provider: this.config.provider,
      model: this.config.model,
      effort: this.config.effort,
      tokensIn: 0,
      tokensOut: 0,
    });
  }
}

/** A one-line guess at what somebody actually handed us, from the files present. */
function describeStack(paths: string[], hasManifest: boolean): string {
  const markers: Array<[string, string]> = [
    ["requirements.txt", "This looks like a Python project."],
    ["pyproject.toml", "This looks like a Python project."],
    ["go.mod", "This looks like a Go project."],
    ["Cargo.toml", "This looks like a Rust project."],
    ["Gemfile", "This looks like a Ruby project."],
    ["pom.xml", "This looks like a Java project."],
    ["build.gradle", "This looks like a Java project."],
    ["composer.json", "This looks like a PHP project."],
    ["Package.swift", "This looks like a Swift project."],
    ["pubspec.yaml", "This looks like a Dart or Flutter project."],
  ];

  const root = new Set(paths.map((file) => file.split("/").pop()));
  for (const [marker, description] of markers) {
    if (root.has(marker)) return description;
  }
  return hasManifest
    ? "This looks like a JavaScript project, but nothing in it uses React."
    : "This repository has no package.json, so it is not a React project.";
}
