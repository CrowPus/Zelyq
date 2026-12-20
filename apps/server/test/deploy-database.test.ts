import assert from "node:assert/strict";
import { test } from "node:test";
import { postgresSetupScript } from "@zelyq/runtime";
import {
  type AppDatabase,
  appDatabaseScript,
  appDatabaseUrls,
  databaseScript,
  storedAppDatabase,
} from "../src/services/deploy.js";

/**
 * An app's database beside it: databases made before PostgreSQL 18 are left
 * exactly as they were; new ones get 18, a recorded version and two users.
 */

const container = "zelyq-db-production-shop";

test("a database made before 18 is read back as PostgreSQL 16 with its one user", () => {
  const legacy = storedAppDatabase(container, JSON.stringify({ kind: "postgres", password: "pw" }));
  assert.deepEqual(legacy, { container, major: 16, password: "pw" });
  assert.deepEqual(appDatabaseUrls(legacy!), {
    url: `postgres://app:pw@${container}:5432/app`,
    migrateUrl: null,
    jobsUrl: null,
  });
});

test("it is started exactly as before: same image, same data folder, same user", () => {
  const legacy = storedAppDatabase(
    container,
    JSON.stringify({ kind: "postgres", password: "pw" }),
  )!;
  const script = appDatabaseScript(legacy, "production/shop");
  assert.equal(script, databaseScript(container, "pw", "production/shop"));
  assert.match(script, /postgres:16-alpine/);
  assert.match(script, /-v "\$c-data:\/var\/lib\/postgresql\/data"/);
  assert.doesNotMatch(script, /app_owner|app_user|postgres:18/);
});

const fresh: AppDatabase = {
  container,
  major: 18,
  password: "superuser-pw",
  ownerPassword: "owner-pw",
  appPassword: "app-pw",
};

test("a new database is 18, and its version is part of what is kept", () => {
  const stored = storedAppDatabase(
    container,
    JSON.stringify({ kind: "postgres", ...fresh, container: undefined }),
  );
  assert.deepEqual(stored, fresh);
});

test("the app connects as the user that cannot change tables; only the update gets the owner", () => {
  assert.deepEqual(appDatabaseUrls(fresh), {
    url: `postgres://app_user:app-pw@${container}:5432/app`,
    migrateUrl: `postgres://app_owner:owner-pw@${container}:5432/app`,
    jobsUrl: null,
  });
});

const withJobs: AppDatabase = { ...fresh, jobsPassword: "jobs-pw" };

test("a database made now also has the jobs user, and it is kept with the others", () => {
  const stored = storedAppDatabase(
    container,
    JSON.stringify({ kind: "postgres", ...withJobs, container: undefined }),
  );
  assert.deepEqual(stored, withJobs);
  assert.equal(
    appDatabaseUrls(withJobs).jobsUrl,
    `postgres://app_jobs:jobs-pw@${container}:5432/app`,
  );
  const script = appDatabaseScript(withJobs, "production/shop");
  assert.match(script, /CREATE ROLE app_jobs/);
  assert.match(script, /GRANT CONNECT ON DATABASE %I TO app_jobs/);
  assert.match(script, /docker exec -e OWNER_PASSWORD -e APP_PASSWORD -e JOBS_PASSWORD "\$c"/);
});

test("an 18 database made before the jobs user is set up exactly as it was", () => {
  const before = appDatabaseScript(fresh, "production/shop");
  assert.doesNotMatch(before, /app_jobs|JOBS_PASSWORD/);
  // The jobs user changes only its password line and the setup it runs.
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const now = appDatabaseScript(withJobs, "production/shop");
  assert.equal(
    now
      .replace("export JOBS_PASSWORD='jobs-pw'\n", "")
      .replace(
        `-e JOBS_PASSWORD "$c" sh -c ${quoted(postgresSetupScript(["app"], { jobs: true }))}`,
        `"$c" sh -c ${quoted(postgresSetupScript(["app"]))}`,
      ),
    before,
  );
});

test("an 18 database: its own data folder, its version on its label, its users set up", () => {
  const script = appDatabaseScript(fresh, "production/shop");
  assert.match(script, /img='postgres:18-alpine'/);
  assert.match(script, /-v "\$c-data:\/var\/lib\/postgresql" /, "18 keeps its data one level up");
  assert.doesNotMatch(script, /\/var\/lib\/postgresql\/data/);
  assert.match(script, /--label zelyq\.database\.major='18'/);
  assert.match(script, /CREATE ROLE app_owner/);
  assert.match(script, /CREATE DATABASE app OWNER app_owner/);
  assert.doesNotMatch(script, /app_test/, "a deployed app has no test database");
  // Passwords go in the environment of the commands, never their arguments.
  assert.match(script, /-e POSTGRES_PASSWORD -e POSTGRES_DB=app/);
  assert.match(script, /docker exec -e OWNER_PASSWORD -e APP_PASSWORD "\$c"/);
});

test("a deploy never changes a database's version: another image or older data stops it", () => {
  const script = appDatabaseScript(fresh, "production/shop");
  assert.match(script, /if \[ "\$have" != "\$img" \]; then/);
  assert.match(script, /does not change a database's version during a deploy; nothing was changed/);
  assert.match(script, /cat \/check\/PG_VERSION \/check\/\*\/docker\/PG_VERSION/);
  assert.match(script, /does not open it with PostgreSQL \$want during a deploy/);
  // The checks come before anything is created.
  assert.ok(script.indexOf("PG_VERSION") < script.indexOf("docker run -d"));
});

test("what was stored is not trusted blindly", () => {
  assert.equal(storedAppDatabase(container, null), null);
  assert.equal(storedAppDatabase(container, "not json"), null);
  assert.equal(storedAppDatabase(container, JSON.stringify({ kind: "postgres" })), null);
  // Half of the new shape is not the new shape: read as it was made, never upgraded.
  assert.equal(
    storedAppDatabase(container, JSON.stringify({ password: "pw", major: 18 }))?.major,
    16,
  );
});
