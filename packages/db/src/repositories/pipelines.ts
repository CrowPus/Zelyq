import { newId } from "@zelyq/core";
import { and, asc, desc, eq, gt, inArray, isNull, lt, max, sql } from "drizzle-orm";
import type { ZelyqDb } from "../client.js";
import {
  pipelineApprovals as approvals,
  pipelineArtifacts as artifacts,
  pipelineFavorites as favorites,
  teamSshKeys as keys,
  pipelineLogs as logs,
  pipelines,
  pipelineVersions,
  pipelinePlugins as plugins,
  runners,
  pipelineRuns as runs,
  pipelineSteps as steps,
  pipelineStoreBuilds as storeBuilds,
  pipelineTriggers as triggers,
} from "../schema/sqlite.js";

export type TeamSshKeyRow = typeof keys.$inferSelect;
export type RunnerRow = typeof runners.$inferSelect;
export type PipelineRow = typeof pipelines.$inferSelect;
export type PipelineVersionRow = typeof pipelineVersions.$inferSelect;
export type PipelineRunRow = typeof runs.$inferSelect;
export type PipelineStepRow = typeof steps.$inferSelect;
export type PipelineLogRow = typeof logs.$inferSelect;
export type PipelineArtifactRow = typeof artifacts.$inferSelect;
export type PipelineTriggerRow = typeof triggers.$inferSelect;
export type PipelineApprovalRow = typeof approvals.$inferSelect;
export type PipelinePluginRow = typeof plugins.$inferSelect;
export type PipelineStoreBuildRow = typeof storeBuilds.$inferSelect;

/** See `vault.ts`: one write transaction at a time per handle, because libsql's
 * synchronous BEGIN IMMEDIATE deadlocks a second in-process transaction. */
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

