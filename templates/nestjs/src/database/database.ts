import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import type { Database } from "./schema.js";

/** A connection pool and its Kysely, for one database user. */
export function createDatabase(connectionString: string, max = 10): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString, max, application_name: "{{projectSlug}}" }),
    }),
  });
}

/** Nest's token for the app's database (the app user). */
export const DATABASE = Symbol("DATABASE");
