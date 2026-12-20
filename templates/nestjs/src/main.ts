import { createApp } from "./app.js";
import { configOrExit, NO_DATABASE } from "./config.js";

/** `npm start`: the API on HOST:PORT. A wrong setting stops it here, named. */
const config = configOrExit();
if (!config.databaseUrl) console.warn(NO_DATABASE);

const app = await createApp(config);
await app.listen(config.port, config.host);
console.log(
  `Listening on http://${config.host}:${config.port}` +
    (config.apiDocs ? " (API docs at /docs)" : ""),
);
