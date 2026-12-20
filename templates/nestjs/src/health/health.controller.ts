import { Controller, Get, Inject, ServiceUnavailableException } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { type Kysely, sql } from "kysely";
import { DATABASE } from "../database/database.js";
import type { Database } from "../database/schema.js";

/**
 * GET /health: 200 once the app answers and its database does too; 503
 * otherwise. Zelyq, Docker and load balancers ask it before sending traffic.
 */
@ApiTags("health")
@Controller("health")
export class HealthController {
  constructor(@Inject(DATABASE) private readonly db: Kysely<Database>) {}

  @Get()
  async check() {
    try {
      await sql`select 1`.execute(this.db);
    } catch {
      throw new ServiceUnavailableException({ status: "unavailable", database: "unreachable" });
    }
    return { status: "ok", database: "ok" };
  }
}
