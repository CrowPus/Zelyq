import type { ColumnType, Generated, Insertable, Selectable } from "kysely";

/**
 * The tables, as Kysely sees them. Keep in step with `migrations/`: a column
 * added there is added here too, and `npm run typecheck` then shows every
 * query that has to change.
 */
export interface NotesTable {
  id: Generated<string>;
  body: string;
  created_at: ColumnType<Date, never, never>;
  /** Set by the worker once the note.created job has run. */
  processed_at: ColumnType<Date | null, never, Date | null>;
}

export interface Database {
  notes: NotesTable;
}

export type Note = Selectable<NotesTable>;
export type NewNote = Insertable<NotesTable>;
