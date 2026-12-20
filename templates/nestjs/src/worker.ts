import { configOrExit } from "./config.js";
import { createDatabase } from "./database/database.js";
import { startWorker } from "./jobs/worker.js";

/**
 * `npm run worker`: works the job queue as the jobs user; the jobs touch the
 * app's data as the app user. Deployed beside the API as a process of its own.
 */
const config = configOrExit(["DATABASE_URL", "JOBS_DATABASE_URL"]);
const db = createDatabase(config.DATABASE_URL, 5);
const worker = await startWorker(config.JOBS_DATABASE_URL, db);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    void worker
      .stop()
      .then(() => db.destroy())
      .then(() => process.exit(0));
  });
}
