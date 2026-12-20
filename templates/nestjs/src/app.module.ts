import { type DynamicModule, Inject, Module, type OnApplicationShutdown } from "@nestjs/common";
import type { Kysely } from "kysely";
import { createDatabase, DATABASE } from "./database/database.js";
import type { Database } from "./database/schema.js";
import { HealthController } from "./health/health.controller.js";
import { JOBS, JobSender } from "./jobs/jobs.js";
import { NotesController } from "./notes/notes.controller.js";
import { NotesService } from "./notes/notes.service.js";

class DatabaseCloser implements OnApplicationShutdown {
  constructor(@Inject(DATABASE) private readonly db: Kysely<Database>) {}
  async onApplicationShutdown() {
    await this.db.destroy();
  }
}

@Module({})
export class AppModule {
  /** The app, on the database at `databaseUrl` (the app user). */
  static forDatabase(databaseUrl: string): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, NotesController],
      providers: [
        { provide: DATABASE, useFactory: () => createDatabase(databaseUrl) },
        {
          provide: JOBS,
          inject: [DATABASE],
          useFactory: (db: Kysely<Database>) => new JobSender(db),
        },
        DatabaseCloser,
        NotesService,
      ],
    };
  }
}
