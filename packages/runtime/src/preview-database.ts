import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { NEW_POSTGRES_MAJOR, ZelyqError } from "@zelyq/core";
import { withManagedLock } from "./managed.js";
import type { ExecResult } from "./types.js";

/**
 * A project's own PostgreSQL while it is being built.
 *
 * One container per project, never shared: one project's data, users and
 * load never reach another's. It sits on a network of its own that Docker
 * marks internal, so nothing on it has a route out, and the only other member
 * is the project's own container. No port is published, so it cannot be
 * reached from the host's other networks or the internet either.
 *
 * Two databases, `app` for development and `app_test` for tests, so a test
 * run can empty its tables without touching what someone built by hand. Each
 * has two users: `app_owner` owns the tables and is what migrations use;
 * `app_user` is what the app connects as, and can read and write rows but
 * never create, change or drop a table. A third, `app_jobs`, is for a job
 * queue that lives in the database: it may connect, and the project's own
 * migrations give it the queue's schema and nothing else.
 *
 * The data lives in a volume, so it survives the container stopping (when the
 * preview goes idle), Zelyq restarting, and the container being recreated.
 * Deleting the project deletes it.
 */

/**
 * The major version new preview databases get. The one place it is named:
 * a database keeps the major it was created with (it is recorded), because a
 * newer server cannot open an older one's data folder.
 */
export const PREVIEW_POSTGRES_MAJOR = NEW_POSTGRES_MAJOR;

export function postgresImage(major: number): string {
  return `postgres:${major}-alpine`;
}

/**
 * Where the image keeps its data, which is where the volume goes. From 18 the
 * official image keeps it in a folder named after the major version, under
 * `/var/lib/postgresql`, and declares that as its volume; a volume on the old
 * `/var/lib/postgresql/data` would be ignored and the data lost with the
 * container.
 */
export function postgresDataPath(major: number): string {
  return major >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data";
}

/**
 * A project id as it may appear in a container, network or volume name and a
 * file name: letters, digits, `_` and `-` only (Zelyq's are `prj_` and hex).
 * Anything else is refused rather than rewritten, so no id can make a name
 * that means something else to the engine, the shell or the file system.
 */
const PROJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;
export function checkedProjectId(projectId: string): string {
  if (!PROJECT_ID.test(projectId)) {
    throw new ZelyqError("bad_request", "A project id has only letters, digits, _ and -.");
  }
  return projectId;
}
export function databaseContainerName(projectId: string): string {
  return `zelyq-db-${checkedProjectId(projectId)}`;
}
export function databaseNetworkName(projectId: string): string {
  return `zelyq-db-${checkedProjectId(projectId)}-net`;
}
export function databaseVolumeName(projectId: string): string {
  return `zelyq-db-${checkedProjectId(projectId)}-data`;
}

export interface DatabaseCredentials {
  /** The major version this database was created with. */
  major: number;
  superuserPassword: string;
  ownerPassword: string;
  appPassword: string;
  /**
   * The jobs user's, `app_jobs`: for a job queue that works in the database
   * (pg-boss). It may connect and nothing more; the project's own migrations
   * give it the queue's schema, and it never sees the app's tables. Only
   * databases made since it was added have one: an older database is left
   * exactly as it was made.
   */
  jobsPassword?: string;
}

/** The variables a project's commands and preview get. */
export function databaseEnv(
  host: string,
  credentials: DatabaseCredentials,
): Record<string, string> {
  const url = (user: string, password: string, database: string) =>
    `postgresql://${user}:${password}@${host}:5432/${database}`;
  return {
    DATABASE_ENGINE: "postgresql",
    DATABASE_URL: url("app_user", credentials.appPassword, "app"),
    DATABASE_MIGRATE_URL: url("app_owner", credentials.ownerPassword, "app"),
    TEST_DATABASE_URL: url("app_user", credentials.appPassword, "app_test"),
    TEST_DATABASE_MIGRATE_URL: url("app_owner", credentials.ownerPassword, "app_test"),
    ...(credentials.jobsPassword
      ? {
          JOBS_DATABASE_URL: url("app_jobs", credentials.jobsPassword, "app"),
          TEST_JOBS_DATABASE_URL: url("app_jobs", credentials.jobsPassword, "app_test"),
        }
      : {}),
  };
}

