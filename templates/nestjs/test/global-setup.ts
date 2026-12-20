import { migrate } from "../src/migrate.js";
import { testDatabase } from "./helpers.js";

/** Once per run: the test database brought up to date, as `npm run migrate` would. */
export default async function setup() {
  const { urls, appUser, jobsUser } = testDatabase();
  await migrate({ migrateUrl: urls.migrate, appUser, jobsUser, log: () => undefined });
}
