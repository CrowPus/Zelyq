import { z } from "zod";

/**
 * Every setting the app reads, and the only place it reads them.
 *
 * Values come from the environment: in Zelyq from the environment's variables
 * and Vault, elsewhere from however you start the process. Nothing is read
 * from a file, so no secret can end up in the repository. `.env.example` lists
 * the names.
 *
 * A process asks for the settings it needs and refuses to start, naming every
 * one that is missing or wrong, rather than failing later on its first query.
 */
const url = z.url({ protocol: /^postgres(ql)?$/ });

const settings = {
  /** Where the API listens. Zelyq and most hosts set PORT. */
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("0.0.0.0"),
  /** The app's own user: reads and writes rows, never changes a table. */
  DATABASE_URL: url,
  /** The migration user: owns the tables. Only `migrate` uses it. */
  DATABASE_MIGRATE_URL: url,
  /** The jobs user: works the queue, never sees the app's tables. */
  JOBS_DATABASE_URL: url,
} as const;

type Settings = { [K in keyof typeof settings]: z.output<(typeof settings)[K]> };
export type SettingName = keyof Settings;

export class ConfigError extends Error {}

/** The settings `names` from `env`; throws a ConfigError that lists every problem. */
export function readConfig<const N extends SettingName>(
  names: readonly N[],
  env: Record<string, string | undefined> = process.env,
): Pick<Settings, N> {
  const shape = Object.fromEntries(names.map((name) => [name, settings[name]]));
  const result = z
    .object(shape)
    .safeParse(
      Object.fromEntries(names.map((name) => [name, env[name] === "" ? undefined : env[name]])),
    );
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = String(issue.path[0]);
      return env[name] === undefined || env[name] === ""
        ? `${name} is not set`
        : `${name} is not valid (${issue.message})`;
    });
    throw new ConfigError(
      `This app cannot start: ${problems.join("; ")}. See .env.example for what each one is.`,
    );
  }
  return result.data as Pick<Settings, N>;
}

/** For a process's entry point: the settings, or a clear message and exit code 1. */
export function configOrExit<const N extends SettingName>(names: readonly N[]): Pick<Settings, N> {
  try {
    return readConfig(names);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

/** The user name in a database URL, which `migrate` grants rights to. */
export function userOf(databaseUrl: string): string {
  return decodeURIComponent(new URL(databaseUrl).username);
}
