import type { FastifyInstance } from "fastify";
import type { AccessControl } from "../services/access.js";
import type { SettingsService } from "../services/settings.js";
import { peekVault } from "../services/vault-peek.js";

/**
 * Whether a team can use each AI feature that has no list of its own to say so (Build and Studio
 * already know from their provider lists): Ops, talking with Ops, and voice input. A page asks
 * before anyone tries, and shows the AI keys notice instead of letting them run into the error.
 * The answer comes from the same lookups the features themselves make: the team's own key, or
 * the server's only where the team may use it. Never a key, only yes or no and which provider.
 */
export function registerAiReadinessRoutes(
  app: FastifyInstance,
  deps: { settings: SettingsService; access: AccessControl },
): void {
  const { settings, access } = deps;

  app.get<{ Params: { id: string } }>("/api/teams/:id/ai-readiness", async (request) => {
    const user = access.requireUser(request);
    const teamId = request.params.id;
    await access.requireTeamRole(user, teamId, "viewer");
    // Looking is not using: no key's "last used" moves.
    return peekVault(() =>
      settings.forTeam(teamId, async () => {
        const has = async (key: Promise<string>) => Boolean((await key).trim());
        const opsProvider =
          (await settings.value("opsProvider")).trim() || (await settings.value("provider"));
        const voiceProvider = await settings.value("speechProvider");
        return {
          // As Ops itself decides: a key, or a self-hosted endpoint that needs none for a team
          // that may use the server's settings.
          ops: {
            ready:
              (await has(settings.apiKeyFor(opsProvider, teamId))) ||
              (opsProvider === "custom" &&
                (await settings.serverKeysFor(teamId)) &&
                Boolean((await settings.value("modelBaseUrl")).trim())),
            provider: opsProvider,
          },
          talk: { ready: await has(settings.apiKeyFor("google", teamId)), provider: "google" },
          voice: {
            ready: await has(settings.speechApiKeyFor(voiceProvider, teamId)),
            provider: voiceProvider,
          },
        };
      }),
    );
  });
}