/**
 * The preview database's variables on top of `env`. A project someone has
 * connected to a database of their own (its `DATABASE_URL` is already set)
 * keeps it: only the test database is added, so tests still never touch it,
 * and theirs is never migrated without them asking.
 */
export function withDatabaseEnv(
  env: Record<string, string>,
  database: Record<string, string>,
): Record<string, string> {
  if (env.DATABASE_URL) {
    return {
      ...env,
      TEST_DATABASE_URL: database.TEST_DATABASE_URL!,
      TEST_DATABASE_MIGRATE_URL: database.TEST_DATABASE_MIGRATE_URL!,
      ...(database.TEST_JOBS_DATABASE_URL
        ? { TEST_JOBS_DATABASE_URL: database.TEST_JOBS_DATABASE_URL }
        : {}),
    };
  }
  // Zelyq made this database and only this project's data is in it, so it is
  // brought up to date before the backend starts, like the SQLite file is,
  // whatever the Backend panel last said about some other database.
  return { ...env, ...database, ZELYQ_DB_AUTOMIGRATE: "1" };
}

/**
 * Creates the users and databases, and settles who may do what. Safe to run
 * every time the container starts: everything is created only if missing,
 * and the grants say the same thing again. Passwords arrive in the
 * environment, never in the script or on a command line.
 */
export function postgresSetupScript(
  databases: readonly string[],
  options: {
    /**
     * Also the jobs user, `app_jobs`, with its password in `JOBS_PASSWORD`:
     * it may connect to each database and nothing more. Off, the script is
     * exactly what it was before the jobs user existed.
     */
    jobs?: boolean;
  } = {},
): string {
  for (const name of databases) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Not a database name: ${name}`);
  }
  const create = databases
    .map(
      (name) =>
        `SELECT 'CREATE DATABASE ${name} OWNER app_owner' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${name}')\\gexec`,
    )
    .join("\n");
  const jobsVariable = options.jobs ? ' -v jobs_pw="$JOBS_PASSWORD"' : "";
  const jobsRole = options.jobs
    ? `
SELECT 'CREATE ROLE app_jobs' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_jobs')\\gexec
SELECT format('ALTER ROLE app_jobs WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', :'jobs_pw')\\gexec`
    : "";
  const jobsConnect = options.jobs
    ? `
SELECT format('GRANT CONNECT ON DATABASE %I TO app_jobs', current_database())\\gexec`
    : "";
  return `set -eu
psql -v ON_ERROR_STOP=1 -X -q -U postgres -d postgres -v owner_pw="$OWNER_PASSWORD" -v app_pw="$APP_PASSWORD"${jobsVariable} <<'SQL'
SELECT 'CREATE ROLE app_owner' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_owner')\\gexec
SELECT 'CREATE ROLE app_user' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user')\\gexec
SELECT format('ALTER ROLE app_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', :'owner_pw')\\gexec
SELECT format('ALTER ROLE app_user WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', :'app_pw')\\gexec${jobsRole}
${create}
SQL
for db in ${databases.join(" ")}; do
psql -v ON_ERROR_STOP=1 -X -q -U postgres -d "$db" <<'SQL'
SELECT format('ALTER DATABASE %I OWNER TO app_owner', current_database())\\gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database())\\gexec
SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO app_user', current_database())\\gexec${jobsConnect}
ALTER SCHEMA public OWNER TO app_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT USAGE ON SCHEMAS TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO app_user;
SQL
done
`;
}

/** A preview database: development and tests. */
export const SETUP_SCRIPT = postgresSetupScript(["app", "app_test"]);
/** The same, with the jobs user: for a database made since it was added. */
export const SETUP_SCRIPT_WITH_JOBS = postgresSetupScript(["app", "app_test"], { jobs: true });

export interface PreviewDatabaseOptions {
  /** Memory the database may use. Default 256m. */
  memory?: string;
}

