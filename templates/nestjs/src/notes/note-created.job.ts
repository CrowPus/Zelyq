import { type Kysely, sql } from "kysely";
import type { Database } from "../database/schema.js";
import type { JobData } from "../jobs/queues.js";

/**
 * What happens after a note is saved, outside the request: here it is only
 * marked as processed. Real work (an email, a thumbnail, a webhook) goes here.
 * A job can run more than once, so it is written to be safe to repeat.
 */
export async function noteCreated(
  db: Kysely<Database>,
  data: JobData["note.created"],
): Promise<void> {
  await db
    .updateTable("notes")
    .set({ processed_at: sql<Date>`now()` })
    .where("id", "=", data.noteId)
    .where("processed_at", "is", null)
    .execute();
}
