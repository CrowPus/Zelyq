import type { Role, Team, TeamMember, TeamMembership, TeamStatus } from "@zelyq/core";
import { and, asc, eq, gt, ne, or } from "drizzle-orm";
import type { ZelyqDb } from "../client.js";
import { teamMembers, teamSlugRedirects, teams, users } from "../schema/sqlite.js";

/** What a team is to the rest of the server: never its private status reason. */
const teamColumns = {
  id: teams.id,
  name: teams.name,
  slug: teams.slug,
  createdAt: teams.createdAt,
  status: teams.status,
  statusMessage: teams.statusMessage,
};

function toTeam(row: { status: string } & Omit<Team, "status">): Team {
  return { ...row, status: row.status as TeamStatus };
}

/** One write transaction at a time per handle — see `pipelines.ts`. */
const writeQueues = new WeakMap<ZelyqDb, Promise<unknown>>();
function inTransaction<T>(db: ZelyqDb, work: (tx: ZelyqDb) => Promise<T>): Promise<T> {
  const previous = writeQueues.get(db) ?? Promise.resolve();
  const run = () => db.transaction((transaction) => work(transaction as unknown as ZelyqDb));
  const next = previous.then(run, run);
  writeQueues.set(
    db,
    next.catch(() => undefined),
  );
  return next;
}

