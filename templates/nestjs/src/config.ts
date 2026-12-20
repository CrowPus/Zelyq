import { z } from "zod";

/**
 * Every setting the app reads, and the only place it reads them.
 *
 * Values come from the environment. Nothing is read from a file, so no secret
 * can end up in the repository; `.env.example` lists the names. A setting
 * that is set but wrong stops the app before it starts, naming the setting
 * and never its value.
 */
const schema = z.object({
  /** Where the API listens. Most hosts set PORT. */
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("0.0.0.0"),
  /** Your PostgreSQL. Optional: without it the app starts, and says how to connect one. */
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  /** The API docs at /docs: on while building, off in production unless set to "on". */
  API_DOCS: z.enum(["on", "off"]).optional(),
  NODE_ENV: z.string().optional(),
});

export interface Config {
  port: number;
  host: string;
  databaseUrl: string | null;
  apiDocs: boolean;
}

export class ConfigError extends Error {}

/** What a person reads when no database is connected. */
export const NO_DATABASE =
  "No database is connected. Set DATABASE_URL to your PostgreSQL (in Zelyq: the Backend panel, " +
  '"My PostgreSQL database"), then run `npm run migrate` to create the tables.';

/** The settings in `env`; throws a ConfigError that names every problem. */
export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const given = Object.fromEntries(
    Object.keys(schema.shape).map((name) => [name, env[name] === "" ? undefined : env[name]]),
  );
  const result = schema.safeParse(given);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = String(issue.path[0]);
      const hint = name === "DATABASE_URL" ? "a postgres:// or postgresql:// URL" : issue.message;
      return `${name} is not valid (${hint})`;
    });
    throw new ConfigError(
      `This app cannot start: ${problems.join("; ")}. See .env.example for what each one is.`,
    );
  }
  const data = result.data;
  return {
    port: data.PORT,
    host: data.HOST,
    databaseUrl: data.DATABASE_URL ?? null,
    apiDocs: data.API_DOCS ? data.API_DOCS === "on" : data.NODE_ENV !== "production",
  };
}

/** For a process's entry point: the settings, or a clear message and exit code 1. */
export function configOrExit(): Config {
  try {
    return readConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
