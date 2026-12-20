import { type DynamicModule, Inject, Module, type OnApplicationShutdown } from "@nestjs/common";
import type { Kysely } from "kysely";
import { createDatabase, DATABASE } from "./database/database.js";
import type { Database } from "./database/schema.js";
import { HealthController } from "./health/health.controller.js";
import { NotesController } from "./notes/notes.controller.js";
import { NotesService } from "./notes/notes.service.js";

class DatabaseCloser implements OnApplicationShutdown {
  constructor(@Inject(DATABASE) private readonly db: Kysely<Database> | null) {}
  async onApplicationShutdown() {
    await this.db?.destroy();
  }
}

@Module({})
export class AppModule {
  /** The app, on the database at `databaseUrl`, or with none connected. */
  static forDatabase(databaseUrl: string | null): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, NotesController],
      providers: [
        { provide: DATABASE, useFactory: () => (databaseUrl ? createDatabase(databaseUrl) : null) },
        DatabaseCloser,
        NotesService,
      ],
    };
  }
}
