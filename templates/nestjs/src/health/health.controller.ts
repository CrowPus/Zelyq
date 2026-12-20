import { Controller, Get, Inject, ServiceUnavailableException } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { type Kysely, sql } from "kysely";
import { NO_DATABASE } from "../config.js";
import { DATABASE } from "../database/database.js";
import type { Database } from "../database/schema.js";

/**
 * GET /health: 200 while the app answers. With a database connected, 503 when
 * that database does not answer. Hosts and load balancers ask it before
 * sending traffic.
 */
@ApiTags("health")
@Controller("health")
export class HealthController {
  constructor(@Inject(DATABASE) private readonly db: Kysely<Database> | null) {}

  @Get()
  async check() {
    if (!this.db) return { status: "ok", database: "not connected", hint: NO_DATABASE };
    try {
      await sql`select 1`.execute(this.db);
    } catch {
      throw new ServiceUnavailableException({ status: "unavailable", database: "unreachable" });
    }
    return { status: "ok", database: "connected" };
  }
}
