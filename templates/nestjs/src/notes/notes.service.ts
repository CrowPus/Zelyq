import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import { connected, DATABASE } from "../database/database.js";
import type { Database, Note } from "../database/schema.js";

/** The example feature: notes, kept in your PostgreSQL. */
@Injectable()
export class NotesService {
  constructor(@Inject(DATABASE) private readonly db: Kysely<Database> | null) {}

  async create(body: string): Promise<Note> {
    return await connected(this.db)
      .insertInto("notes")
      .values({ body })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async list(limit = 50): Promise<Note[]> {
    return await connected(this.db)
      .selectFrom("notes")
      .selectAll()
      .orderBy("created_at", "desc")
      .limit(limit)
      .execute();
  }

  async find(id: string): Promise<Note | undefined> {
    return await connected(this.db)
      .selectFrom("notes")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
  }
}
