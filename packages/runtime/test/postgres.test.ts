import assert from "node:assert/strict";
import { test } from "node:test";
import { NEW_POSTGRES_MAJOR } from "@zelyq/core";
import { postgresDataPath, postgresImage, postgresSetupScript } from "../src/postgres.js";

const SCRIPT = postgresSetupScript(["app"]);

test("the setup never names a password, and leaves the app user unable to create anything", () => {
  assert.doesNotMatch(SCRIPT, /PASSWORD '[^']/);
  assert.match(SCRIPT, /REVOKE ALL ON SCHEMA public FROM PUBLIC/);
  assert.match(SCRIPT, /NOSUPERUSER NOCREATEDB NOCREATEROLE/);
  assert.doesNotMatch(SCRIPT, /GRANT [^;]*CREATE[^;]* TO app_user/);
});

test("the migration user owns every database, even one the image made before the setup ran", () => {
  // A deployed app's database is made by the image (POSTGRES_DB=app), owned by
  // postgres: CREATE DATABASE ... OWNER app_owner is then skipped. Without the
  // owner set again, connect is revoked from everyone but app_user, and every
  // migration fails with "permission denied for database".
  const owner = SCRIPT.indexOf("ALTER DATABASE %I OWNER TO app_owner");
  const revoke = SCRIPT.indexOf("REVOKE ALL ON DATABASE %I FROM PUBLIC");
  assert.ok(owner > 0, "the owner is set on each database");
  assert.ok(owner < revoke, "before connect is taken from everyone else");
});

test("a name that is not a plain database name is refused", () => {
  assert.throws(() => postgresSetupScript(["app; DROP"]), /Not a database name/);
});

test("the data folder follows the image: 18 moved it", () => {
  assert.equal(postgresDataPath(18), "/var/lib/postgresql");
  assert.equal(postgresDataPath(16), "/var/lib/postgresql/data");
  assert.equal(postgresImage(NEW_POSTGRES_MAJOR), `postgres:${NEW_POSTGRES_MAJOR}-alpine`);
});
