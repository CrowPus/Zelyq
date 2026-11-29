import { ZelyqError } from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AccessControl } from "../services/access.js";
import { type ConnectedServices, GITHUB_READS } from "../services/connected-services.js";
import { gitHostOf, repoPathOf } from "../services/git-hosts.js";
import type { ProjectVariableService } from "../services/project-variables.js";
import { placesFor, type TellDeps, tellPerson } from "../services/tell-person.js";

/**
 * The build agent's way to the services its team connected (GitHub, Supabase,
 * Figma), for the app it is building. The same grant as the pipeline tools
 * (`x-zelyq-preview-bridge`): one project, one person, whose role is checked
 * now, on every call. Looking needs viewer; anything that changes the app or
 * the repository needs editor. No call returns a token.
 */
/** Git-host actions that are not about one repository. */
const REPO_FREE = new Set(["list_repositories", "create_repository"]);

const hostField = z.enum(["github", "gitlab", "bitbucket"]).optional();
/** message_me: at most this many to one person in ten minutes. */
const MESSAGES_PER_TEN_MINUTES = 5;

export function registerAgentConnectionRoutes(
  app: FastifyInstance,
  deps: {
    connected: ConnectedServices;
    access: AccessControl;
    store: Store;
    /** The app's variables, where keys a service makes for the app are kept. */
    variables?: ProjectVariableService;
    previewGrants: { resolve(token: string): { projectId: string; userId: string } | null };
    /** How a person is told something (their linked chat, or email). */
    tell?: TellDeps;
  },
): void {
  const who = async (request: FastifyRequest, need: "viewer" | "editor") => {
    const raw = request.headers["x-zelyq-preview-bridge"];
    const grant = typeof raw === "string" ? deps.previewGrants.resolve(raw) : null;
    if (!grant) throw new ZelyqError("unauthorized", "Invalid capability");
    const user = await deps.store.users.findById(grant.userId);
    if (!user) throw new ZelyqError("unauthorized", "That user no longer exists");
    const { project, role } = await deps.access.requireProject(user, grant.projectId, need);
    return { user, project, role };
  };

  /**
   * "Message me when it's live": to the person this turn is for, never anyone else, in
   * their own linked Telegram or Slack chat, or by email. Where they can be told is in
   * the overview (notify).
   */
  /** When each person was last messaged this way: a few in ten minutes, so a turn cannot flood them. */
  const sentAt = new Map<string, number[]>();
  app.post("/api/internal/connections/message-me", async (request) => {
    const { user, project } = await who(request, "viewer");
    if (!deps.tell) throw ZelyqError.badRequest("Messages cannot be sent from this server.");
    const now = Date.now();
    const recent = (sentAt.get(user.id) ?? []).filter((at) => now - at < 10 * 60_000);
    if (recent.length >= MESSAGES_PER_TEN_MINUTES)
      throw ZelyqError.badRequest(
        "Several messages were sent to this person in the last ten minutes: send one when there is something new.",
      );
    sentAt.set(user.id, [...recent, now]);
    const input = z
      .object({
        message: z.string().trim().min(1).max(4000),
        where: z.enum(["telegram", "slack", "email", "any"]).default("any"),
      })
      .strict()
      .parse(request.body);
    const first = (input.message.split("\n")[0] ?? "").slice(0, 80);
    return tellPerson(deps.tell, project.teamId, user.id, {
      title: `${project.name}: ${first}`,
      message: input.message,
      where: input.where,
      from: "the build agent, in Zelyq",
    });
  });

  app.get("/api/internal/connections/overview", async (request) => {
    const { user, project } = await who(request, "viewer");
    const overview = await deps.connected.overview({
      teamId: project.teamId,
      userId: user.id,
      project,
    });
    // Where message_me reaches this person: their linked chats, and email.
    const notify = deps.tell
      ? await placesFor(deps.tell, project.teamId, user.id).catch(() => null)
      : null;
    return { ...overview, notify };
  });

  app.post("/api/internal/connections/github/read", async (request) => {
    const { project } = await who(request, "viewer");
    const input = z
      .object({
        what: z.enum(GITHUB_READS),
        number: z.number().int().positive().optional(),
        state: z.enum(["open", "closed", "all"]).optional(),
        branch: z.string().max(200).optional(),
      })
      .parse(request.body);
    // Only this app's own repository: a chat about one app reads nothing else.
    const repo = await deps.connected.appRepository(project.id);
    if (!repo) {
      throw ZelyqError.badRequest(
        "This app has no GitHub repository yet (git_connect_repository gives it one).",
      );
    }
    return deps.connected.githubRead(project.teamId, { ...input, repo });
  });

  app.get("/api/internal/connections/git/status", async (request) => {
    const { project } = await who(request, "viewer");
    return deps.connected.gitStatus(project);
  });

  app.post("/api/internal/connections/git/push", async (request) => {
    const { user, project } = await who(request, "editor");
    const input = z
      .object({ newBranch: z.string().min(1).max(200).optional() })
      .parse(request.body ?? {});
    return deps.connected.push(user, project, input);
  });

  app.post("/api/internal/connections/git/pull-request", async (request) => {
    const { user, project } = await who(request, "editor");
    const input = z
      .object({
        title: z.string().min(1).max(250),
        body: z.string().max(20_000).optional(),
        branch: z.string().max(200).optional(),
        base: z.string().max(200).optional(),
      })
      .parse(request.body);
    return { pullRequest: await deps.connected.openPullRequest(user, project, input) };
  });

  app.post("/api/internal/connections/git/connect", async (request) => {
    const { user, project } = await who(request, "editor");
    const input = z
      .union([
        z.object({ existing: z.string().min(3).max(250), host: hostField }).strict(),
        z
          .object({
            create: z
              .object({
                name: z.string().min(1).max(100),
                private: z.boolean().default(true),
                account: z.string().max(100).optional(),
                description: z.string().max(350).optional(),
              })
              .strict(),
            host: hostField,
          })
          .strict(),
      ])
      .parse(request.body);
    return deps.connected.connectRepository(user, project, input);
  });

  app.post("/api/internal/connections/figma/design", async (request) => {
    const { user, project } = await who(request, "editor");
    const input = z
      .object({ link: z.string().min(10).max(2000), wholePage: z.boolean().optional() })
      .parse(request.body);
    return deps.connected.figmaDesign(user, project, input);
  });

  /**
   * One action of a service the team connected (Linear, Jira, Sentry,
   * Cloudflare, …). Looking needs viewer; an action that changes something at
   * the service needs editor, and is recorded under the person.
   */
  app.post("/api/internal/connections/services/run", async (request) => {
    const { user, project, role } = await who(request, "viewer");
    const input = z
      .object({
        service: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
        action: z.string().regex(/^[a-z][a-z0-9_]{1,60}$/),
        input: z.record(z.string(), z.unknown()).default({}),
      })
      .parse(request.body);
    const connectors = deps.connected.connectors;
    if (!connectors) throw ZelyqError.badRequest("No services can be connected on this server.");
    // A git host's repository actions: this app's own repository only, as with GitHub.
    let serviceInput = input.input;
    if (
      (input.service === "gitlab" || input.service === "bitbucket") &&
      !REPO_FREE.has(input.action)
    ) {
      const remote = await deps.connected.remoteOf(project.id);
      const own = remote && gitHostOf(remote) === input.service ? repoPathOf(remote) : null;
      if (!own) {
        throw ZelyqError.badRequest(
          `This app's repository is not on ${input.service === "gitlab" ? "GitLab" : "Bitbucket"}, so its ${input.action} is not for this chat.`,
        );
      }
      const asked =
        typeof serviceInput.repo === "string"
          ? serviceInput.repo.trim().replace(/\.git$/i, "")
          : "";
      if (asked && asked.toLowerCase() !== own.toLowerCase()) {
        throw ZelyqError.badRequest(
          `A chat about this app reaches only its own repository, ${own}.`,
        );
      }
      serviceInput = { ...serviceInput, repo: own };
    }
    const result = await connectors.run(project.teamId, input.service, input.action, serviceInput, {
      allowWrite: role === "editor" || role === "admin" || role === "owner",
    });
    // Keys made for the app itself go into its variables; the agent hears only their names.
    const savedToApp: string[] = [];
    const notSaved: string[] = [];
    if (result.forApp) {
      const existing = deps.variables
        ? await deps.variables.list(user, project.id).catch(() => [])
        : [];
      for (const [name, value] of Object.entries(result.forApp)) {
        try {
          if (!deps.variables) throw new Error("no variables here");
          const found = existing.find((v) => v.name === name);
          if (found) await deps.variables.update(user, project.id, found.id, { value });
          else
            await deps.variables.create(user, project.id, {
              name,
              value,
              description: `Made by ${input.service} for this app`,
            });
          savedToApp.push(name);
        } catch {
          notSaved.push(name);
        }
      }
    }
    if (result.level === "write") {
      await deps.access.recordChange(user, {
        teamId: project.teamId,
        projectId: project.id,
        action: "service.action_run",
        detail: { service: input.service, action: input.action, words: result.words, via: "agent" },
      });
    }
    return {
      result: result.data,
      ...(notSaved.length
        ? {
            warning: `${input.service} made ${notSaved.join(", ")} but Zelyq could not save it in this app's variables. Tell the person: they make a new one at ${input.service} and add it in Settings → Variables.`,
          }
        : {}),
      ...(savedToApp.length
        ? {
            savedToApp,
            note: `Saved in this app's variables (Settings → Variables): ${savedToApp.join(", ")}. The values are not shown.`,
          }
        : {}),
    };
  });
}
