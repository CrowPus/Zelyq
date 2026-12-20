import {
  appSkillsKey,
  createProjectSchema,
  createPullRequestRequestSchema,
  gitBranchSchema,
  gitFetchSchema,
  gitPullSchema,
  type Project,
  parseRecordedAppSkills,
  pushToRemoteSchema,
  setGitRemoteSchema,
  type User,
  updateProjectSchema,
  ZelyqError,
} from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { RuntimeDriver } from "@zelyq/runtime";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AccessControl } from "../services/access.js";
import type { AppNamer } from "../services/app-namer.js";
import type { GitHosts } from "../services/git-hosts.js";
import type { ProjectService } from "../services/projects.js";
import { listTemplates } from "../services/templates.js";
import type { ThumbnailStore } from "../services/thumbnails.js";
import type { UsageService } from "../services/usage.js";
import type { VaultService } from "../services/vault.js";
import { appToolsKey } from "../ws/gateway.js";

export function registerProjectRoutes(
  app: FastifyInstance,
  deps: {
    /** What the team's plan allows; none: no limits. */
    limits?: Pick<UsageService, "check" | "touch">;
    projects: ProjectService;
    access: AccessControl;
    /** Names an app started from a prompt; absent: apps keep the name from the words. */
    namer?: Pick<AppNamer, "name">;
    templatesDir: string;
    runtime: RuntimeDriver;
    vault: VaultService;
    thumbnails: ThumbnailStore;
    /** Tokens for GitHub repositories from the team's GitHub App installation. */
    /** Which connection reaches a repository (GitHub, GitLab, Bitbucket). */
    github?: Pick<GitHosts, "tokenFor" | "openRequest" | "reconnectMessage">;
    /** Where the tools and skills the agent made for each app are recorded. */
    appToolRecords?: {
      get(key: string): Promise<string | null>;
      set(key: string, value: string): Promise<void>;
      remove(key: string): Promise<void>;
    };
    /** An app's chats, for its Earlier chats list. */
    chats?: Pick<Store, "sessions" | "messages">;
  },
): void {
  const { access } = deps;

  /** The tools the agent made for an app, as recorded when each was made. */
  async function recordedTools(projectId: string): Promise<Array<{ name: string; hash: string }>> {
    const raw = await deps.appToolRecords?.get(appToolsKey(projectId));
    try {
      const parsed = raw ? (JSON.parse(raw) as Array<{ name?: unknown; hash?: unknown }>) : [];
      return parsed.filter(
        (entry): entry is { name: string; hash: string } =>
          typeof entry.name === "string" && typeof entry.hash === "string",
      );
    } catch {
      return [];
    }
  }

  /** Tools the agent made for this app (app tools), with what each does. */
  app.get<{ Params: { id: string } }>("/api/projects/:id/app-tools", async (request) => {
    const user = access.requireUser(request);
    await access.requireProject(user, request.params.id, "viewer");
    const tools = await Promise.all(
      (await recordedTools(request.params.id)).map(async ({ name }) => {
        const manifest = await deps.runtime
          .readFile(request.params.id, `.zelyq/tools/${name}/tool.json`)
          .then((file) => JSON.parse(file.content) as { description?: unknown })
          .catch(() => null);
        return {
          name,
          description: typeof manifest?.description === "string" ? manifest.description : "",
          present: manifest !== null,
        };
      }),
    );
    return { tools };
  });

  /** Removes one: its folder goes, and it no longer loads in any chat. */
  app.delete<{ Params: { id: string; name: string } }>(
    "/api/projects/:id/app-tools/:name",
    async (request) => {
      const user = access.requireUser(request);
      const { project } = await access.requireProject(user, request.params.id, "editor");
      // Only a tool Zelyq recorded for this app, by the name it recorded: what the address says
      // only picks which one.
      const recorded = await recordedTools(project.id);
      const tool = recorded.find((entry) => entry.name === request.params.name);
      if (!tool || !/^[a-z][a-z0-9_]{1,30}$/.test(tool.name)) {
        throw ZelyqError.notFound("App tool", request.params.name);
      }
      const name = tool.name;
      const kept = recorded.filter((entry) => entry !== tool);
      await deps.appToolRecords?.set(appToolsKey(project.id), JSON.stringify(kept));
      // The runtime's own delete: it refuses a path that leads out of the app.
      await deps.runtime.deleteFile(project.id, `.zelyq/tools/${name}`).catch(() => undefined);
      await access.recordChange(user, {
        teamId: project.teamId,
        projectId: project.id,
        action: "project.updated",
        detail: { fields: ["app tools"], removed: name },
      });
      return { ok: true };
    },
  );

  /** The app's chats, newest first: when each began, its first words, how long it ran. */
  app.get<{ Params: { id: string } }>("/api/projects/:id/chats", async (request) => {
    const user = access.requireUser(request);
    await access.requireProject(user, request.params.id, "viewer");
    if (!deps.chats) return { chats: [] };
    const sessions = await deps.chats.sessions.listForProject(request.params.id);
    const chats = [];
    for (const session of sessions) {
      const outline = await deps.chats.messages.outlineForSession(session.id);
      chats.push({
        id: session.id,
        open: session.status !== "closed",
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        messages: outline.count,
        title: outline.firstWords.replace(/\s+/g, " ").trim().slice(0, 120),
      });
    }
    return { chats };
  });

  /** One earlier chat, to read. Only a chat of this app. */
  app.get<{ Params: { id: string; chatId: string } }>(
    "/api/projects/:id/chats/:chatId",
    async (request) => {
      const user = access.requireUser(request);
      await access.requireProject(user, request.params.id, "viewer");
      const session = await deps.chats?.sessions.findById(request.params.chatId);
      if (!deps.chats || !session || session.projectId !== request.params.id) {
        throw new ZelyqError("not_found", "That chat is not part of this app.");
      }
      return { messages: await deps.chats.messages.listForSession(session.id) };
    },
  );

  /** Guidance the agent saved for this app (App skills), each with whom it is for. */
  app.get<{ Params: { id: string } }>("/api/projects/:id/app-skills", async (request) => {
    const user = access.requireUser(request);
    await access.requireProject(user, request.params.id, "viewer");
    const skills = parseRecordedAppSkills(
      await deps.appToolRecords?.get(appSkillsKey(request.params.id)),
    );
    return { skills };
  });

  /** Removes one: no chat reads it again, and an open chat starts afresh without it. */
  app.delete<{ Params: { id: string; name: string } }>(
    "/api/projects/:id/app-skills/:name",
    async (request) => {
      const user = access.requireUser(request);
      const { project } = await access.requireProject(user, request.params.id, "editor");
      const recorded = parseRecordedAppSkills(
        await deps.appToolRecords?.get(appSkillsKey(project.id)),
      );
      const skill = recorded.find((entry) => entry.name === request.params.name);
      if (!skill) throw ZelyqError.notFound("App skill", request.params.name);
      await deps.appToolRecords?.set(
        appSkillsKey(project.id),
        JSON.stringify(recorded.filter((entry) => entry !== skill)),
      );
      await access.recordChange(user, {
        teamId: project.teamId,
        projectId: project.id,
        action: "project.updated",
        detail: { fields: ["app skills"], removed: skill.name },
      });
      return { ok: true };
    },
  );

  /**
   * The token a git command runs with: pasted, or a secret named from the
   * project's team Vault. A Vault one gets the same check as a project
   * variable pointing at it — editor, admin for a Protected one — and is read
   * here, so its value never travels to the browser and back.
   */
  async function gitToken(
    user: User,
    project: Project,
    input: { gitToken?: string; gitTokenVault?: string },
    url?: string | null,
    /** Writing (push, pull request): a refused GitHub sign-in is said before git is tried. */
    write = false,
  ): Promise<string | undefined> {
    const name = input.gitTokenVault;
    if (!name) {
      if (input.gitToken) return input.gitToken;
      // No token given: the team's GitHub App installation, for a GitHub repository.
      const remote = url ?? (await deps.projects.git.remoteUrl(project.id));
      const token = (await deps.github?.tokenFor(project.teamId, remote)) ?? undefined;
      if (!token && write) {
        const refused = await deps.github?.reconnectMessage(project.teamId, remote);
        if (refused) throw ZelyqError.badRequest(refused);
      }
      return token;
    }
    await deps.vault.requireUse(user, { kind: "team", teamId: project.teamId }, name);
    const value = (await deps.vault.resolve(project.teamId, [name])).get(name);
    if (!value) throw ZelyqError.badRequest(`${name} could not be read from Vault.`);
    return value;
  }

  /**
   * A fetch or pull that failed without a token, where the team's GitHub sign-in was refused by
   * GitHub: that is the reason to say, not "needs a token". (A public repository still works
   * without one, so this is said only after git failed.)
   */
  async function explainRefused(
    project: Project,
    token: string | undefined,
    error: unknown,
  ): Promise<never> {
    if (!token) {
      const remote = await deps.projects.git.remoteUrl(project.id).catch(() => null);
      const refused = await deps.github?.reconnectMessage(project.teamId, remote);
      if (refused) throw ZelyqError.badRequest(refused);
    }
    throw error;
  }

  app.get("/api/templates", async (request) => {
    access.requireUser(request);
    // A stack this runtime cannot run is not offered — see `requiresCapability`.
    const health = await deps.runtime.health();
    return { templates: await listTemplates(deps.templatesDir, health.capabilities ?? []) };
  });

  app.get("/api/projects", async (request) => {
    const user = access.requireUser(request);
    // Only projects in teams the caller belongs to. Nothing else is listable.
    return { projects: await deps.thumbnails.stamp(await deps.projects.listForUser(user)) };
  });

  // The picture on the app's card. `?v=` in the URL (its `thumbnailAt`) is
  // what changes when a new one is taken, so a browser may keep each one.
  app.get<{ Params: { id: string } }>("/api/projects/:id/thumbnail", async (request, reply) => {
    await access.requireProject(access.requireUser(request), request.params.id, "viewer");
    const image = await deps.thumbnails.read(request.params.id);
    if (!image) throw new ZelyqError("not_found", "This app has no thumbnail yet.");
    reply.type("image/webp").header("cache-control", "private, max-age=31536000, immutable");
    return image;
  });

  // Take it again now, from the running preview. Waits for the picture.
  app.post<{ Params: { id: string } }>("/api/projects/:id/thumbnail", async (request) => {
    await access.requireProject(access.requireUser(request), request.params.id, "editor");
    const preview = await deps.runtime.previewStatus(request.params.id);
    if (preview.status !== "running") {
      throw ZelyqError.badRequest("Start the preview first: the thumbnail is a picture of it.");
    }
    await deps.thumbnails.capture(request.params.id);
    const thumbnailAt = await deps.thumbnails.takenAt(request.params.id);
    if (!thumbnailAt) throw ZelyqError.badRequest("The preview could not be captured.");
    return { thumbnailAt };
  });

  app.post("/api/projects", async (request, reply) => {
    const user = access.requireUser(request);
    const input = createProjectSchema.parse(request.body);

    const teamId = input.teamId ?? (await access.defaultTeamFor(user));
    await access.requireTeamRole(user, teamId, "editor");
    await deps.limits?.check(teamId, "apps");
    await deps.limits?.check(teamId, "storageMb", 0);
    // A token from the team's Vault: read here, used for the clone, never sent back.
    const { gitTokenVault, ...rest } = input;
    let cloneToken = rest.gitToken;
    if (gitTokenVault) {
      await deps.vault.requireUse(user, { kind: "team", teamId }, gitTokenVault);
      cloneToken = (await deps.vault.resolve(teamId, [gitTokenVault])).get(gitTokenVault);
      if (!cloneToken)
        throw ZelyqError.badRequest(`${gitTokenVault} could not be read from Vault.`);
    }

    if (!cloneToken && rest.gitUrl) {
      cloneToken = (await deps.github?.tokenFor(teamId, rest.gitUrl)) ?? undefined;
    }
    const project = await deps.projects.create({
      ...rest,
      ...(cloneToken ? { gitToken: cloneToken } : {}),
      teamId,
    });
    await access.recordChange(user, {
      teamId,
      projectId: project.id,
      action: "project.created",
      detail: {
        name: project.name,
        template: project.template,
        from: input.gitUrl ? "git" : "template",
      },
    });
    reply.status(201);
    return { project };
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id", async (request) => {
    const user = access.requireUser(request);
    const { project } = await access.requireProject(user, request.params.id, "viewer");
    // Opened: not idle, so its installed packages are kept.
    deps.limits?.touch(request.params.id);
    return { project };
  });

  /**
   * Started from a prompt: a model names the app from what was asked for. Best effort; the app
   * keeps the name it has when naming cannot be done.
   */
  app.post<{ Params: { id: string } }>(
    "/api/projects/:id/name-from-request",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request) => {
      const user = access.requireUser(request);
      const { project } = await access.requireProject(user, request.params.id, "editor");
      const body = z
        .object({ request: z.string().max(20_000), provisional: z.string().min(1).max(120) })
        .parse(request.body);
      if (!deps.namer) return { project };
      const named = await deps.namer
        .name(project, body.request, body.provisional)
        .catch(() => project);
      if (named.name !== project.name) {
        await access.recordChange(user, {
          teamId: project.teamId,
          projectId: project.id,
          action: "project.updated",
          detail: { fields: ["name"], by: "naming from the request" },
        });
      }
      return { project: named };
    },
  );

  app.patch<{ Params: { id: string } }>("/api/projects/:id", async (request) => {
    const user = access.requireUser(request);
    const { project: before } = await access.requireProject(user, request.params.id, "editor");
    const changes = updateProjectSchema.parse(request.body);
    // Opening a private preview to anyone with its address is a team admin's call; making
    // one private is anyone's who can change the app.
    if (changes.previewAccess === "public" && before.previewAccess === "team") {
      await access.requireProject(user, request.params.id, "admin");
    }
    const project = await deps.projects.update(request.params.id, changes);
    await access.recordChange(user, {
      teamId: before.teamId,
      projectId: project.id,
      action: "project.updated",
      detail: { fields: Object.keys(changes) },
    });
    return { project };
  });

  // ---------------------------------------------------------------------
  // git
  //
  // Reading is `viewer`; anything that changes the repository or talks to the
  // remote is `editor` — the same role sending a prompt already needs — and is
  // recorded in the audit log, because every one of them is externally
  // visible or changes history.
  // ---------------------------------------------------------------------

  /** No network, no token: safe to poll while a panel is open. */
  app.get<{ Params: { id: string } }>("/api/projects/:id/git", async (request) => {
    const user = access.requireUser(request);
    await access.requireProject(user, request.params.id, "viewer");
    return { status: await deps.projects.git.status(request.params.id) };
  });

  /**
   * Whether the team's connected GitHub, GitLab or Bitbucket can push to this app's
   * repository, as the host itself answers it. The Git panel shows "no token needed" only on
   * a yes: with GitHub connected by sign-in the screen alone cannot know, and saying it
   * wrongly left people with no token field and an error asking for one.
   */
  app.get<{ Params: { id: string }; Querystring: { url?: string } }>(
    "/api/projects/:id/git/reach",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request) => {
      const user = access.requireUser(request);
      const { project } = await access.requireProject(user, request.params.id, "editor");
      const remote = request.query.url?.trim() || (await deps.projects.git.remoteUrl(project.id));
      if (!remote || !deps.github) return { reaches: false };
      const token = await deps.github.tokenFor(project.teamId, remote).catch(() => null);
      if (token) return { reaches: true };
      // GitHub stopped accepting the team's sign-in: the Git panel says to connect again.
      const refused = await deps.github.reconnectMessage(project.teamId, remote);
      return { reaches: false, ...(refused ? { reconnect: true } : {}) };
    },
  );

  /**
   * Where the project pushes to. A `PUT` rather than a `POST` because there is
   * only ever one remote and this sets it — see `GitService` for why a second
   * one is not offered at all.
   */
  app.put<{ Params: { id: string } }>("/api/projects/:id/git/remote", async (request) => {
    const user = access.requireUser(request);
    const { project } = await access.requireProject(user, request.params.id, "editor");
    const input = setGitRemoteSchema.parse(request.body);
    const { previous } = await deps.projects.git.setRemote(
      request.params.id,
      input.gitUrl,
      input.replace,
    );
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "project.git_remote_set",
      // The address, never a credential — `setRemote` redacts before it returns.
      detail: { previous, replaced: previous !== null },
    });
    return { status: await deps.projects.git.status(request.params.id) };
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/git/fetch", async (request) => {
    const user = access.requireUser(request);
    const { project } = await access.requireProject(user, request.params.id, "editor");
    const input = gitFetchSchema.parse(request.body ?? {});
    const token = await gitToken(user, project, input);
    const status = await deps.projects.git
      .fetch(request.params.id, token)
      .catch((error) => explainRefused(project, token, error));
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "project.git_fetched",
      detail: { ahead: status.ahead, behind: status.behind },
    });
    return { status };
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/git/pull", async (request) => {
    const user = access.requireUser(request);
    const { project } = await access.requireProject(user, request.params.id, "editor");
    const input = gitPullSchema.parse(request.body ?? {});

    // A pull rewrites the working tree, which is exactly what snapshots are
    // for. Taken before, so "undo" covers it like any turn — and taken even
    // though `pull` undoes its own failures, because a *successful* pull is
    // also something someone can want back.
    await deps.projects
      .snapshot(request.params.id, "Before pulling from the remote")
      .catch(() => undefined);

    const token = await gitToken(user, project, input);
    const status = await deps.projects.git
      .pull(request.params.id, { ...input, gitToken: token })
      .catch((error) => explainRefused(project, token, error));
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "project.git_pulled",
      detail: { strategy: input.strategy, pulled: status.pulled },
    });
    return { status };
  });

  // Manual, on-demand. Zelyq never pushes without being asked.
  app.post<{ Params: { id: string } }>("/api/projects/:id/git/push", async (request) => {
    const user = access.requireUser(request);
    const { project } = await access.requireProject(user, request.params.id, "editor");
    const input = pushToRemoteSchema.parse(request.body);
    const result = await deps.projects.pushToRemote(
      request.params.id,
      input.gitUrl,
      await gitToken(user, project, input, input.gitUrl, true),
    );
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "project.pushed",
      detail: { branch: result.branch, commits: result.commits, committed: result.committed },
    });
    return { pushed: true, ...result, status: await deps.projects.git.status(request.params.id) };
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/git/branch", async (request) => {
    const user = access.requireUser(request);
    const { project } = await access.requireProject(user, request.params.id, "editor");
    const input = gitBranchSchema.parse(request.body);
    const status = await deps.projects.git.switchBranch(
      request.params.id,
      input.name,
      input.create,
    );
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "project.git_branch_switched",
      detail: { branch: input.name },
    });
    return { status };
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/git/pull-request", async (request) => {
    const user = access.requireUser(request);
    const { project } = await access.requireProject(user, request.params.id, "editor");
    const { gitTokenVault, ...input } = createPullRequestRequestSchema.parse(request.body);
    const token = await gitToken(
      user,
      project,
      { gitToken: input.gitToken, gitTokenVault },
      undefined,
      true,
    );
    if (!token) {
      throw ZelyqError.badRequest(
        "Opening a pull request needs a token: paste one, choose one from Vault, or connect the team's GitHub in Team settings → Integrations.",
      );
    }
    let result = await deps.projects.git.createPullRequest(request.params.id, {
      ...input,
      gitToken: token,
    });
    // GitLab and Bitbucket: the branch is pushed; open its merge or pull request there.
    if (result.url === null && deps.github) {
      const remote = await deps.projects.git.remoteUrl(project.id);
      const opened = remote
        ? await deps.github
            .openRequest(project.teamId, remote, {
              branch: result.branch,
              base: result.base,
              title: input.title,
              ...(input.body ? { body: input.body } : {}),
            })
            .catch(() => null)
        : null;
      if (opened)
        result = { ...result, url: opened.url, existing: opened.existing, compareUrl: null };
    }
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "project.pull_request_opened",
      detail: { branch: result.branch, base: result.base, opened: result.url !== null },
    });
    return { pullRequest: result, status: await deps.projects.git.status(request.params.id) };
  });

  // Deleting removes files from disk as well as the row, so it takes admin.
  app.delete<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const user = access.requireUser(request);
    const { project } = await access.requireProject(user, request.params.id, "admin");
    await deps.projects.remove(request.params.id);
    await deps.thumbnails.remove(request.params.id);
    // What the agent made for the app goes with it.
    await deps.appToolRecords?.remove(appToolsKey(request.params.id)).catch(() => undefined);
    await deps.appToolRecords?.remove(appSkillsKey(request.params.id)).catch(() => undefined);
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "project.deleted",
      detail: { name: project.name },
    });
    reply.status(204);
  });
}
