import {
  addMemberSchema,
  createTeamSchema,
  newId,
  roleAtLeast,
  updateMemberSchema,
  updateSettingsSchema,
  updateTeamSchema,
  ZelyqError,
} from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { FastifyInstance } from "fastify";
import type { AccessControl } from "../services/access.js";
import type { EmailLinkService } from "../services/email-links.js";
import type { MailService } from "../services/mail.js";
import type { SettingsService } from "../services/settings.js";
import { ADDRESS_WORDS, addressProblem, freeAddress } from "../services/team-address.js";
import type { TeamKeys } from "../services/team-keys.js";
import type { UsageService } from "../services/usage.js";
import type { VaultService } from "../services/vault.js";
import { peekVault } from "../services/vault-peek.js";

/** A unique-address clash (someone took it a moment before) as the plain "taken" answer. */
function takenOr(error: unknown): unknown {
  const text = String((error as { message?: string; code?: string })?.message ?? error);
  const code = String((error as { code?: string })?.code ?? "");
  return /UNIQUE|unique|duplicate key/.test(text) || code === "23505" || code.includes("CONSTRAINT")
    ? ZelyqError.badRequest(ADDRESS_WORDS.taken)
    : error;
}

export function registerTeamRoutes(
  app: FastifyInstance,
  deps: {
    store: Store;
    access: AccessControl;
    links: EmailLinkService;
    keys: TeamKeys;
    settings: SettingsService;
    mail: MailService;
    vault: VaultService;
    /** What the team's plan allows; none: no limits. */
    limits?: Pick<UsageService, "check">;
  },
): void {
  const { store, access, links, keys, settings, mail, vault } = deps;

  app.get("/api/teams", async (request) => {
    const user = access.requireUser(request);
    return { teams: await store.teams.listForUser(user.id) };
  });

  app.post("/api/teams", async (request, reply) => {
    const user = access.requireUser(request);
    const input = createTeamSchema.parse(request.body);

    // The address they chose, or one made from the name.
    let slug: string;
    if (input.slug) {
      const problem = await addressProblem(store, input.slug);
      if (problem) throw ZelyqError.badRequest(ADDRESS_WORDS[problem]);
      slug = input.slug;
    } else {
      slug = await freeAddress(store, input.name);
    }

    const team = await store.teams
      .create({ id: newId("team"), name: input.name.trim(), slug })
      .catch((error: unknown) => {
        throw takenOr(error);
      });
    await store.teams.addMember(team.id, user.id, "owner");
    access.activity?.record("team.created", {
      userId: user.id,
      teamId: team.id,
      detail: { via: "app" },
    });

    reply.status(201);
    return { team: { ...team, role: "owner" as const } };
  });

  /** Whether an address is free (for this team, when it already has one), with a suggestion. */
  app.get<{ Querystring: { slug?: string; name?: string; team?: string } }>(
    "/api/teams/address",
    async (request) => {
      access.requireUser(request);
      const slug = (request.query.slug ?? "").trim().toLowerCase().slice(0, 48);
      const name = (request.query.name ?? "").slice(0, 80);
      const problem = slug ? await addressProblem(store, slug, request.query.team) : null;
      return {
        slug,
        available: Boolean(slug) && !problem,
        problem: problem ? ADDRESS_WORDS[problem] : null,
        suggestion: name || slug ? await freeAddress(store, name || slug) : null,
      };
    },
  );

  /** A new name or address (admins). The old address keeps opening the team. */
  app.patch<{ Params: { id: string } }>("/api/teams/:id", async (request) => {
    const user = access.requireUser(request);
    const teamId = request.params.id;
    await access.requireTeamRole(user, teamId, "admin");
    const input = updateTeamSchema.parse(request.body);
    const team = await store.teams.findById(teamId);
    if (!team) throw ZelyqError.notFound("Team", teamId);
    if (input.slug !== undefined && input.slug !== team.slug) {
      const problem = await addressProblem(store, input.slug, teamId);
      if (problem) throw ZelyqError.badRequest(ADDRESS_WORDS[problem]);
    }
    const changes = {
      ...(input.name !== undefined && input.name !== team.name ? { name: input.name } : {}),
      ...(input.slug !== undefined && input.slug !== team.slug ? { slug: input.slug } : {}),
    };
    if (Object.keys(changes).length > 0) {
      await store.teams.rename(teamId, changes).catch((error: unknown) => {
        throw takenOr(error);
      });
      await access.recordChange(user, {
        teamId,
        action: "team.settings_changed",
        detail: {
          fields: Object.keys(changes).map((key) => (key === "slug" ? "address" : key)),
          ...(changes.slug ? { from: team.slug, to: changes.slug } : {}),
        },
      });
    }
    const membership = (await store.teams.listForUser(user.id)).find((one) => one.id === teamId);
    return { team: membership };
  });

  /** An old address of one of my teams: where it is now (else not found, as for any address). */
  app.get<{ Params: { slug: string } }>("/api/teams/moved/:slug", async (request) => {
    const user = access.requireUser(request);
    const slug = request.params.slug.toLowerCase();
    // Its old address, or (renamed a moment ago, my list not yet fresh) its address now.
    const team = (await store.teams.findByOldSlug(slug)) ?? (await store.teams.findBySlug(slug));
    const mine = team
      ? (await store.teams.listForUser(user.id)).find((one) => one.id === team.id)
      : null;
    if (!mine) throw ZelyqError.notFound("Team", request.params.slug);
    return { id: mine.id, slug: mine.slug };
  });

  app.get<{ Params: { id: string } }>("/api/teams/:id/members", async (request) => {
    const user = access.requireUser(request);
    // Any member may see who else is on the team.
    await access.requireTeamRole(user, request.params.id, "viewer");
    return { members: await store.teams.listMembers(request.params.id) };
  });

  /**
   * Seeing a full history of who did what is more sensitive than ordinary
   * edit access — gated the same way `settings.ts` gates its own read.
   */
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/teams/:id/audit-log",
    async (request) => {
      const user = access.requireUser(request);
      await access.requireTeamRole(user, request.params.id, "admin");
      const limit = request.query.limit ? Number.parseInt(request.query.limit, 10) : undefined;
      return { entries: await store.auditLog.listForTeam(request.params.id, limit) };
    },
  );

  /**
   * Adds someone by email. An existing account joins straight away. Someone
   * with no account gets an invitation email, but only when email links are
   * turned on (Settings → Email): on a computer nobody else can reach, a link
   * would lead nowhere, so then the person registers first and is added after.
   */
  app.post<{ Params: { id: string } }>(
    "/api/teams/:id/members",
    // Each add or invite can send an email: capped, so no admin can flood an inbox.
    { config: { rateLimit: { max: 30, timeWindow: "15 minutes" } } },
    async (request, reply) => {
      const user = access.requireUser(request);
      const teamId = request.params.id;
      const actorRole = await access.requireTeamRole(user, teamId, "admin");
      const input = addMemberSchema.parse(request.body);

      if (!roleAtLeast(actorRole, input.role)) {
        throw new ZelyqError("forbidden", `You cannot grant a role above your own (${actorRole}).`);
      }
      await deps.limits?.check(teamId, "members");

      const invitee = await store.users.findByEmail(input.email);
      // A team's Ops engineer is managed on the Ops page, never as a member.
      if (invitee?.kind === "service") {
        throw new ZelyqError("not_found", `No account for ${input.email}.`);
      }
      if (!invitee) {
        const state = await links.availability(request.params.id);
        if (!state.available) {
          throw new ZelyqError(
            "not_found",
            `No account for ${input.email}. They need to register first, then you can add them.`,
            { invitations: false },
          );
        }
        await links.invite(user, teamId, input.email, input.role);
        await access.recordChange(user, {
          teamId,
          action: "team.member_invited",
          detail: { email: input.email.trim().toLowerCase(), role: input.role },
        });
        reply.status(202);
        return {
          members: await store.teams.listMembers(teamId),
          invited: input.email.trim().toLowerCase(),
        };
      }

      if (await store.teams.roleOf(teamId, invitee.id)) {
        throw new ZelyqError("conflict", `${input.email} is already a member of this team.`);
      }

      await store.teams.addMember(teamId, invitee.id, input.role);
      await access.recordChange(user, {
        teamId,
        action: "team.member_added",
        detail: { email: input.email, memberId: invitee.id, role: input.role },
      });
      const { passwordHash: _hash, kind: _kind, ...member } = invitee;
      await links.notifyAdded(user, teamId, member, input.role);
      reply.status(201);
      return { members: await store.teams.listMembers(teamId) };
    },
  );

  /**
   * The team's own settings: how its apps are built, Studio, voice and Ops.
   * Any member may look; a team admin changes them. Unset: the server's default.
   */
  app.get<{ Params: { id: string } }>("/api/teams/:id/settings", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.id, "viewer");
    return settings.describeForTeam(request.params.id);
  });
  app.put<{ Params: { id: string } }>("/api/teams/:id/settings", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.id, "admin");
    const changes = updateSettingsSchema.parse(request.body);
    await settings.updateForTeam(request.params.id, changes);
    await access.recordChange(user, {
      teamId: request.params.id,
      action: "team.settings_changed",
      detail: { fields: Object.keys(changes) },
    });
    return settings.describeForTeam(request.params.id);
  });

  /**
   * The team's own mail server (Team settings → Email): its invitations and Ops's
   * messages go out through it. Any member may see it (never the password); a team
   * admin sets it, tests it or removes it.
   */
  app.get<{ Params: { id: string } }>("/api/teams/:id/mail", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.id, "viewer");
    return { mail: await settings.teamMailView(request.params.id) };
  });
  app.put<{ Params: { id: string } }>("/api/teams/:id/mail", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.id, "admin");
    const host = (request.body as { host?: unknown } | null)?.host;
    const refused = typeof host === "string" ? await mail.refusedTeamHost(host.trim()) : null;
    if (refused)
      throw ZelyqError.badRequest(`That mail server can't be used: ${refused.replace(/\.$/, "")}.`);
    // The password from the team's Vault: the person must be allowed to use that secret.
    const fromVault = (request.body as { passwordVault?: unknown } | null)?.passwordVault;
    if (typeof fromVault === "string" && fromVault) {
      await vault.requireUse(user, { kind: "team", teamId: request.params.id }, fromVault);
      const value = await peekVault(async () =>
        (await vault.resolve(request.params.id, [fromVault])).get(fromVault),
      );
      if (!value?.trim()) throw ZelyqError.badRequest(`${fromVault} is empty in the team's Vault.`);
    }
    await settings.setTeamMail(request.params.id, request.body);
    await access.recordChange(user, {
      teamId: request.params.id,
      action: "team.settings_changed",
      detail: { fields: ["email"] },
    });
    return { mail: await settings.teamMailView(request.params.id) };
  });
  app.delete<{ Params: { id: string } }>("/api/teams/:id/mail", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.id, "admin");
    await settings.clearTeamMail(request.params.id);
    await access.recordChange(user, {
      teamId: request.params.id,
      action: "team.settings_changed",
      detail: { fields: ["email"], removed: true },
    });
    return { mail: null };
  });
  app.post<{ Params: { id: string } }>("/api/teams/:id/mail/test", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.id, "admin");
    if (!(await settings.teamMail(request.params.id))) {
      throw ZelyqError.badRequest("Save the team's mail server first, then send a test.");
    }
    await mail.test(user.email, request.params.id);
    return { ok: true, to: user.email };
  });

  /** The team's own AI keys: which it has, and where each provider's key comes from. */
  app.get<{ Params: { id: string } }>("/api/teams/:id/ai-keys", async (request) =>
    keys.status(access.requireUser(request), request.params.id),
  );
  app.put<{ Params: { id: string; provider: string } }>(
    "/api/teams/:id/ai-keys/:provider",
    async (request) => {
      const user = access.requireUser(request);
      const { key } = (request.body ?? {}) as { key?: unknown };
      if (typeof key !== "string") throw ZelyqError.badRequest("Paste the key.");
      await keys.set(user, request.params.id, request.params.provider, key);
      return keys.status(user, request.params.id);
    },
  );
  /** The team's key for a provider from a secret already in its Vault, by name. */
  app.put<{ Params: { id: string; provider: string } }>(
    "/api/teams/:id/ai-keys/:provider/vault",
    async (request) => {
      const user = access.requireUser(request);
      const { vaultName } = (request.body ?? {}) as { vaultName?: unknown };
      if (typeof vaultName !== "string" || !vaultName.trim()) {
        throw ZelyqError.badRequest("Choose the secret that holds the key.");
      }
      await keys.useVault(user, request.params.id, request.params.provider, vaultName.trim());
      return keys.status(user, request.params.id);
    },
  );
  app.delete<{ Params: { id: string; provider: string } }>(
    "/api/teams/:id/ai-keys/:provider",
    async (request) => {
      const user = access.requireUser(request);
      await keys.remove(user, request.params.id, request.params.provider);
      return keys.status(user, request.params.id);
    },
  );

  /** Invitations still waiting, and whether this instance can send them at all. */
  app.get<{ Params: { id: string } }>("/api/teams/:id/invites", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.id, "admin");
    const state = await links.availability(request.params.id);
    return {
      canInvite: state.available,
      ...(state.missing ? { missing: state.missing } : {}),
      invites: await links.pendingInvites(request.params.id),
    };
  });

  app.delete<{ Params: { id: string; inviteId: string } }>(
    "/api/teams/:id/invites/:inviteId",
    async (request, reply) => {
      const user = access.requireUser(request);
      const { id: teamId, inviteId } = request.params;
      await access.requireTeamRole(user, teamId, "admin");
      const invite = (await links.pendingInvites(teamId)).find((row) => row.id === inviteId);
      if (!(await links.withdraw(teamId, inviteId)))
        throw ZelyqError.notFound("Invitation", inviteId);
      await access.recordChange(user, {
        teamId,
        action: "team.invite_withdrawn",
        detail: { email: invite?.email ?? inviteId },
      });
      reply.status(204);
    },
  );

  app.patch<{ Params: { id: string; userId: string } }>(
    "/api/teams/:id/members/:userId",
    async (request) => {
      const user = access.requireUser(request);
      const { id: teamId, userId } = request.params;
      const actorRole = await access.requireTeamRole(user, teamId, "admin");
      const input = updateMemberSchema.parse(request.body);

      const targetRole = await store.teams.roleOf(teamId, userId);
      if (!targetRole || (await store.users.isService(userId))) {
        throw ZelyqError.notFound("Member", userId);
      }

      if (!roleAtLeast(actorRole, input.role)) {
        throw new ZelyqError("forbidden", `You cannot grant a role above your own (${actorRole}).`);
      }
      if (!roleAtLeast(actorRole, targetRole)) {
        throw new ZelyqError("forbidden", "You cannot change the role of someone above you.");
      }

      // Demoting the last owner would leave the team unadministrable.
      if (targetRole === "owner" && input.role !== "owner") {
        if ((await store.teams.countOwners(teamId)) <= 1) {
          throw new ZelyqError(
            "conflict",
            "This is the last owner. Promote someone else to owner first.",
          );
        }
      }

      await store.teams.updateMemberRole(teamId, userId, input.role);
      const target = await store.users.findById(userId);
      await access.recordChange(user, {
        teamId,
        action: "team.member_role_changed",
        detail: { email: target?.email ?? userId, from: targetRole, to: input.role },
      });
      return { members: await store.teams.listMembers(teamId) };
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    "/api/teams/:id/members/:userId",
    async (request, reply) => {
      const user = access.requireUser(request);
      const { id: teamId, userId } = request.params;

      // Leaving is always allowed; removing someone else needs admin.
      const isSelf = userId === user.id;
      const actorRole = await access.requireTeamRole(user, teamId, isSelf ? "viewer" : "admin");

      const targetRole = await store.teams.roleOf(teamId, userId);
      if (!targetRole || (await store.users.isService(userId))) {
        throw ZelyqError.notFound("Member", userId);
      }

      if (!isSelf && !roleAtLeast(actorRole, targetRole)) {
        throw new ZelyqError("forbidden", "You cannot remove someone above you.");
      }
      if (targetRole === "owner" && (await store.teams.countOwners(teamId)) <= 1) {
        throw new ZelyqError(
          "conflict",
          "This is the last owner. Promote someone else to owner first.",
        );
      }

      const target = await store.users.findById(userId);
      await store.teams.removeMember(teamId, userId);
      await access.recordChange(user, {
        teamId,
        action: "team.member_removed",
        detail: { email: target?.email ?? userId, memberId: userId, self: isSelf },
      });
      reply.status(204);
    },
  );
}
