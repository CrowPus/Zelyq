import { userOf } from "../src/config.js";

/**
 * The test database: its own, never the one you build with. Zelyq gives every
 * project both (TEST_DATABASE_URL and the rest); elsewhere, set them yourself.
 */
export function testDatabase() {
  const env = process.env;
  const missing = [
    "TEST_DATABASE_URL",
    "TEST_DATABASE_MIGRATE_URL",
    "TEST_JOBS_DATABASE_URL",
  ].filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(
      `The tests need a database of their own: ${missing.join(", ")} not set. See .env.example.`,
    );
  }
  const urls = {
    app: env.TEST_DATABASE_URL as string,
    migrate: env.TEST_DATABASE_MIGRATE_URL as string,
    jobs: env.TEST_JOBS_DATABASE_URL as string,
  };
  // Tests empty tables: never on the database someone is building with.
  for (const name of ["DATABASE_URL", "DATABASE_MIGRATE_URL", "JOBS_DATABASE_URL"]) {
    const other = env[name];
    if (other && sameDatabase(other, urls.app)) {
      throw new Error(`TEST_DATABASE_URL points at the same database as ${name}: refusing to run.`);
    }
  }
  return { urls, appUser: userOf(urls.app), jobsUser: userOf(urls.jobs) };
}

function sameDatabase(a: string, b: string): boolean {
  const x = new URL(a);
  const y = new URL(b);
  return x.host === y.host && x.pathname === y.pathname;
}
