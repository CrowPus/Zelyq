/**
 * Every queue the app has, with the data its jobs carry. `migrate` creates
 * them, so the app and the worker never change the queue tables themselves.
 */
export const QUEUES = {
  noteCreated: "note.created",
} as const;

export interface JobData {
  [QUEUES.noteCreated]: { noteId: string };
}

export type QueueName = keyof JobData;
