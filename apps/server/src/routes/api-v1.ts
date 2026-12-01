import { appActionSchema, type OAuthAppScope, runStartSchema, ZelyqError } from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AccessControl } from "../services/access.js";
import type { DeployService } from "../services/deploy.js";
import type { AppCaller, OAuthAppService } from "../services/oauth-apps.js";
import type { PipelineService } from "../services/pipelines/service.js";
import type { ProjectService } from "../services/projects.js";
import type { SupportService } from "../services/support.js";
import type { TeamStatusService } from "../services/team-status.js";
import type { UsageService } from "../services/usage.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set on `/api/v1`: the outside tool, the person it acts as and the team. */
    appCaller?: AppCaller;
  }
}

const createAppBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
    template: z.string().max(100).default("vite-react"),
    /** A public repository to start from (no token: this API never takes one). */
    gitUrl: z
      .string()
      .url()
      .max(500)
      .refine((value) => value.startsWith("https://"), "Use an https repository address.")
      .optional(),
  })
  .strict();

/** The features each part of the API belongs to, as the web app's own addresses name them. */
const FEATURE_ROUTE = {
  pipelines: "/api/teams/:teamId/pipelines",
  deployments: "/api/teams/:teamId/environments",
} as const;

export interface AppApiDeps {
  apps: OAuthAppService;
  access: AccessControl;
  support: SupportService;
  teamStatus: TeamStatusService;
}

/** An outside tool's access token, as opposed to a service key on the same addresses. */
export function isAppToken(authorization: string | undefined): boolean {
  return /^bearer zlq_at_/i.test(authorization ?? "");
}

/**
 * The checks every call makes: a token (never a browser's session), the
 * scope, the person still in the team, the team open, the feature on.
 */
export async function appCaller(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AppApiDeps,
  scope: OAuthAppScope,
  feature?: keyof typeof FEATURE_ROUTE,
) {
  reply.header("cache-control", "no-store");
  const header = request.headers.authorization ?? "";
  if (!/^bearer /i.test(header)) {
    reply.header("www-authenticate", 'Bearer realm="zelyq"');
    throw new ZelyqError(
      "unauthorized",
      "Send the access token as Authorization: Bearer <token>.",
      {
        reason: "invalid_token",
      },
    );
  }
  let found: AppCaller;
  try {
    found = await deps.apps.caller(header.slice(7).trim());
  } catch (error) {
    reply.header("www-authenticate", 'Bearer realm="zelyq", error="invalid_token"');
    throw error;
  }
  request.appCaller = found;
  if (!found.scopes.has(scope)) {
    reply.header(
      "www-authenticate",
      `Bearer realm="zelyq", error="insufficient_scope", scope="${scope}"`,
    );
    throw new ZelyqError(
      "forbidden",
      `This app was not allowed the ${scope} scope. Ask the person to connect it again with it.`,
      { reason: "insufficient_scope", scope },
    );
  }
  const role = await deps.access.requireTeamRole(found.user, found.teamId, "viewer");
  await deps.support.requireEnabled("/api/oauth/", found.user.id, found.teamId);
  if (feature) {
    await deps.support.requireEnabled(FEATURE_ROUTE[feature], found.user.id, found.teamId);
  }
  await deps.teamStatus.enforce(found.teamId, request.method, request.routeOptions.url ?? "");
  return { ...found, role };
}

/** Starting a run: shared with the service keys' address, which answers both. */
export async function startRunForApp(
  request: FastifyRequest<{ Params: { pipelineId: string } }>,
  reply: FastifyReply,
  deps: AppApiDeps & { pipelines: PipelineService },
) {
  const { user, teamId } = await appCaller(request, reply, deps, "pipelines:run", "pipelines");
  const body = runStartSchema.parse(request.body ?? {});
  reply.code(201);
  return {
    run: await deps.pipelines.startRun(user, teamId, request.params.pipelineId, {
      ref: body.ref ?? null,
      inputs: body.inputs ?? {},
    }),
  };
}

/**
 * Zelyq's public API, for outside tools a person connected with OAuth
 * (docs/oauth-apps.md). Only an access token from `/oauth/token` opens it —
 * never a browser's session — and every call is the person's own: their role
 * in the team they chose decides, as on the website, within the scopes they
 * allowed. The team is the token's; nothing here names another.
 *
 * Starting a run (`POST /api/v1/pipelines/:id/runs`) shares its address with
 * the service keys' run API: that route hands app tokens to `startRunForApp`.
 */