export function teamRepository(db: ZelyqDb) {
  return {
    async create(input: { id: string; name: string; slug: string }): Promise<Team> {
      const now = new Date().toISOString();
      const row = { ...input, createdAt: now };
      await db.insert(teams).values({ ...row, lastActiveAt: now });
      return { ...row, status: "active", statusMessage: null };
    },

    /** The team's status, why, what its members are told, and when it was last active. */
    async stateOf(id: string): Promise<{
      status: TeamStatus;
      reason: string | null;
      message: string | null;
      changedAt: string | null;
      lastActiveAt: string | null;
    } | null> {
      const rows = await db
        .select({
          status: teams.status,
          reason: teams.statusReason,
          message: teams.statusMessage,
          changedAt: teams.statusChangedAt,
          lastActiveAt: teams.lastActiveAt,
        })
        .from(teams)
        .where(eq(teams.id, id))
        .limit(1);
      const row = rows[0];
      return row ? { ...row, status: row.status as TeamStatus } : null;
    },

    async setStatus(
      id: string,
      state: { status: TeamStatus; reason: string | null; message: string | null },
    ): Promise<void> {
      await db
        .update(teams)
        .set({
          status: state.status,
          statusReason: state.reason,
          statusMessage: state.message,
          statusChangedAt: new Date().toISOString(),
        })
        .where(eq(teams.id, id));
    },

    async touch(id: string, at: string): Promise<void> {
      await db.update(teams).set({ lastActiveAt: at }).where(eq(teams.id, id));
    },

    async findById(id: string): Promise<Team | null> {
      const rows = await db.select(teamColumns).from(teams).where(eq(teams.id, id)).limit(1);
      return rows[0] ? toTeam(rows[0]) : null;
    },

    /** Every team on the server, oldest first: for its administrator's plans page. */
    async listAll(): Promise<Team[]> {
      return (await db.select(teamColumns).from(teams).orderBy(asc(teams.createdAt))).map(toTeam);
    },

    /**
     * A page of every team, oldest first, after the team `after` (its id and
     * creation time): stable while teams are added, for the admin API.
     */
    async listPage(
      after: { id: string; createdAt: string } | null,
      limit: number,
    ): Promise<Team[]> {
      const rows = await db
        .select(teamColumns)
        .from(teams)
        .where(
          after
            ? or(
                gt(teams.createdAt, after.createdAt),
                and(eq(teams.createdAt, after.createdAt), gt(teams.id, after.id)),
              )
            : undefined,
        )
        .orderBy(asc(teams.createdAt), asc(teams.id))
        .limit(limit);
      return rows.map(toTeam);
    },

    async findBySlug(slug: string): Promise<Team | null> {
      const rows = await db.select(teamColumns).from(teams).where(eq(teams.slug, slug)).limit(1);
      return rows[0] ? toTeam(rows[0]) : null;
    },

    /** The team an earlier address of a team now points to. */
    async findByOldSlug(slug: string): Promise<Team | null> {
      const rows = await db
        .select(teamColumns)
        .from(teamSlugRedirects)
        .innerJoin(teams, eq(teams.id, teamSlugRedirects.teamId))
        .where(eq(teamSlugRedirects.slug, slug))
        .limit(1);
      return rows[0] ? toTeam(rows[0]) : null;
    },

    /**
     * A new name and/or address. The old address keeps pointing to the team; taking back one of
     * its own old addresses removes that pointer.
     */
    async rename(id: string, input: { name?: string; slug?: string }): Promise<void> {
      // One transaction: no moment where the old address belongs to nobody.
      await inTransaction(db, async (tx) => {
        const current = await tx.select({ slug: teams.slug }).from(teams).where(eq(teams.id, id));
        const before = current[0]?.slug;
        if (input.slug !== undefined && before && before !== input.slug) {
          // Taking back one of its own old addresses: that pointer goes.
          await tx
            .delete(teamSlugRedirects)
            .where(and(eq(teamSlugRedirects.slug, input.slug), eq(teamSlugRedirects.teamId, id)));
        }
        await tx
          .update(teams)
          .set({
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.slug !== undefined ? { slug: input.slug } : {}),
          })
          .where(eq(teams.id, id));
        if (input.slug !== undefined && before && before !== input.slug) {
          await tx
            .insert(teamSlugRedirects)
            .values({ slug: before, teamId: id, createdAt: new Date().toISOString() });
        }
      });
    },

    async addMember(teamId: string, userId: string, role: Role): Promise<void> {
      await db
        .insert(teamMembers)
        .values({ teamId, userId, role, joinedAt: new Date().toISOString() });
    },

    async updateMemberRole(teamId: string, userId: string, role: Role): Promise<void> {
      await db
        .update(teamMembers)
        .set({ role })
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    },

    async removeMember(teamId: string, userId: string): Promise<void> {
      await db
        .delete(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    },

    /** The caller's role in a team, or null when they are not a member. */
    async roleOf(teamId: string, userId: string): Promise<Role | null> {
      const rows = await db
        .select()
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
        .limit(1);
      return (rows[0]?.role as Role) ?? null;
    },

    async listForUser(userId: string): Promise<TeamMembership[]> {
      const rows = await db
        .select({
          id: teams.id,
          name: teams.name,
          slug: teams.slug,
          createdAt: teams.createdAt,
          status: teams.status,
          statusMessage: teams.statusMessage,
          role: teamMembers.role,
        })
        .from(teamMembers)
        .innerJoin(teams, eq(teams.id, teamMembers.teamId))
        .where(eq(teamMembers.userId, userId))
        .orderBy(asc(teams.createdAt));
      return rows.map((row) => ({
        ...row,
        status: row.status as TeamStatus,
        role: row.role as Role,
      }));
    },

    async listMembers(teamId: string): Promise<TeamMember[]> {
      const rows = await db
        .select({
          userId: users.id,
          teamId: teamMembers.teamId,
          email: users.email,
          name: users.name,
          role: teamMembers.role,
          joinedAt: teamMembers.joinedAt,
          lastSeenAt: users.lastSeenAt,
        })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        // A team's Ops engineer is a member so Zelyq's checks apply to it, but it is not a person.
        .where(and(eq(teamMembers.teamId, teamId), ne(users.kind, "service")))
        .orderBy(asc(teamMembers.joinedAt));
      return rows.map((row) => ({ ...row, role: row.role as Role }));
    },

    /** People only: a team whose only member left is its Ops engineer has no members. */
    async countMembers(teamId: string): Promise<number> {
      const rows = await db
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .where(and(eq(teamMembers.teamId, teamId), ne(users.kind, "service")));
      return rows.length;
    },

    /** Only called for a team with no members left; projects are removed first. */
    async remove(teamId: string): Promise<void> {
      await db.delete(teams).where(eq(teams.id, teamId));
    },

    /** Guards the last-owner case: a team must never be left without one. */
    async countOwners(teamId: string): Promise<number> {
      const rows = await db
        .select()
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.role, "owner")));
      return rows.length;
    },
  };
}

export type TeamRepository = ReturnType<typeof teamRepository>;