type EngineRun = (
  args: string[],
  timeoutMs: number,
  env?: Record<string, string>,
) => Promise<ExecResult>;

const READY_TIMEOUT_MS = 90_000;

export class PreviewDatabases {
  private readonly memory: string;
  /** Projects whose container this process has joined to their database's network. */
  private readonly linked = new Set<string>();

  constructor(
    private readonly engineRun: EngineRun,
    private readonly workspaceDir: string,
    private readonly sandboxArgs: () => Promise<string[]>,
    options: PreviewDatabaseOptions = {},
  ) {
    this.memory = options.memory ?? "256m";
  }

  private credentialsFile(projectId: string): string {
    // Beside the projects, never in one: a project's code must not read the
    // superuser's password.
    const folder = path.resolve(this.workspaceDir, ".zelyq-databases");
    const file = path.resolve(folder, `${checkedProjectId(projectId)}.json`);
    // Directly in that folder, whatever the id: never above it or elsewhere.
    if (file.startsWith(folder + path.sep) && path.dirname(file) === folder) return file;
    throw new ZelyqError("bad_request", "A project id has only letters, digits, _ and -.");
  }

  private async credentials(projectId: string): Promise<DatabaseCredentials> {
    const file = this.credentialsFile(projectId);
    const saved = await fs.readFile(file, "utf8").catch(() => null);
    if (saved) return JSON.parse(saved) as DatabaseCredentials;
    const password = () => randomBytes(24).toString("base64url");
    const created: DatabaseCredentials = {
      major: PREVIEW_POSTGRES_MAJOR,
      superuserPassword: password(),
      ownerPassword: password(),
      appPassword: password(),
      jobsPassword: password(),
    };
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, JSON.stringify(created), { mode: 0o600, flag: "wx" });
    return created;
  }

  /** How the container is created: see the class doc for what each part is for. */
  async runArgs(projectId: string, major: number): Promise<string[]> {
    return [
      "run",
      "--detach",
      "--name",
      databaseContainerName(projectId),
      "--network",
      databaseNetworkName(projectId),
      "--label",
      `zelyq.preview-database=${projectId}`,
      "--restart",
      "no",
      "--memory",
      this.memory,
      "--cpus",
      "1",
      "--pids-limit",
      "256",
      // What the image's entrypoint needs to hand its data folder to the
      // postgres user and drop to it; nothing else.
      "--cap-drop",
      "ALL",
      ...["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"].flatMap((cap) => [
        "--cap-add",
        cap,
      ]),
      "--security-opt",
      "no-new-privileges",
      "--volume",
      `${databaseVolumeName(projectId)}:${postgresDataPath(major)}`,
      // The value travels in the engine's environment, never in argv.
      "--env",
      "POSTGRES_PASSWORD",
      ...(await this.sandboxArgs()),
      postgresImage(major),
    ];
  }

  /**
   * Make sure the project's database runs and its container can reach it,
   * and return the variables that point at it. Cheap when it already does.
   */
  async ensure(projectId: string, projectContainer: string): Promise<Record<string, string>> {
    const name = databaseContainerName(projectId);
    const running = await this.engineRun(
      ["inspect", "--format", "{{.State.Running}}", name],
      10_000,
    );
    if (running.stdout.trim() === "true" && this.linked.has(projectId)) {
      return databaseEnv(name, await this.credentials(projectId));
    }
    return await withManagedLock(
      this.workspaceDir,
      `database-${checkedProjectId(projectId)}`,
      async () => {
        const credentials = await this.credentials(projectId);
        await this.ensureNetwork(projectId);
        await this.ensureRunning(projectId, credentials);
        await this.waitUntilReady(name);
        // A database made before the jobs user existed is set up exactly as it was made.
        const jobs = credentials.jobsPassword;
        const setup = await this.engineRun(
          [
            "exec",
            "--env",
            "OWNER_PASSWORD",
            "--env",
            "APP_PASSWORD",
            ...(jobs ? ["--env", "JOBS_PASSWORD"] : []),
            name,
            "sh",
            "-c",
            jobs ? SETUP_SCRIPT_WITH_JOBS : SETUP_SCRIPT,
          ],
          60_000,
          {
            OWNER_PASSWORD: credentials.ownerPassword,
            APP_PASSWORD: credentials.appPassword,
            ...(jobs ? { JOBS_PASSWORD: jobs } : {}),
          },
        );
        if (setup.exitCode !== 0) this.fail("its users could not be set up", setup);
        const joined = await this.engineRun(
          ["network", "connect", databaseNetworkName(projectId), projectContainer],
          30_000,
        );
        if (joined.exitCode !== 0 && !/already exists|already attached/i.test(joined.stderr)) {
          this.fail("the project could not be connected to it", joined);
        }
        this.linked.add(projectId);
        return databaseEnv(name, credentials);
      },
    );
  }

  /** The project's container was recreated: it has to join the network again. */
  forget(projectId: string): void {
    this.linked.delete(projectId);
  }

  /** Stop it, keeping its data, until something needs it again. */
  async stop(projectId: string): Promise<void> {
    this.linked.delete(projectId);
    await this.engineRun(["stop", "--time", "10", databaseContainerName(projectId)], 30_000).catch(
      () => undefined,
    );
  }

  /** The project is gone: so is its database, with its data. */
  async remove(projectId: string): Promise<void> {
    this.linked.delete(projectId);
    await this.engineRun(["rm", "-f", databaseContainerName(projectId)], 60_000).catch(
      () => undefined,
    );
    await this.engineRun(["volume", "rm", "-f", databaseVolumeName(projectId)], 60_000).catch(
      () => undefined,
    );
    await this.engineRun(["network", "rm", databaseNetworkName(projectId)], 30_000).catch(
      () => undefined,
    );
    await fs.rm(this.credentialsFile(projectId), { force: true });
  }

  private async ensureNetwork(projectId: string): Promise<void> {
    const network = databaseNetworkName(projectId);
    const found = await this.engineRun(["network", "inspect", network], 10_000);
    if (found.exitCode === 0) return;
    const created = await this.engineRun(
      [
        "network",
        "create",
        // No route out: only the database and the project's own container are on it.
        "--internal",
        "--label",
        `zelyq.preview-database=${projectId}`,
        network,
      ],
      30_000,
    );
    if (created.exitCode !== 0 && !/already exists/i.test(created.stderr)) {
      this.fail("its network could not be created", created);
    }
  }

  private async ensureRunning(projectId: string, credentials: DatabaseCredentials): Promise<void> {
    const name = databaseContainerName(projectId);
    const state = await this.engineRun(
      ["inspect", "--format", "{{.State.Running}} {{.Config.Image}}", name],
      10_000,
    );
    const [running, image] = state.stdout.trim().split(/\s+/);
    if (state.exitCode === 0 && image === postgresImage(credentials.major)) {
      if (running === "true") return;
      const started = await this.engineRun(["start", name], 60_000);
      if (started.exitCode === 0) return;
    }
    // Missing, or made from another image, or would not start: made again.
    // The data is in the volume, so nothing is lost.
    await this.engineRun(["rm", "-f", name], 30_000).catch(() => undefined);
    const created = await this.engineRun(
      await this.runArgs(projectId, credentials.major),
      300_000,
      { POSTGRES_PASSWORD: credentials.superuserPassword },
    );
    if (created.exitCode !== 0) this.fail("its container could not be created", created);
  }

  private async waitUntilReady(name: string): Promise<void> {
    // Over TCP: on its first start the image runs a temporary server on a
    // socket only, which must not be mistaken for the real one.
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      const ready = await this.engineRun(
        ["exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"],
        10_000,
      );
      if (ready.exitCode === 0) return;
      if (Date.now() > deadline) this.fail("it did not start in 90 seconds", ready);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  private fail(what: string, result: ExecResult): never {
    const detail = (result.stderr || result.stdout).trim().split("\n")[0] ?? "";
    throw new ZelyqError(
      "runtime_unavailable",
      `The project's database could not start: ${what}${detail ? ` (${detail})` : ""}.`,
    );
  }
}
