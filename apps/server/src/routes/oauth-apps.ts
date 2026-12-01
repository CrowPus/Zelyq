import { oauthConsentSchema, oauthDecisionSchema } from "@zelyq/core";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { AccessControl } from "../services/access.js";
import { AppOAuthError, type OAuthAppService } from "../services/oauth-apps.js";

const visibilityBody = z.object({ visibility: z.enum(["private", "public"]) }).strict();

/**
 * Outside tools that connect to Zelyq with OAuth (docs/oauth-apps.md):
 * - a team's admins register them (`/api/teams/:teamId/oauth-apps`);
 * - a person says yes or no on Zelyq's own page (`/oauth/authorize`, which
 *   asks `/api/oauth/authorize`);
 * - the tool trades the code for tokens (`POST /oauth/token`) and can end
 *   them (`POST /oauth/revoke`);
 * - people see and end what they allowed (account and team pages).
 */
export function registerOAuthAppRoutes(
  app: FastifyInstance,
  deps: { apps: OAuthAppService; access: AccessControl },
): void {
  const { apps, access } = deps;
  type Team = { Params: { teamId: string } };
  type One = { Params: { teamId: string; appId: string } };

  // ------------------------------------------------------------ registering

  app.get<Team>("/api/teams/:teamId/oauth-apps", async (request) => ({
    apps: await apps.list(access.requireUser(request), request.params.teamId),
  }));
  app.post<Team>("/api/teams/:teamId/oauth-apps", async (request, reply) => {
    reply.code(201);
    return await apps.create(
      access.requireUser(request),
      request.params.teamId,
      request.body as never,
    );
  });
  app.patch<One>("/api/teams/:teamId/oauth-apps/:appId", async (request) =>
    apps.update(
      access.requireUser(request),
      request.params.teamId,
      request.params.appId,
      request.body as never,
    ),
  );
  app.delete<One>("/api/teams/:teamId/oauth-apps/:appId", async (request, reply) => {
    await apps.remove(access.requireUser(request), request.params.teamId, request.params.appId);
    reply.code(204);
  });
  app.post<One>("/api/teams/:teamId/oauth-apps/:appId/secret", async (request) =>
    apps.resetSecret(access.requireUser(request), request.params.teamId, request.params.appId),
  );
  app.post<One>("/api/teams/:teamId/oauth-apps/:appId/events-secret", async (request) =>
    apps.resetEventsSecret(
      access.requireUser(request),
      request.params.teamId,
      request.params.appId,
    ),
  );
  app.post<One>(
    "/api/teams/:teamId/oauth-apps/:appId/verify",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request) => ({
      app: await apps.verify(
        access.requireUser(request),
        request.params.teamId,
        request.params.appId,
      ),
    }),
  );
  app.put<One>("/api/teams/:teamId/oauth-apps/:appId/visibility", async (request) => ({
    app: await apps.setVisibility(
      access.requireUser(request),
      request.params.teamId,
      request.params.appId,
      visibilityBody.parse(request.body).visibility,
    ),
  }));
  app.get<One>("/api/teams/:teamId/oauth-apps/:appId/deliveries", async (request) => ({
    deliveries: await apps.deliveries(
      access.requireUser(request),
      request.params.teamId,
      request.params.appId,
    ),
  }));
  app.post<One>(
    "/api/teams/:teamId/oauth-apps/:appId/test-event",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request) => {
      const user = access.requireUser(request);
      await apps.sendTest(user, request.params.teamId, request.params.appId);
      return {
        deliveries: await apps.deliveries(user, request.params.teamId, request.params.appId),
      };
    },
  );

  // --------------------------------------------------------- connected apps

  app.get("/api/account/connected-apps", async (request) => ({
    connections: await apps.connectedForUser(access.requireUser(request)),
  }));
  app.delete<{ Params: { id: string } }>(
    "/api/account/connected-apps/:id",
    async (request, reply) => {
      await apps.disconnect(access.requireUser(request), request.params.id);
      reply.code(204);
    },
  );
  app.get<Team>("/api/teams/:teamId/connected-apps", async (request) => ({
    connections: await apps.connectedForTeam(access.requireUser(request), request.params.teamId),
  }));
  app.delete<{ Params: { teamId: string; id: string } }>(
    "/api/teams/:teamId/connected-apps/:id",
    async (request, reply) => {
      await apps.disconnect(access.requireUser(request), request.params.id, request.params.teamId);
      reply.code(204);
    },
  );

  // ---------------------------------------------------------- the yes or no

  app.get<{ Querystring: Record<string, string> }>("/api/oauth/authorize", async (request) =>
    apps.consentView(access.requireUser(request), oauthConsentSchema.parse(request.query ?? {})),
  );
  app.post(
    "/api/oauth/authorize",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request) =>
      apps.decide(access.requireUser(request), oauthDecisionSchema.parse(request.body)),
  );

  // ------------------------------------------------------- the tool's calls

  const oauthError = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof AppOAuthError)) throw error;
    reply.code(error.status).header("cache-control", "no-store");
    if (error.status === 401) reply.header("www-authenticate", 'Basic realm="zelyq"');
    return { error: error.code, error_description: error.message };
  };
  const fields = (body: unknown): Record<string, string> =>
    Object.fromEntries(
      Object.entries((body ?? {}) as Record<string, unknown>)
        .filter(([, value]) => typeof value === "string" || typeof value === "number")
        .map(([key, value]) => [key, String(value)]),
    );

  // The standard sends form fields; JSON is read too. A scope of their own reads them.
  void app.register(async (forms) => {
    forms.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: 64 * 1024 },
      (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))),
    );
    forms.post(
      "/oauth/token",
      { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
      async (request, reply) => {
        try {
          const tokens = await apps.token(fields(request.body), request.headers.authorization);
          reply.header("cache-control", "no-store").header("pragma", "no-cache");
          return tokens;
        } catch (error) {
          return oauthError(reply, error);
        }
      },
    );
    forms.post(
      "/oauth/revoke",
      { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
      async (request, reply) => {
        try {
          await apps.revoke(fields(request.body), request.headers.authorization);
          reply.code(200).header("cache-control", "no-store");
          return {};
        } catch (error) {
          return oauthError(reply, error);
        }
      },
    );
  });
}
