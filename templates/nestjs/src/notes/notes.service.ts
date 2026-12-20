import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import { DATABASE } from "../database/database.js";
import type { Database, Note } from "../database/schema.js";
import { JOBS, type JobSender } from "../jobs/jobs.js";
import { QUEUES } from "../jobs/queues.js";

@Injectable()
export class NotesService {
  constructor(
    @Inject(DATABASE) private readonly db: Kysely<Database>,
    @Inject(JOBS) private readonly jobs: JobSender,
  ) {}

  /** Saves the note and its note.created job together: both, or neither. */
  async create(body: string): Promise<Note> {
    return await this.db.transaction().execute(async (trx) => {
      const note = await trx
        .insertInto("notes")
        .values({ body })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.jobs.send(trx, QUEUES.noteCreated, { noteId: note.id });
      return note;
    });
  }

  async list(limit = 50): Promise<Note[]> {
    return await this.db
      .selectFrom("notes")
      .selectAll()
      .orderBy("created_at", "desc")
      .limit(limit)
      .execute();
  }

  async find(id: string): Promise<Note | undefined> {
    return await this.db.selectFrom("notes").selectAll().where("id", "=", id).executeTakeFirst();
  }
}
