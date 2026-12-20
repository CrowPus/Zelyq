import { ServiceUnavailableException } from "@nestjs/common";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { NO_DATABASE } from "../config.js";
import type { Database } from "./schema.js";

/** A connection pool and its Kysely. */
export function createDatabase(connectionString: string, max = 10): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString, max, application_name: "{{projectSlug}}" }),
    }),
  });
}

/** Nest's token for the database: a Kysely, or null when none is connected. */
export const DATABASE = Symbol("DATABASE");

/** The database, or a 503 that says how to connect one. */
export function connected(db: Kysely<Database> | null): Kysely<Database> {
  if (!db) throw new ServiceUnavailableException({ message: NO_DATABASE });
  return db;
}
