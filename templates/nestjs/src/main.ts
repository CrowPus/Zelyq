import type { Kysely } from "kysely";
import { createApp } from "./app.js";
import { configOrExit } from "./config.js";
import { DATABASE } from "./database/database.js";
import type { Database } from "./database/schema.js";
import { startWorker } from "./jobs/worker.js";

/**
 * `npm start`: the API on HOST:PORT.
 *
 * While building, the worker runs inside the API (`--with-worker`), so one
 * process does both; deployed, it is a process of its own (`npm run worker`).
 */
const withWorker = process.argv.includes("--with-worker");
// Every missing setting is named at once, before anything starts.
const config = configOrExit([
  "PORT",
  "HOST",
  "DATABASE_URL",
  ...(withWorker ? (["JOBS_DATABASE_URL"] as const) : []),
]);

const app = await createApp(config.DATABASE_URL);
if (withWorker) {
  const worker = await startWorker(config.JOBS_DATABASE_URL, app.get<Kysely<Database>>(DATABASE));
  process.once("SIGTERM", () => void worker.stop());
  process.once("SIGINT", () => void worker.stop());
}
await app.listen(config.PORT, config.HOST);
console.log(`Listening on http://${config.HOST}:${config.PORT} (API docs at /docs)`);
