import path from "node:path";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import { configOrExit, NO_DATABASE } from "./config.js";

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/**
 * Brings the database at `databaseUrl` up to date with `migrations/` (plain
 * SQL, run by node-pg-migrate). Its record of what ran is kept in a schema of
 * its own, `migrations`. Run it yourself, before a new version takes traffic:
 * nothing runs it behind your back.
 */
export async function migrate(input: {
  databaseUrl: string;
  log?: (message: string) => void;
}): Promise<void> {
  const log = input.log ?? console.log;
  await runner({
    databaseUrl: input.databaseUrl,
    dir: migrationsDir,
    direction: "up",
    migrationsTable: "pgmigrations",
    migrationsSchema: "migrations",
    createMigrationsSchema: true,
    useGlob: false,
    log: (message: string) => log(`migrations: ${message}`),
    noLock: false,
  });
}

// `npm run migrate`: the database in DATABASE_URL.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = configOrExit();
  if (!config.databaseUrl) {
    console.error(NO_DATABASE);
    process.exit(1);
  }
  migrate({ databaseUrl: config.databaseUrl }).catch((error: unknown) => {
    console.error(`The database could not be brought up to date: ${(error as Error).message}`);
    process.exit(1);
  });
}
