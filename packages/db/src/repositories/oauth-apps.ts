import { and, asc, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import type { ZelyqDb } from "../client.js";
import {
  oauthAppAuthorizations,
  oauthAppDeliveries,
  oauthApps,
  oauthAppTokens,
} from "../schema/sqlite.js";

export type OauthAppRow = typeof oauthApps.$inferSelect;
export type OauthAppAuthorizationRow = typeof oauthAppAuthorizations.$inferSelect;
export type OauthAppTokenRow = typeof oauthAppTokens.$inferSelect;
export type OauthAppDeliveryRow = typeof oauthAppDeliveries.$inferSelect;

/**
 * Outside tools registered with Zelyq, the yes people gave them, their tokens
 * and the events sent to them. Rows only: every rule lives in the server's
 * `OAuthAppService`.
 */
export function oauthAppRepository(db: ZelyqDb) {
  return {
    async create(row: OauthAppRow): Promise<OauthAppRow> {
      await db.insert(oauthApps).values(row);
      return row;
    },
    async findById(id: string): Promise<OauthAppRow | null> {
      const rows = await db.select().from(oauthApps).where(eq(oauthApps.id, id)).limit(1);
      return rows[0] ?? null;
    },
    async findByClientId(clientId: string): Promise<OauthAppRow | null> {
      const rows = await db
        .select()
        .from(oauthApps)
        .where(eq(oauthApps.clientId, clientId))
        .limit(1);
      return rows[0] ?? null;
    },
    async listForTeam(teamId: string): Promise<OauthAppRow[]> {
      return await db
        .select()
        .from(oauthApps)
        .where(eq(oauthApps.teamId, teamId))
        .orderBy(asc(oauthApps.createdAt));
    },
    async findMany(ids: string[]): Promise<OauthAppRow[]> {
      if (ids.length === 0) return [];
      return await db.select().from(oauthApps).where(inArray(oauthApps.id, ids));
    },
    async update(
      id: string,
      patch: Partial<Omit<OauthAppRow, "id" | "teamId" | "clientId" | "createdAt">>,
    ): Promise<void> {
      await db.update(oauthApps).set(patch).where(eq(oauthApps.id, id));
    },
    async remove(id: string): Promise<void> {
      await db.delete(oauthApps).where(eq(oauthApps.id, id));
    },

    authorizations: {
      async find(
        appId: string,
        userId: string,
        teamId: string,
      ): Promise<OauthAppAuthorizationRow | null> {
        const rows = await db
          .select()
          .from(oauthAppAuthorizations)
          .where(
            and(
              eq(oauthAppAuthorizations.appId, appId),
              eq(oauthAppAuthorizations.userId, userId),
              eq(oauthAppAuthorizations.teamId, teamId),
            ),
          )
          .limit(1);
        return rows[0] ?? null;
      },
      async findById(id: string): Promise<OauthAppAuthorizationRow | null> {
        const rows = await db
          .select()
          .from(oauthAppAuthorizations)
          .where(eq(oauthAppAuthorizations.id, id))
          .limit(1);
        return rows[0] ?? null;
      },
      async create(row: OauthAppAuthorizationRow): Promise<OauthAppAuthorizationRow> {
        await db.insert(oauthAppAuthorizations).values(row);
        return row;
      },
      async setScopes(id: string, scopes: string): Promise<void> {
        await db
          .update(oauthAppAuthorizations)
          .set({ scopes })
          .where(eq(oauthAppAuthorizations.id, id));
      },
      async touch(id: string, at: string): Promise<void> {
        await db
          .update(oauthAppAuthorizations)
          .set({ lastUsedAt: at })
          .where(eq(oauthAppAuthorizations.id, id));
      },
      async listForUser(userId: string): Promise<OauthAppAuthorizationRow[]> {
        return await db
          .select()
          .from(oauthAppAuthorizations)
          .where(eq(oauthAppAuthorizations.userId, userId))
          .orderBy(desc(oauthAppAuthorizations.createdAt));
      },
      async listForTeam(teamId: string): Promise<OauthAppAuthorizationRow[]> {
        return await db
          .select()
          .from(oauthAppAuthorizations)
          .where(eq(oauthAppAuthorizations.teamId, teamId))
          .orderBy(desc(oauthAppAuthorizations.createdAt));
      },
      async listForApp(appId: string): Promise<OauthAppAuthorizationRow[]> {
        return await db
          .select()
          .from(oauthAppAuthorizations)
          .where(eq(oauthAppAuthorizations.appId, appId));
      },
      /** Ends it: its tokens go with it. */
      async remove(id: string): Promise<void> {
        await db.delete(oauthAppAuthorizations).where(eq(oauthAppAuthorizations.id, id));
      },
      /** Every yes given to this app except on its own team (it was made private again). */
      async removeOutsideTeam(appId: string, teamId: string): Promise<void> {
        const rows = await db
          .select({ id: oauthAppAuthorizations.id, teamId: oauthAppAuthorizations.teamId })
          .from(oauthAppAuthorizations)
          .where(eq(oauthAppAuthorizations.appId, appId));
        const outside = rows.filter((row) => row.teamId !== teamId).map((row) => row.id);
        if (outside.length) {
          await db
            .delete(oauthAppAuthorizations)
            .where(inArray(oauthAppAuthorizations.id, outside));
        }
      },
    },

    tokens: {
      async create(row: OauthAppTokenRow): Promise<OauthAppTokenRow> {
        await db.insert(oauthAppTokens).values(row);
        return row;
      },
      async find(tokenHash: string, kind: string): Promise<OauthAppTokenRow | null> {
        const rows = await db
          .select()
          .from(oauthAppTokens)
          .where(and(eq(oauthAppTokens.tokenHash, tokenHash), eq(oauthAppTokens.kind, kind)))
          .limit(1);
        return rows[0] ?? null;
      },
      async findAny(tokenHash: string): Promise<OauthAppTokenRow | null> {
        const rows = await db
          .select()
          .from(oauthAppTokens)
          .where(eq(oauthAppTokens.tokenHash, tokenHash))
          .limit(1);
        return rows[0] ?? null;
      },
      /** Marks a code or refresh token used exactly once: a second use gets false. */
      async use(id: string, now: string): Promise<boolean> {
        const updated = await db
          .update(oauthAppTokens)
          .set({ usedAt: now })
          .where(and(eq(oauthAppTokens.id, id), isNull(oauthAppTokens.usedAt)))
          .returning({ id: oauthAppTokens.id });
        return updated.length > 0;
      },
      async removeFamily(familyId: string): Promise<void> {
        await db.delete(oauthAppTokens).where(eq(oauthAppTokens.familyId, familyId));
      },
      async removeForAuthorization(authorizationId: string): Promise<void> {
        await db.delete(oauthAppTokens).where(eq(oauthAppTokens.authorizationId, authorizationId));
      },
      async removeExpired(before: string): Promise<void> {
        await db.delete(oauthAppTokens).where(lte(oauthAppTokens.expiresAt, before));
      },
    },

    deliveries: {
      async add(row: OauthAppDeliveryRow): Promise<void> {
        await db.insert(oauthAppDeliveries).values(row);
      },
      async due(now: string, limit: number): Promise<OauthAppDeliveryRow[]> {
        return await db
          .select()
          .from(oauthAppDeliveries)
          .where(
            and(
              eq(oauthAppDeliveries.status, "pending"),
              lte(oauthAppDeliveries.nextAttemptAt, now),
            ),
          )
          .orderBy(asc(oauthAppDeliveries.nextAttemptAt))
          .limit(limit);
      },
      async listForApp(appId: string, limit: number): Promise<OauthAppDeliveryRow[]> {
        return await db
          .select()
          .from(oauthAppDeliveries)
          .where(eq(oauthAppDeliveries.appId, appId))
          .orderBy(desc(oauthAppDeliveries.createdAt))
          .limit(limit);
      },
      async delivered(id: string, at: string, attempts: number): Promise<void> {
        await db
          .update(oauthAppDeliveries)
          .set({ status: "delivered", deliveredAt: at, attempts, lastError: null })
          .where(eq(oauthAppDeliveries.id, id));
      },
      async retryLater(
        id: string,
        patch: { attempts: number; nextAttemptAt: string; lastError: string; failed: boolean },
      ): Promise<void> {
        await db
          .update(oauthAppDeliveries)
          .set({
            attempts: patch.attempts,
            nextAttemptAt: patch.nextAttemptAt,
            lastError: patch.lastError,
            status: patch.failed ? "failed" : "pending",
          })
          .where(eq(oauthAppDeliveries.id, id));
      },
      async forgetBefore(before: string): Promise<void> {
        await db.delete(oauthAppDeliveries).where(lte(oauthAppDeliveries.createdAt, before));
      },
    },
  };
}
