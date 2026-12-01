import assert from "node:assert/strict";
import { test } from "node:test";
import { getTableColumns } from "drizzle-orm";
import * as pg from "../src/schema/pg.js";
import * as sqlite from "../src/schema/sqlite.js";

/**
 * The SQLite and PostgreSQL schemas are maintained by hand so both dialects
 * stay first-class. This test is what stops them drifting: add a column to one
 * and forget the other, and the build fails here rather than in production on
 * whichever dialect you do not run locally.
 */
const TABLES = [
  "opsSheets",
  "opsSheetVersions",
  "opsPreferences",
  "opsLessons",
  "opsGuards",
  "opsEngineers",
  "opsJobs",
  "opsPlanSteps",
  "opsProofs",
  "opsAttempts",
  "opsMessages",
  "opsRunGrants",
  "videoAccounts",
  "videoFrameSets",
  "videoReferences",
  "videoGenerations",
  "imageGenerations",
  "users",
  "teams",
  "teamMembers",
  "teamSlugRedirects",
  "oauthApps",
  "oauthAppAuthorizations",
  "oauthAppTokens",
  "oauthAppDeliveries",
  "authSessions",
  "oidcIdentities",
  "projects",
  "sessions",
  "messages",
  "snapshots",
  "vaultEntries",
  "vaultEntryVersions",
  "projectVariables",
  "projectVariableVersions",
  "vaultServiceKeys",
  "teamSshKeys",
  "runners",
  "pipelines",
  "pipelineRuns",
  "pipelineSteps",
  "pipelineLogs",
  "pipelineArtifacts",
  "pipelineApprovals",
  "deployEnvironments",
  "deployments",
  "pipelineTriggers",
  "settings",
  "auditLog",
  "providerConnections",
  "providerResources",
  "projectProviderLinks",
  "providerOperations",
] as const;

for (const name of TABLES) {
  test(`${name}: both dialects declare the same columns`, () => {
    const sqliteColumns = getTableColumns(sqlite.schema[name]);
    const pgColumns = getTableColumns(pg.schema[name]);

    assert.deepEqual(
      Object.keys(sqliteColumns).sort(),
      Object.keys(pgColumns).sort(),
      `${name} column names differ between dialects`,
    );

    for (const [key, sqliteColumn] of Object.entries(sqliteColumns)) {
      const pgColumn = pgColumns[key as keyof typeof pgColumns];
      assert.equal(sqliteColumn.name, pgColumn.name, `${name}.${key} maps to a different column`);
      assert.equal(
        sqliteColumn.notNull,
        pgColumn.notNull,
        `${name}.${key} nullability differs between dialects`,
      );
      assert.equal(
        sqliteColumn.primary,
        pgColumn.primary,
        `${name}.${key} primary-key flag differs between dialects`,
      );
      assert.deepEqual(
        sqliteColumn.default,
        pgColumn.default,
        `${name}.${key} default differs between dialects`,
      );
    }
  });
}

/**
 * Found on production (PostgreSQL): a yes/no column handed the driver 1/0,
 * and PostgreSQL stored the 1 as false, so every "on" was saved as off. Each
 * yes/no column must hand the driver a real boolean, and read either form.
 */
test("yes/no columns hand the driver a real boolean, for PostgreSQL as well as SQLite", () => {
  let checked = 0;
  for (const name of Object.keys(sqlite.schema)) {
    const table = (sqlite.schema as Record<string, unknown>)[name];
    let columns: Record<
      string,
      {
        columnType?: string;
        dataType?: string;
        mapToDriverValue(v: unknown): unknown;
        mapFromDriverValue(v: unknown): unknown;
      }
    >;
    try {
      columns = getTableColumns(table as never) as never;
    } catch {
      continue;
    }
    for (const [key, column] of Object.entries(columns)) {
      const pgColumn = (
        getTableColumns((pg.schema as Record<string, never>)[name]) as Record<
          string,
          { columnType?: string }
        >
      )[key];
      if (pgColumn?.columnType !== "PgBoolean") continue;
      checked++;
      assert.equal(column.mapToDriverValue(true), true, `${name}.${key} must send true, not 1`);
      assert.equal(column.mapToDriverValue(false), false, `${name}.${key} must send false, not 0`);
      for (const yes of [true, 1, "1", "t"])
        assert.equal(column.mapFromDriverValue(yes), true, `${name}.${key} reads ${String(yes)}`);
      for (const no of [false, 0, "0", "f"])
        assert.equal(column.mapFromDriverValue(no), false, `${name}.${key} reads ${String(no)}`);
    }
  }
  assert.ok(checked >= 17, `checked ${checked} yes/no columns`);
});
