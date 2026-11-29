import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AccessControl } from "../services/access.js";
import type { ConnectorService } from "../services/connectors/index.js";

/**
 * Team settings → Integrations, for the services in the connector framework
 * (Linear, Jira, Sentry, Cloudflare, …). Any member sees what is connected;
 * team admins connect (Connect button or a pasted key) and disconnect.
 * Nothing here ever returns a token.
 */
export function registerConnectorRoutes(
  app: FastifyInstance,
  deps: { connectors: ConnectorService; access: AccessControl },
): void {
  const { access, connectors } = deps;
  const service = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);

  /** Server admin → Integrations: every service and whether its Connect button is set up here. */
  app.get("/api/admin/connectors", async (request) => {
    access.requireInstanceAdmin(request);
    return { connectors: connectors.setup() };
  });

  app.get<{ Params: { teamId: string } }>("/api/teams/:teamId/services", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.teamId, "viewer");
    return { services: await connectors.cards(request.params.teamId, user) };
  });

  app.post<{ Params: { teamId: string; service: string } }>(
    "/api/teams/:teamId/services/:service/connect",
    async (request) => {
      const user = access.requireUser(request);
      await access.requireTeamRole(user, request.params.teamId, "admin");
      return connectors.beginOAuth(
        user,
        request.params.teamId,
        service.parse(request.params.service),
      );
    },
  );

  app.post<{ Params: { teamId: string; service: string } }>(
    "/api/teams/:teamId/services/:service/key",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request) => {
      const user = access.requireUser(request);
      const { teamId } = request.params;
      await access.requireTeamRole(user, teamId, "admin");
      const id = service.parse(request.params.service);
      const input = z
        .object({
          key: z.string().min(1).max(4000),
          fields: z.record(z.string(), z.string().max(300)).default({}),
        })
        .parse(request.body);
      const { account } = await connectors.connectKey(user, teamId, id, input.key, input.fields);
      await access.recordChange(user, {
        teamId,
        action: "team.service_connected",
        detail: { service: id, how: "key", account },
      });
      return { services: await connectors.cards(teamId, user) };
    },
  );

  app.delete<{ Params: { teamId: string; service: string } }>(
    "/api/teams/:teamId/services/:service",
    async (request) => {
      const user = access.requireUser(request);
      const { teamId } = request.params;
      await access.requireTeamRole(user, teamId, "admin");
      const id = service.parse(request.params.service);
      await connectors.disconnect(user, teamId, id);
      await access.recordChange(user, {
        teamId,
        action: "team.service_disconnected",
        detail: { service: id },
      });
      return { services: await connectors.cards(teamId, user) };
    },
  );

  /** Yes or no to a held connect (the account it reached is on the card). */
  app.post<{ Params: { teamId: string; service: string } }>(
    "/api/teams/:teamId/services/:service/confirm",
    async (request) => {
      const user = access.requireUser(request);
      const { teamId } = request.params;
      await access.requireTeamRole(user, teamId, "admin");
      const id = service.parse(request.params.service);
      const { accept } = z.object({ accept: z.boolean() }).parse(request.body);
      const done = await connectors.confirm(user, teamId, id, accept);
      if (done) {
        await access.recordChange(user, {
          teamId,
          action: "team.service_connected",
          detail: { service: id, how: "oauth", account: done.account },
        });
      }
      return { services: await connectors.cards(teamId, user) };
    },
  );

  /** Where the service sends the person back. The admin role is checked again here. */
  app.get<{ Params: { service: string }; Querystring: Record<string, string> }>(
    "/api/integrations/connectors/:service/callback",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = access.requireUser(request);
      const id = service.safeParse(request.params.service);
      const query = Object.fromEntries(
        Object.entries(request.query ?? {}).filter(([, v]) => typeof v === "string"),
      ) as Record<string, string>;
      const startedFrom = id.success ? connectors.pendingTeam(user, id.data, query.state) : null;
      const back = (teamId: string | null, result: string) =>
        reply.redirect(
          teamId
            ? `/teams/${encodeURIComponent(teamId)}/settings?service=${encodeURIComponent(id.success ? id.data : "")}&result=${result}#integrations`
            : `/?service-result=${result}`,
        );
      if (!id.success || query.error || !query.code) return back(startedFrom, "error");
      try {
        if (startedFrom) await access.requireTeamRole(user, startedFrom, "admin");
        const { teamId, account, confirm } = await connectors.completeOAuth(user, id.data, query);
        // Not tied to the person by a state: kept only once they say it is their account.
        if (confirm) return back(teamId, "confirm");
        await access.recordChange(user, {
          teamId,
          action: "team.service_connected",
          detail: { service: id.data, how: "oauth", account },
        });
        return back(teamId, "connected");
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : "";
        return back(startedFrom, /expired|not started here/.test(message) ? "expired" : "error");
      }
    },
  );
}