export function registerApiV1Routes(
  app: FastifyInstance,
  deps: AppApiDeps & {
    store: Store;
    projects: ProjectService;
    pipelines: PipelineService;
    deploys: DeployService;
    limits?: Pick<UsageService, "check">;
  },
): void {
  const { access, store, projects, pipelines, deploys } = deps;

  void app.register(async (api) => {
    const caller = (
      request: FastifyRequest,
      reply: FastifyReply,
      scope: OAuthAppScope,
      feature?: keyof typeof FEATURE_ROUTE,
    ) => appCaller(request, reply, deps, scope, feature);

    const limit = {
      config: {
        rateLimit: {
          max: 300,
          timeWindow: "1 minute",
          keyGenerator: (request: FastifyRequest) => request.headers.authorization ?? request.ip,
        },
      },
    };

    // ----------------------------------------------------------------- who

    api.get("/api/v1/me", limit, async (request, reply) => {
      const { user, teamId, role, scopes } = await caller(request, reply, "profile");
      const team = await store.teams.findById(teamId);
      return {
        user: { id: user.id, name: user.name, email: user.email },
        team: { id: teamId, name: team?.name ?? "", slug: team?.slug ?? "" },
        role,
        scopes: [...scopes],
      };
    });

    // ---------------------------------------------------------------- apps

    const teamProject = async (request: FastifyRequest, reply: FastifyReply, id: string) => {
      const found = await caller(request, reply, "apps:read");
      const { project } = await access.requireProject(found.user, id, "viewer");
      if (project.teamId !== found.teamId) throw ZelyqError.notFound("Project", id);
      return project;
    };

    api.get("/api/v1/apps", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "apps:read");
      return {
        apps: (await projects.listForUser(user)).filter((project) => project.teamId === teamId),
      };
    });
    api.get<{ Params: { id: string } }>("/api/v1/apps/:id", limit, async (request, reply) => ({
      app: await teamProject(request, reply, request.params.id),
    }));
    api.post("/api/v1/apps", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "apps:write");
      await access.requireTeamRole(user, teamId, "editor");
      const input = createAppBody.parse(request.body ?? {});
      await deps.limits?.check(teamId, "apps");
      await deps.limits?.check(teamId, "storageMb", 0);
      const project = await projects.create({ ...input, teamId });
      await access.recordChange(user, {
        teamId,
        projectId: project.id,
        action: "project.created",
        detail: {
          name: project.name,
          template: project.template,
          from: input.gitUrl ? "git" : "template",
          via: request.appCaller?.appName ?? "",
        },
      });
      reply.code(201);
      return { app: project };
    });

    // ----------------------------------------------------------- pipelines

    type Pipe = { Params: { id: string } };
    api.get("/api/v1/pipelines", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "pipelines:read", "pipelines");
      return { pipelines: await pipelines.list(user, teamId) };
    });
    api.get<Pipe>("/api/v1/pipelines/:id", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "pipelines:read", "pipelines");
      return { pipeline: await pipelines.get(user, teamId, request.params.id) };
    });
    api.get<Pipe>("/api/v1/pipelines/:id/runs", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "pipelines:read", "pipelines");
      return { runs: await pipelines.listRuns(user, teamId, request.params.id) };
    });
    api.get<Pipe>("/api/v1/runs/:id", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "pipelines:read", "pipelines");
      return { run: await pipelines.getRun(user, teamId, request.params.id) };
    });
    api.get<Pipe>("/api/v1/runs/:id/log", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "pipelines:read", "pipelines");
      const log = await pipelines.logText(user, teamId, request.params.id);
      reply.type("text/plain; charset=utf-8");
      return log.text;
    });
    api.post<Pipe>("/api/v1/runs/:id/cancel", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "pipelines:run", "pipelines");
      return { run: await pipelines.cancel(user, teamId, request.params.id) };
    });

    // --------------------------------------------------------- deployments

    type Environment = { Params: { id: string } };
    type DeployedApp = { Params: { id: string; app: string } };
    api.get("/api/v1/environments", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "deployments:read", "deployments");
      return { environments: await deploys.list(user, teamId) };
    });
    api.get<Environment & { Querystring: { app?: string } }>(
      "/api/v1/environments/:id/deployments",
      limit,
      async (request, reply) => {
        const { user, teamId } = await caller(request, reply, "deployments:read", "deployments");
        return {
          deployments: await deploys.history(
            user,
            teamId,
            request.params.id,
            request.query.app ?? null,
          ),
        };
      },
    );
    api.get<Environment>("/api/v1/deployments/:id", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "deployments:read", "deployments");
      return { deployment: await deploys.detail(user, teamId, request.params.id) };
    });
    api.get<DeployedApp>("/api/v1/environments/:id/apps/:app", limit, async (request, reply) => {
      const { user, teamId } = await caller(request, reply, "deployments:read", "deployments");
      return {
        status: await deploys.appStatus(user, teamId, request.params.id, request.params.app, null),
      };
    });
    api.post<DeployedApp>(
      "/api/v1/environments/:id/apps/:app/actions",
      limit,
      async (request, reply) => {
        const { user, teamId } = await caller(request, reply, "deployments:write", "deployments");
        return {
          status: await deploys.appAction(
            user,
            teamId,
            request.params.id,
            request.params.app,
            appActionSchema.parse(request.body).action,
          ),
        };
      },
    );
  });
}