export function pipelineRepository(db: ZelyqDb) {
  async function latestVersion(pipelineId: string): Promise<number> {
    const [row] = await db
      .select({ version: max(pipelineVersions.version) })
      .from(pipelineVersions)
      .where(eq(pipelineVersions.pipelineId, pipelineId));
    return row?.version ?? 0;
  }

  async function addVersion(
    row: Pick<PipelineRow, "id" | "teamId" | "name" | "source">,
    createdBy: string | null,
    note: string | null,
  ): Promise<void> {
    await db.insert(pipelineVersions).values({
      id: newId("pipelineVersion"),
      pipelineId: row.id,
      teamId: row.teamId,
      version: (await latestVersion(row.id)) + 1,
      name: row.name,
      source: row.source,
      createdBy,
      note,
      createdAt: new Date().toISOString(),
    });
  }

  return {
    // ------------------------------------------------------------- SSH keys
    keys: {
      async listForTeam(teamId: string): Promise<TeamSshKeyRow[]> {
        return await db
          .select()
          .from(keys)
          .where(eq(keys.teamId, teamId))
          .orderBy(desc(keys.createdAt));
      },
      async create(row: TeamSshKeyRow): Promise<TeamSshKeyRow> {
        await db.insert(keys).values(row);
        return row;
      },
      async setRetiresAt(id: string, retiresAt: string | null): Promise<void> {
        await db.update(keys).set({ retiresAt }).where(eq(keys.id, id));
      },
      async remove(id: string): Promise<void> {
        await db.delete(keys).where(eq(keys.id, id));
      },
    },

    // -------------------------------------------------------------- runners
    runners: {
      async listForTeam(teamId: string): Promise<RunnerRow[]> {
        return await db
          .select()
          .from(runners)
          .where(eq(runners.teamId, teamId))
          .orderBy(asc(runners.name));
      },
      async findById(id: string): Promise<RunnerRow | null> {
        return (await db.select().from(runners).where(eq(runners.id, id)).limit(1))[0] ?? null;
      },
      async findByName(teamId: string, name: string): Promise<RunnerRow | null> {
        return (
          (
            await db
              .select()
              .from(runners)
              .where(and(eq(runners.teamId, teamId), eq(runners.name, name)))
              .limit(1)
          )[0] ?? null
        );
      },
      /** The runner waiting for this install code (its SHA-256). */
      async findByAgentCode(codeHash: string): Promise<RunnerRow | null> {
        return (
          (
            await db.select().from(runners).where(eq(runners.agentCodeHash, codeHash)).limit(1)
          )[0] ?? null
        );
      },
      /** Spends an install code: only one caller wins it, however many try at once. */
      async claimAgentCode(
        id: string,
        codeHash: string,
        patch: Partial<RunnerRow>,
      ): Promise<RunnerRow | null> {
        const [row] = await db
          .update(runners)
          .set(patch)
          .where(and(eq(runners.id, id), eq(runners.agentCodeHash, codeHash)))
          .returning();
        return row ?? null;
      },
      async create(row: RunnerRow): Promise<RunnerRow> {
        await db.insert(runners).values(row);
        return row;
      },
      async update(id: string, patch: Partial<RunnerRow>): Promise<RunnerRow | null> {
        const [row] = await db.update(runners).set(patch).where(eq(runners.id, id)).returning();
        return row ?? null;
      },
      async remove(id: string): Promise<boolean> {
        return (
          (await db.delete(runners).where(eq(runners.id, id)).returning({ id: runners.id }))
            .length > 0
        );
      },
    },

    // ----------------------------------------------------- pipeline versions
    versions: {
      /** Newest first, without the files themselves. */
      async list(pipelineId: string, limit = 100): Promise<Omit<PipelineVersionRow, "source">[]> {
        return await db
          .select({
            id: pipelineVersions.id,
            pipelineId: pipelineVersions.pipelineId,
            teamId: pipelineVersions.teamId,
            version: pipelineVersions.version,
            name: pipelineVersions.name,
            createdBy: pipelineVersions.createdBy,
            note: pipelineVersions.note,
            createdAt: pipelineVersions.createdAt,
          })
          .from(pipelineVersions)
          .where(eq(pipelineVersions.pipelineId, pipelineId))
          .orderBy(desc(pipelineVersions.version))
          .limit(limit);
      },
      async get(pipelineId: string, version: number): Promise<PipelineVersionRow | null> {
        return (
          (
            await db
              .select()
              .from(pipelineVersions)
              .where(
                and(
                  eq(pipelineVersions.pipelineId, pipelineId),
                  eq(pipelineVersions.version, version),
                ),
              )
              .limit(1)
          )[0] ?? null
        );
      },
      latest: latestVersion,
    },

    // ------------------------------------------------------------ pipelines
    pipelines: {
      async listAll(): Promise<PipelineRow[]> {
        return await db.select().from(pipelines);
      },
      async listForTeam(teamId: string): Promise<PipelineRow[]> {
        return await db
          .select()
          .from(pipelines)
          .where(eq(pipelines.teamId, teamId))
          .orderBy(asc(pipelines.name));
      },
      async findById(id: string): Promise<PipelineRow | null> {
        return (await db.select().from(pipelines).where(eq(pipelines.id, id)).limit(1))[0] ?? null;
      },
      async findByName(teamId: string, name: string): Promise<PipelineRow | null> {
        return (
          (
            await db
              .select()
              .from(pipelines)
              .where(and(eq(pipelines.teamId, teamId), eq(pipelines.name, name)))
              .limit(1)
          )[0] ?? null
        );
      },
      /** `note` is kept on the first version: how the pipeline came about. */
      async create(row: PipelineRow, meta: { note?: string | null } = {}): Promise<PipelineRow> {
        await db.insert(pipelines).values(row);
        await addVersion(row, row.createdBy, meta.note ?? null);
        return row;
      },
      /**
       * A change to `source` is kept as a new version — whoever made it, by
       * whatever path. A pipeline saved before versions were kept first gets
       * its file as it stood, so the diff of this save has a "before".
       */
      async update(
        id: string,
        patch: Partial<PipelineRow>,
        meta: { note?: string | null } = {},
      ): Promise<PipelineRow | null> {
        const before =
          patch.source !== undefined
            ? ((await db.select().from(pipelines).where(eq(pipelines.id, id)).limit(1))[0] ?? null)
            : null;
        const [row] = await db.update(pipelines).set(patch).where(eq(pipelines.id, id)).returning();
        if (row && before && patch.source !== undefined && patch.source !== before.source) {
          if ((await latestVersion(id)) === 0) {
            await addVersion(before, before.updatedBy, "Before history was kept");
          }
          await addVersion(row, patch.updatedBy ?? null, meta.note ?? null);
        }
        return row ?? null;
      },
      async remove(id: string): Promise<boolean> {
        return (
          (await db.delete(pipelines).where(eq(pipelines.id, id)).returning({ id: pipelines.id }))
            .length > 0
        );
      },
    },

    // ----------------------------------------------------------------- runs
    /** What a team's pipelines use, for its plan: stored run files and logs, triggers, local minutes. */
    usage: {
      async forTeam(teamId: string, since: string) {
        const [stored] = await db
          .select({ bytes: sql<number>`coalesce(sum(${artifacts.sizeBytes}), 0)` })
          .from(artifacts)
          .innerJoin(runs, eq(runs.id, artifacts.runId))
          .where(eq(runs.teamId, teamId));
        const [logs] = await db
          .select({ bytes: sql<number>`coalesce(sum(${runs.logBytes}), 0)` })
          .from(runs)
          .where(eq(runs.teamId, teamId));
        const [triggerCount] = await db
          .select({ n: sql<number>`count(*)` })
          .from(triggers)
          .innerJoin(pipelines, eq(pipelines.id, triggers.pipelineId))
          .where(eq(pipelines.teamId, teamId));
        // The server's own runner: a run with no machine of the team's.
        const local = await db
          .select({ startedAt: runs.startedAt, finishedAt: runs.finishedAt })
          .from(runs)
          .where(and(eq(runs.teamId, teamId), isNull(runs.runnerId), gt(runs.startedAt, since)));
        const now = Date.now();
        const localSeconds = local.reduce((total, row) => {
          if (!row.startedAt) return total;
          const end = row.finishedAt ? Date.parse(row.finishedAt) : now;
          return total + Math.max(0, (end - Date.parse(row.startedAt)) / 1000);
        }, 0);
        return {
          artifactBytes: Number(stored?.bytes ?? 0),
          logBytes: Number(logs?.bytes ?? 0),
          triggers: Number(triggerCount?.n ?? 0),
          localSeconds: Math.round(localSeconds),
        };
      },
    },

    runs: {
      /** A new run, numbered one past the pipeline's last, with its steps. */
      async create(
        row: Omit<PipelineRunRow, "number">,
        stepRows: Omit<PipelineStepRow, "runId">[],
      ): Promise<PipelineRunRow> {
        return inTransaction(db, async (tx) => {
          const [current] = await tx
            .select({ last: max(runs.number) })
            .from(runs)
            .where(eq(runs.pipelineId, row.pipelineId));
          const created = { ...row, number: Number(current?.last ?? 0) + 1 };
          await tx.insert(runs).values(created);
          if (stepRows.length > 0) {
            await tx.insert(steps).values(stepRows.map((step) => ({ ...step, runId: created.id })));
          }
          return created;
        });
      },
      async findById(id: string): Promise<PipelineRunRow | null> {
        return (await db.select().from(runs).where(eq(runs.id, id)).limit(1))[0] ?? null;
      },
      /** A team's runs since a moment, newest first: what the overview counts. */
      async listForTeamSince(
        teamId: string,
        since: string,
        limit = 5000,
      ): Promise<PipelineRunRow[]> {
        return await db
          .select()
          .from(runs)
          .where(and(eq(runs.teamId, teamId), gt(runs.createdAt, since)))
          .orderBy(desc(runs.createdAt))
          .limit(limit);
      },
      async listForPipeline(pipelineId: string, limit = 50): Promise<PipelineRunRow[]> {
        return await db
          .select()
          .from(runs)
          .where(eq(runs.pipelineId, pipelineId))
          .orderBy(desc(runs.number))
          .limit(limit);
      },
      async lastForPipelines(pipelineIds: string[]): Promise<Map<string, PipelineRunRow>> {
        const found = new Map<string, PipelineRunRow>();
        if (pipelineIds.length === 0) return found;
        const rows = await db
          .select()
          .from(runs)
          .where(inArray(runs.pipelineId, pipelineIds))
          .orderBy(desc(runs.createdAt));
        for (const row of rows) if (!found.has(row.pipelineId)) found.set(row.pipelineId, row);
        return found;
      },
      async listByStatus(status: string): Promise<PipelineRunRow[]> {
        return await db
          .select()
          .from(runs)
          .where(eq(runs.status, status))
          .orderBy(asc(runs.createdAt));
      },
      /** Moves a queued run to running — only if it is still queued, so two
       * claimants can never both start it. */
      async claim(
        id: string,
        runnerId: string | null,
        runnerName: string,
        now: string,
      ): Promise<PipelineRunRow | null> {
        const [row] = await db
          .update(runs)
          .set({ status: "running", runnerId, runnerName, startedAt: now })
          .where(and(eq(runs.id, id), eq(runs.status, "queued")))
          .returning();
        return row ?? null;
      },
      async update(id: string, patch: Partial<PipelineRunRow>): Promise<PipelineRunRow | null> {
        const [row] = await db.update(runs).set(patch).where(eq(runs.id, id)).returning();
        return row ?? null;
      },
      /** Runs of a pipeline that have not ended, oldest first. */
      async listActiveForPipeline(pipelineId: string): Promise<PipelineRunRow[]> {
        return await db
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.pipelineId, pipelineId),
              inArray(runs.status, ["queued", "running", "waiting"]),
            ),
          )
          .orderBy(asc(runs.createdAt));
      },
      /** Ended runs of a pipeline, newest first. */
      async listFinishedForPipeline(pipelineId: string): Promise<PipelineRunRow[]> {
        return await db
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.pipelineId, pipelineId),
              inArray(runs.status, ["passed", "failed", "cancelled", "timed_out"]),
            ),
          )
          .orderBy(desc(runs.number));
      },
      /** The newest run of a pipeline that passed. */
      async lastPassed(pipelineId: string): Promise<PipelineRunRow | null> {
        return (
          (
            await db
              .select()
              .from(runs)
              .where(and(eq(runs.pipelineId, pipelineId), eq(runs.status, "passed")))
              .orderBy(desc(runs.number))
              .limit(1)
          )[0] ?? null
        );
      },
      /** How long a pipeline's last few passed runs took, in milliseconds, newest first. */
      async recentDurations(pipelineId: string, limit = 10): Promise<number[]> {
        const rows = await db
          .select({ startedAt: runs.startedAt, finishedAt: runs.finishedAt })
          .from(runs)
          .where(and(eq(runs.pipelineId, pipelineId), eq(runs.status, "passed")))
          .orderBy(desc(runs.number))
          .limit(limit);
        return rows
          .map((row) =>
            row.startedAt && row.finishedAt
              ? Date.parse(row.finishedAt) - Date.parse(row.startedAt)
              : Number.NaN,
          )
          .filter((ms) => Number.isFinite(ms) && ms >= 0);
      },
      /** Deletes runs; their steps, logs, artifacts and approvals go with them. */
      async removeMany(ids: string[]): Promise<void> {
        if (ids.length === 0) return;
        await db.delete(runs).where(inArray(runs.id, ids));
      },
      async countRunningOn(runnerId: string, statuses: string[] = ["running"]): Promise<number> {
        const [row] = await db
          .select({ count: sql<number>`count(*)` })
          .from(runs)
          .where(and(eq(runs.runnerId, runnerId), inArray(runs.status, statuses)));
        return Number(row?.count ?? 0);
      },
    },

    // ---------------------------------------------------------------- steps
    steps: {
      async list(runId: string): Promise<PipelineStepRow[]> {
        return await db
          .select()
          .from(steps)
          .where(eq(steps.runId, runId))
          .orderBy(asc(steps.stageIndex), asc(steps.stepIndex));
      },
      /** Steps of many runs at once, for lists that show each run's stages. */
      async listForRuns(runIds: string[]): Promise<Map<string, PipelineStepRow[]>> {
        const found = new Map<string, PipelineStepRow[]>();
        if (runIds.length === 0) return found;
        const rows = await db
          .select()
          .from(steps)
          .where(inArray(steps.runId, runIds))
          .orderBy(asc(steps.stageIndex), asc(steps.stepIndex));
        for (const row of rows) found.set(row.runId, [...(found.get(row.runId) ?? []), row]);
        return found;
      },
      async update(id: string, patch: Partial<PipelineStepRow>): Promise<void> {
        await db.update(steps).set(patch).where(eq(steps.id, id));
      },
    },

    // ----------------------------------------------------------------- logs
    logs: {
      /** Lines with their sequence numbers already assigned by the one writer
       * of a run's log (the engine). */
      async append(
        runId: string,
        lines: Omit<PipelineLogRow, "runId">[],
        bytes: number,
      ): Promise<void> {
        if (lines.length === 0) return;
        await inTransaction(db, async (tx) => {
          await tx.insert(logs).values(lines.map((line) => ({ ...line, runId })));
          await tx
            .update(runs)
            .set({ logBytes: sql`${runs.logBytes} + ${bytes}` })
            .where(eq(runs.id, runId));
        });
      },
      async after(runId: string, afterSeq: number, limit = 2000): Promise<PipelineLogRow[]> {
        return await db
          .select()
          .from(logs)
          .where(and(eq(logs.runId, runId), gt(logs.seq, afterSeq)))
          .orderBy(asc(logs.seq))
          .limit(limit);
      },
      async lastSeq(runId: string): Promise<number> {
        const [row] = await db
          .select({ last: max(logs.seq) })
          .from(logs)
          .where(eq(logs.runId, runId));
        return Number(row?.last ?? 0);
      },
    },

    // ------------------------------------------------------------ artifacts
    artifacts: {
      async create(row: PipelineArtifactRow): Promise<void> {
        await db.insert(artifacts).values(row);
      },
      async list(runId: string): Promise<PipelineArtifactRow[]> {
        return await db
          .select()
          .from(artifacts)
          .where(eq(artifacts.runId, runId))
          .orderBy(asc(artifacts.name));
      },
      async listOlderThan(before: string): Promise<PipelineArtifactRow[]> {
        return await db.select().from(artifacts).where(lt(artifacts.createdAt, before));
      },
      async listForRuns(runIds: string[]): Promise<PipelineArtifactRow[]> {
        if (runIds.length === 0) return [];
        return await db.select().from(artifacts).where(inArray(artifacts.runId, runIds));
      },
      async remove(id: string): Promise<void> {
        await db.delete(artifacts).where(eq(artifacts.id, id));
      },
      async findById(id: string): Promise<PipelineArtifactRow | null> {
        return (await db.select().from(artifacts).where(eq(artifacts.id, id)).limit(1))[0] ?? null;
      },
    },

    // ------------------------------------------------------------ store builds
    storeBuilds: {
      async create(row: PipelineStoreBuildRow): Promise<void> {
        await db.insert(storeBuilds).values(row);
      },
      async listForRun(runId: string): Promise<PipelineStoreBuildRow[]> {
        return await db
          .select()
          .from(storeBuilds)
          .where(eq(storeBuilds.runId, runId))
          .orderBy(asc(storeBuilds.createdAt));
      },
      async findById(id: string): Promise<PipelineStoreBuildRow | null> {
        return (
          (await db.select().from(storeBuilds).where(eq(storeBuilds.id, id)).limit(1))[0] ?? null
        );
      },
      /**
       * Takes it for sending, once: false when it is sent, or being sent, already (two presses
       * of Submit). `sent` stays null until it has gone.
       */
      async claim(id: string, by: { sentAt: string; sentBy: string | null }): Promise<boolean> {
        const changed = await db
          .update(storeBuilds)
          .set(by)
          .where(and(eq(storeBuilds.id, id), isNull(storeBuilds.sentAt)))
          .returning({ id: storeBuilds.id });
        return changed.length > 0;
      },
      /** What the store said, once it took it. */
      async finish(id: string, sent: string): Promise<void> {
        await db.update(storeBuilds).set({ sent }).where(eq(storeBuilds.id, id));
      },
      /** The store did not take it: it can be sent again. */
      async release(id: string): Promise<void> {
        await db
          .update(storeBuilds)
          .set({ sentAt: null, sentBy: null, sent: null })
          .where(eq(storeBuilds.id, id));
      },
    },

    // ------------------------------------------------------------ approvals
    approvals: {
      async create(row: PipelineApprovalRow): Promise<PipelineApprovalRow> {
        await db.insert(approvals).values(row);
        return row;
      },
      async listForRun(runId: string): Promise<PipelineApprovalRow[]> {
        return await db
          .select()
          .from(approvals)
          .where(eq(approvals.runId, runId))
          .orderBy(asc(approvals.createdAt));
      },
      async findByStep(stepId: string): Promise<PipelineApprovalRow | null> {
        return (
          (await db.select().from(approvals).where(eq(approvals.stepId, stepId)).limit(1))[0] ??
          null
        );
      },
      async findById(id: string): Promise<PipelineApprovalRow | null> {
        return (await db.select().from(approvals).where(eq(approvals.id, id)).limit(1))[0] ?? null;
      },
      /** Records the answer, only if nobody answered first. */
      async decide(
        id: string,
        decision: "approved" | "rejected" | "timed_out",
        decidedBy: string | null,
        comment: string | null,
        now: string,
      ): Promise<PipelineApprovalRow | null> {
        const [row] = await db
          .update(approvals)
          .set({ decision, decidedBy, comment, decidedAt: now })
          .where(and(eq(approvals.id, id), isNull(approvals.decision)))
          .returning();
        return row ?? null;
      },
    },

    // ------------------------------------------------------------- triggers
    triggers: {
      async list(pipelineId: string): Promise<PipelineTriggerRow[]> {
        return await db
          .select()
          .from(triggers)
          .where(eq(triggers.pipelineId, pipelineId))
          .orderBy(asc(triggers.createdAt));
      },
      async listEnabled(kind: string): Promise<PipelineTriggerRow[]> {
        return await db
          .select()
          .from(triggers)
          .where(and(eq(triggers.kind, kind), eq(triggers.enabled, true)));
      },
      async findById(id: string): Promise<PipelineTriggerRow | null> {
        return (await db.select().from(triggers).where(eq(triggers.id, id)).limit(1))[0] ?? null;
      },
      async create(row: PipelineTriggerRow): Promise<PipelineTriggerRow> {
        await db.insert(triggers).values(row);
        return row;
      },
      async update(id: string, patch: Partial<PipelineTriggerRow>): Promise<void> {
        await db.update(triggers).set(patch).where(eq(triggers.id, id));
      },
      async remove(id: string): Promise<boolean> {
        return (
          (await db.delete(triggers).where(eq(triggers.id, id)).returning({ id: triggers.id }))
            .length > 0
        );
      },
    },

    // ------------------------------------------------------------ favorites
    favorites: {
      /** The pipelines a person starred. */
      async listForUser(userId: string): Promise<Set<string>> {
        const rows = await db
          .select({ pipelineId: favorites.pipelineId })
          .from(favorites)
          .where(eq(favorites.userId, userId));
        return new Set(rows.map((row) => row.pipelineId));
      },
      async set(userId: string, pipelineId: string, on: boolean): Promise<void> {
        await db
          .delete(favorites)
          .where(and(eq(favorites.userId, userId), eq(favorites.pipelineId, pipelineId)));
        if (on) {
          await db
            .insert(favorites)
            .values({ userId, pipelineId, createdAt: new Date().toISOString() });
        }
      },
    },

    // -------------------------------------------------------------- plugins
    plugins: {
      async list(teamId: string): Promise<PipelinePluginRow[]> {
        return await db
          .select()
          .from(plugins)
          .where(eq(plugins.teamId, teamId))
          .orderBy(asc(plugins.pluginId), desc(plugins.installedAt));
      },
      async find(
        teamId: string,
        pluginId: string,
        version: string,
      ): Promise<PipelinePluginRow | null> {
        return (
          (
            await db
              .select()
              .from(plugins)
              .where(
                and(
                  eq(plugins.teamId, teamId),
                  eq(plugins.pluginId, pluginId),
                  eq(plugins.version, version),
                ),
              )
              .limit(1)
          )[0] ?? null
        );
      },
      async findById(id: string): Promise<PipelinePluginRow | null> {
        return (await db.select().from(plugins).where(eq(plugins.id, id)).limit(1))[0] ?? null;
      },
      /** Every team's copy of a package: its file is removed only when none is left. */
      async countBySha(sha256: string): Promise<number> {
        const [row] = await db
          .select({ count: sql<number>`count(*)` })
          .from(plugins)
          .where(eq(plugins.sha256, sha256));
        return Number(row?.count ?? 0);
      },
      async create(row: PipelinePluginRow): Promise<PipelinePluginRow> {
        await db.insert(plugins).values(row);
        return row;
      },
      async remove(id: string): Promise<boolean> {
        return (
          (await db.delete(plugins).where(eq(plugins.id, id)).returning({ id: plugins.id }))
            .length > 0
        );
      },
    },
  };
}

export type PipelineRepository = ReturnType<typeof pipelineRepository>;
