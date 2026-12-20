import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { projectRuntimeSchema } from "@zelyq/core";
import { ContainerRuntimeDriver, containerName } from "../src/container.js";
import { LocalRuntimeDriver } from "../src/local.js";
import { PREVIEW_POSTGRES_CAPABILITY, requiredCapabilities } from "../src/managed.js";
import {
  checkedProjectId,
  databaseContainerName,
  databaseEnv,
  databaseNetworkName,
  databaseVolumeName,
  PREVIEW_POSTGRES_MAJOR,
  PreviewDatabases,
  postgresDataPath,
  postgresImage,
  postgresSetupScript,
  SETUP_SCRIPT,
  SETUP_SCRIPT_WITH_JOBS,
  withDatabaseEnv,
} from "../src/preview-database.js";
import type { ExecResult } from "../src/types.js";

const MANIFEST = {
  version: 1,
  stack: "nestjs",
  install: [{ command: "true" }],
  services: [{ id: "backend", argv: ["node", "server.js"], healthPath: "/health" }],
  checks: [{ name: "Tests", command: "true" }],
  database: { engine: "postgresql" },
};

const ok = (stdout = ""): ExecResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  durationMs: 1,
  truncated: false,
  timedOut: false,
});
const failed = (stderr = "Error: No such object"): ExecResult => ({ ...ok(), exitCode: 1, stderr });

/** A stand-in engine: answers from `answer`, and records every call with the environment it got. */
function fakeEngine(answer: (args: string[]) => ExecResult) {
  const calls: { args: string[]; env?: Record<string, string> }[] = [];
  const run = async (args: string[], _timeoutMs: number, env?: Record<string, string>) => {
    calls.push({ args, ...(env ? { env } : {}) });
    return answer(args);
  };
  return { calls, run };
}

/** What `inspect` says of a running database, in whichever format it was asked for. */
function running(args: string[], major: number): ExecResult {
  const format = args[args.indexOf("--format") + 1] ?? "";
  return ok(format.includes("Config.Image") ? `true postgres:${major}-alpine` : "true");
}

async function workspace(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-db-"));
}

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

test("a stack asks for a database in its manifest, and only PostgreSQL is offered", () => {
  assert.deepEqual(projectRuntimeSchema.parse(MANIFEST).database, { engine: "postgresql" });
  assert.throws(() => projectRuntimeSchema.parse({ ...MANIFEST, database: { engine: "mysql" } }));
  assert.throws(() =>
    projectRuntimeSchema.parse({ ...MANIFEST, database: { engine: "postgresql", port: 5432 } }),
  );
});

test("a host must offer preview databases before it is handed a project that needs one", () => {
  const manifest = projectRuntimeSchema.parse(MANIFEST);
  assert.ok(requiredCapabilities(manifest).includes(PREVIEW_POSTGRES_CAPABILITY));
  const { database: _none, ...without } = manifest;
  assert.ok(!requiredCapabilities(without).includes(PREVIEW_POSTGRES_CAPABILITY));
});

test("the local runtime refuses a project that needs its own database, and says what to do", async () => {
  const dir = await workspace();
  const driver = new LocalRuntimeDriver({
    kind: "local",
    workspaceDir: dir,
    execTimeoutMs: 10_000,
    previewPortRange: [4990, 4995],
    previewHost: "127.0.0.1",
  });
  try {
    await driver.ensureProject("prj_local");
    await driver.writeFile("prj_local", "zelyq.runtime.json", JSON.stringify(MANIFEST));
    await assert.rejects(
      () => driver.startPreview("prj_local", { backendEnv: {}, configurationRevision: "r" }),
      /ZELYQ_RUNTIME=container/,
    );
  } finally {
    await driver.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// What the app is given
// ---------------------------------------------------------------------------

test("the app connects as the user that cannot change tables; migrations as the owner", () => {
  const env = databaseEnv("zelyq-db-p1", {
    major: 18,
    superuserPassword: "s",
    ownerPassword: "o",
    appPassword: "a",
  });
  assert.equal(env.DATABASE_URL, "postgresql://app_user:a@zelyq-db-p1:5432/app");
  assert.equal(env.DATABASE_MIGRATE_URL, "postgresql://app_owner:o@zelyq-db-p1:5432/app");
  assert.equal(env.TEST_DATABASE_URL, "postgresql://app_user:a@zelyq-db-p1:5432/app_test");
  assert.equal(env.TEST_DATABASE_MIGRATE_URL, "postgresql://app_owner:o@zelyq-db-p1:5432/app_test");
  assert.ok(
    !Object.values(env).some((value) => value.includes(":s@")),
    "the superuser is never handed out",
  );
  assert.equal(env.JOBS_DATABASE_URL, undefined, "a database made without the jobs user");
  assert.equal(env.TEST_JOBS_DATABASE_URL, undefined);
});

test("a job queue connects as the jobs user, to each database", () => {
  const env = databaseEnv("zelyq-db-p1", {
    major: 18,
    superuserPassword: "s",
    ownerPassword: "o",
    appPassword: "a",
    jobsPassword: "j",
  });
  assert.equal(env.JOBS_DATABASE_URL, "postgresql://app_jobs:j@zelyq-db-p1:5432/app");
  assert.equal(env.TEST_JOBS_DATABASE_URL, "postgresql://app_jobs:j@zelyq-db-p1:5432/app_test");

  // A project on a database of its own sets its own queue's; its tests still get ours.
  const own = withDatabaseEnv({ DATABASE_URL: "postgresql://them/prod" }, env);
  assert.equal(own.JOBS_DATABASE_URL, undefined);
  assert.equal(own.TEST_JOBS_DATABASE_URL, env.TEST_JOBS_DATABASE_URL);
});

test("the jobs user may connect and nothing more; without it the setup is unchanged", () => {
  assert.equal(postgresSetupScript(["app"], {}), postgresSetupScript(["app"]));
  for (const script of [SETUP_SCRIPT, postgresSetupScript(["app"])]) {
    assert.doesNotMatch(script, /app_jobs|JOBS_PASSWORD/, "deploy and older previews: as before");
  }
  const jobs = SETUP_SCRIPT_WITH_JOBS;
  assert.doesNotMatch(jobs, /PASSWORD '[^']/);
  assert.match(jobs, /-v jobs_pw="\$JOBS_PASSWORD"/);
  assert.match(
    jobs,
    /ALTER ROLE app_jobs WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/,
  );
  const granted = jobs.split("\n").filter((line) => /TO app_jobs/.test(line));
  assert.deepEqual(granted, [
    "SELECT format('GRANT CONNECT ON DATABASE %I TO app_jobs', current_database())\\gexec",
  ]);
  // Everything else is the same script.
  assert.equal(
    jobs
      .split("\n")
      .filter((line) => !/app_jobs/.test(line))
      .join("\n")
      .replace(' -v jobs_pw="$JOBS_PASSWORD"', ""),
    SETUP_SCRIPT,
  );
});

test("a project connected to a database of its own keeps it; tests still get the test database", () => {
  const ours = databaseEnv("db", {
    major: 18,
    superuserPassword: "s",
    ownerPassword: "o",
    appPassword: "a",
  });
  const own = withDatabaseEnv({ DATABASE_URL: "postgresql://them/prod", X: "1" }, ours);
  assert.equal(own.DATABASE_URL, "postgresql://them/prod");
  assert.equal(own.DATABASE_MIGRATE_URL, undefined);
  assert.equal(own.TEST_DATABASE_URL, ours.TEST_DATABASE_URL);
  assert.equal(own.X, "1");
  assert.equal(own.ZELYQ_DB_AUTOMIGRATE, undefined, "theirs is never migrated on its own");

  const fresh = withDatabaseEnv({ DATABASE_ENGINE: "sqlite" }, ours);
  assert.equal(fresh.DATABASE_ENGINE, "postgresql");
  assert.equal(fresh.DATABASE_URL, ours.DATABASE_URL);
});

test("the project's own database is migrated before the backend starts, whatever the panel says", () => {
  const ours = databaseEnv("db", {
    major: 18,
    superuserPassword: "s",
    ownerPassword: "o",
    appPassword: "a",
  });
  // Someone picked "No database" in the Backend panel: no automigrate from there.
  const env = withDatabaseEnv({ DATABASE_ENGINE: "none", DATABASE_OWNERSHIP: "external" }, ours);
  assert.equal(env.ZELYQ_DB_AUTOMIGRATE, "1");
});

test("the setup never names a password, and leaves the app user unable to create anything", () => {
  assert.doesNotMatch(SETUP_SCRIPT, /PASSWORD '[^']/);
  assert.match(SETUP_SCRIPT, /REVOKE ALL ON SCHEMA public FROM PUBLIC/);
  assert.match(SETUP_SCRIPT, /NOSUPERUSER NOCREATEDB NOCREATEROLE/);
  assert.doesNotMatch(SETUP_SCRIPT, /GRANT [^;]*CREATE[^;]* TO app_user/);
});

test("the migration user owns every database, even one the image made before the setup ran", () => {
  // A deployed app's database is made by the image (POSTGRES_DB=app), owned by
  // postgres: CREATE DATABASE ... OWNER app_owner is then skipped. Without the
  // owner set again, connect is revoked from everyone but app_user, and every
  // migration fails with "permission denied for database".
  for (const script of [SETUP_SCRIPT, postgresSetupScript(["app"])]) {
    const owner = script.indexOf("ALTER DATABASE %I OWNER TO app_owner");
    const revoke = script.indexOf("REVOKE ALL ON DATABASE %I FROM PUBLIC");
    assert.ok(owner > 0, "the owner is set on each database");
    assert.ok(owner < revoke, "before connect is taken from everyone else");
  }
});

// ---------------------------------------------------------------------------
// How the container is made
// ---------------------------------------------------------------------------

test("the database has no published port, a network of its own, limits, and its data in a volume", async () => {
  const dir = await workspace();
  const databases = new PreviewDatabases(fakeEngine(() => ok()).run, dir, async () => []);
  const args = await databases.runArgs("prj_1", 18);
  assert.ok(!args.includes("--publish") && !args.includes("-p"), "no port reaches the host");
  assert.equal(args[args.indexOf("--network") + 1], databaseNetworkName("prj_1"));
  assert.equal(args[args.indexOf("--memory") + 1], "256m");
  assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
  assert.equal(
    args[args.indexOf("--volume") + 1],
    `${databaseVolumeName("prj_1")}:/var/lib/postgresql`,
  );
  assert.equal(args[args.indexOf("--env") + 1], "POSTGRES_PASSWORD", "a name, never a value");
  assert.equal(args.at(-1), "postgres:18-alpine");
  await fs.rm(dir, { recursive: true, force: true });
});

test("the data folder follows the image: 18 moved it", () => {
  assert.equal(postgresDataPath(18), "/var/lib/postgresql");
  assert.equal(postgresDataPath(16), "/var/lib/postgresql/data");
  assert.equal(postgresImage(PREVIEW_POSTGRES_MAJOR), `postgres:${PREVIEW_POSTGRES_MAJOR}-alpine`);
});

test("starting it makes the network internal, passes passwords by environment, and joins the project", async () => {
  const dir = await workspace();
  let made = false;
  const engine = fakeEngine((args) => {
    if (args[0] === "inspect") return made ? running(args, 18) : failed();
    if (args[0] === "network" && args[1] === "inspect") return failed();
    if (args[0] === "run") {
      made = true;
      return ok("id");
    }
    return ok();
  });
  const databases = new PreviewDatabases(engine.run, dir, async () => []);
  const env = await databases.ensure("prj_1", containerName("prj_1"));

  const created = engine.calls.find(
    (call) => call.args[0] === "network" && call.args[1] === "create",
  );
  assert.ok(created?.args.includes("--internal"), "nothing on its network has a route out");

  const run = engine.calls.find((call) => call.args[0] === "run");
  assert.ok(run?.env?.POSTGRES_PASSWORD, "the superuser password goes in the environment");
  assert.ok(!run.args.some((arg) => arg.includes(run.env!.POSTGRES_PASSWORD!)), "never in argv");

  const setup = engine.calls.find((call) => call.args.includes(SETUP_SCRIPT_WITH_JOBS));
  assert.ok(setup?.env?.OWNER_PASSWORD && setup.env.APP_PASSWORD && setup.env.JOBS_PASSWORD);
  for (const password of [setup.env.APP_PASSWORD, setup.env.JOBS_PASSWORD]) {
    assert.ok(!setup.args.some((arg) => arg.includes(password)));
  }
  assert.ok(env.JOBS_DATABASE_URL?.startsWith("postgresql://app_jobs:"));

  const joined = engine.calls.find(
    (call) => call.args[0] === "network" && call.args[1] === "connect",
  );
  assert.deepEqual(joined?.args, [
    "network",
    "connect",
    databaseNetworkName("prj_1"),
    containerName("prj_1"),
  ]);
  assert.equal(env.DATABASE_URL?.includes(`@${databaseContainerName("prj_1")}:5432/app`), true);

  // Running and joined: the next command pays one look, nothing more.
  const before = engine.calls.length;
  const again = await databases.ensure("prj_1", containerName("prj_1"));
  assert.equal(engine.calls.length, before + 1);
  assert.deepEqual(again, env, "the same passwords every time");

  // The project's container was recreated: it joins again.
  databases.forget("prj_1");
  await databases.ensure("prj_1", containerName("prj_1"));
  assert.equal(
    engine.calls.filter((call) => call.args[0] === "network" && call.args[1] === "connect").length,
    2,
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test("the passwords are kept beside the projects, readable only by Zelyq", async () => {
  const dir = await workspace();
  const engine = fakeEngine((args) => (args[0] === "inspect" ? running(args, 18) : ok()));
  await new PreviewDatabases(engine.run, dir, async () => []).ensure("prj_1", "c");
  const file = path.join(dir, ".zelyq-databases", "prj_1.json");
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(saved.major, PREVIEW_POSTGRES_MAJOR);
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.rm(dir, { recursive: true, force: true });
});

test("a project id that could mean something else is refused, never rewritten or used", async () => {
  const dir = await workspace();
  const engine = fakeEngine(() => ok());
  const databases = new PreviewDatabases(engine.run, dir, async () => []);
  for (const id of [
    "../prj_1",
    "prj_1/..",
    "..",
    "prj.1",
    "prj 1",
    "prj_1;rm -rf /",
    "$(id)",
    "",
    "p".repeat(129),
  ]) {
    assert.throws(() => checkedProjectId(id), /only letters, digits, _ and -/, JSON.stringify(id));
    assert.throws(() => databaseContainerName(id), /only letters/);
    await assert.rejects(() => databases.ensure(id, "c"), /only letters/, JSON.stringify(id));
    await assert.rejects(() => databases.remove(id), /only letters/);
  }
  // Nothing reached the engine, and no file was written or removed anywhere.
  assert.deepEqual(engine.calls, []);
  assert.deepEqual(await fs.readdir(dir), []);
  // Zelyq's own ids are fine.
  assert.equal(
    checkedProjectId("prj_3f0f845ddb7043b48633cd586b095fa5"),
    "prj_3f0f845ddb7043b48633cd586b095fa5",
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test("a database keeps the major it was made with: a newer server never opens older data", async () => {
  const dir = await workspace();
  await fs.mkdir(path.join(dir, ".zelyq-databases"), { recursive: true });
  await fs.writeFile(
    path.join(dir, ".zelyq-databases", "prj_old.json"),
    JSON.stringify({ major: 16, superuserPassword: "s", ownerPassword: "o", appPassword: "a" }),
  );
  let made = false;
  const engine = fakeEngine((args) => {
    if (args[0] === "inspect") return made ? running(args, 16) : failed();
    if (args[0] === "run") made = true;
    return ok();
  });
  const env = await new PreviewDatabases(engine.run, dir, async () => []).ensure("prj_old", "c");
  const run = engine.calls.find((call) => call.args[0] === "run")!;
  assert.equal(run.args.at(-1), "postgres:16-alpine");
  assert.ok(run.args.includes(`${databaseVolumeName("prj_old")}:/var/lib/postgresql/data`));
  // Made before the jobs user: its setup is exactly what it always was.
  const setup = engine.calls.find((call) => call.args.includes("sh"))!;
  assert.equal(setup.args.at(-1), SETUP_SCRIPT);
  assert.equal(setup.env?.JOBS_PASSWORD, undefined);
  assert.equal(env.JOBS_DATABASE_URL, undefined);
  await fs.rm(dir, { recursive: true, force: true });
});

test("deleting the project deletes its database, its data, its network and its passwords", async () => {
  const dir = await workspace();
  const engine = fakeEngine((args) => (args[0] === "inspect" ? running(args, 18) : ok()));
  const databases = new PreviewDatabases(engine.run, dir, async () => []);
  await databases.ensure("prj_1", "c");
  engine.calls.length = 0;
  await databases.remove("prj_1");
  const said = engine.calls.map((call) => call.args.join(" "));
  assert.ok(said.includes(`rm -f ${databaseContainerName("prj_1")}`));
  assert.ok(said.includes(`volume rm -f ${databaseVolumeName("prj_1")}`));
  assert.ok(said.includes(`network rm ${databaseNetworkName("prj_1")}`));
  await assert.rejects(() => fs.access(path.join(dir, ".zelyq-databases", "prj_1.json")));
  await fs.rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Against a real engine (CI has one; see container-driver.test.ts)
// ---------------------------------------------------------------------------

function engineAvailable(): boolean {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: "pipe",
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  }
}
const hasEngine = engineAvailable();
const scratch = path.join(os.tmpdir(), `zelyq-db-engine-${Date.now()}`);

function driver(): ContainerRuntimeDriver {
  return new ContainerRuntimeDriver(
    {
      kind: "container",
      workspaceDir: scratch,
      execTimeoutMs: 120_000,
      previewPortRange: [5960, 5969],
      previewHost: "127.0.0.1",
    },
    { blockMetadataEndpoint: false },
  );
}

after(async () => {
  if (!hasEngine) return;
  const cleanup = driver();
  for (const id of ["prj_db_owner", "prj_db_neighbour"]) {
    await cleanup.removeProject(id).catch(() => undefined);
  }
  await cleanup.dispose().catch(() => undefined);
  await fs.rm(scratch, { recursive: true, force: true });
});

/** Runs SQL in the project's database as `user`, over TCP with that user's password. */
function sql(
  projectId: string,
  user: "app_user" | "app_owner" | "app_jobs",
  database: string,
  query: string,
) {
  const saved = JSON.parse(
    readFileSync(path.join(scratch, ".zelyq-databases", `${projectId}.json`), "utf8"),
  );
  const password = {
    app_user: saved.appPassword,
    app_owner: saved.ownerPassword,
    app_jobs: saved.jobsPassword,
  }[user];
  try {
    return {
      ok: true,
      out: execFileSync("docker", [
        "exec",
        databaseContainerName(projectId),
        "psql",
        `postgresql://${user}:${password}@127.0.0.1:5432/${database}`,
        "-tAc",
        query,
      ])
        .toString()
        .trim(),
    };
  } catch (error) {
    return { ok: false, out: String((error as { stderr?: Buffer }).stderr ?? error) };
  }
}

test("a project's database: rights, separation, persistence and isolation", {
  skip: !hasEngine,
  timeout: 600_000,
}, async () => {
  const owner = driver();
  try {
    await owner.ensureProject("prj_db_owner");
    await owner.writeFile("prj_db_owner", "zelyq.runtime.json", JSON.stringify(MANIFEST));

    // Its own container reaches it by name, with the variables it is given.
    const reach = await owner.exec("prj_db_owner", {
      command:
        "node -e \"const u=new URL(process.env.DATABASE_URL);require('net').connect(5432,u.hostname)" +
        ".on('connect',()=>{console.log('REACHED '+u.username+' '+u.pathname);process.exit(0)})" +
        ".on('error',e=>{console.log('BLOCKED '+e.message);process.exit(0)})\"",
    });
    assert.match(reach.stdout, /REACHED app_user \/app/, reach.stdout + reach.stderr);

    // The owner makes the table; the app user uses it but cannot change it.
    assert.ok(sql("prj_db_owner", "app_owner", "app", "CREATE TABLE notes (body text)").ok);
    assert.ok(sql("prj_db_owner", "app_user", "app", "INSERT INTO notes VALUES ('kept')").ok);
    for (const statement of [
      "CREATE TABLE mine (x int)",
      "ALTER TABLE notes ADD COLUMN x int",
      "DROP TABLE notes",
      "CREATE SCHEMA other",
    ]) {
      const tried = sql("prj_db_owner", "app_user", "app", statement);
      assert.equal(tried.ok, false, `the app user could run: ${statement}`);
      assert.match(tried.out, /permission denied|must be owner/, tried.out);
    }

    // The jobs user connects to both databases, and can neither read the app's
    // tables nor make any of its own until a migration gives it a schema.
    for (const database of ["app", "app_test"]) {
      assert.equal(sql("prj_db_owner", "app_jobs", database, "SELECT 1").out, "1");
    }
    // Named with their schema: without USAGE on public, the jobs user does not
    // even see it, and an unqualified name would only say "does not exist".
    for (const statement of [
      "SELECT * FROM public.notes",
      "CREATE TABLE public.mine (x int)",
      "CREATE SCHEMA q",
    ]) {
      const tried = sql("prj_db_owner", "app_jobs", "app", statement);
      assert.equal(tried.ok, false, `the jobs user could run: ${statement}`);
      assert.match(tried.out, /permission denied/, tried.out);
    }

    // Tests get a database of their own: nothing built by hand is in it.
    assert.ok(sql("prj_db_owner", "app_owner", "app_test", "CREATE TABLE notes (body text)").ok);
    assert.equal(
      sql("prj_db_owner", "app_user", "app_test", "SELECT count(*) FROM notes").out,
      "0",
    );

    // Nothing reaches it from the host: no port is published.
    const ports = execFileSync("docker", [
      "port",
      databaseContainerName("prj_db_owner"),
    ]).toString();
    assert.equal(ports.trim(), "");

    // Another project cannot reach it, by name or by address.
    const neighbour = driver();
    try {
      await neighbour.ensureProject("prj_db_neighbour");
      const address = execFileSync("docker", [
        "inspect",
        databaseContainerName("prj_db_owner"),
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      ])
        .toString()
        .trim();
      for (const host of [databaseContainerName("prj_db_owner"), address]) {
        const probe = await neighbour.exec("prj_db_neighbour", {
          command:
            `node -e "const s=require('net').connect(5432,'${host}');` +
            "s.on('connect',()=>{console.log('REACHED');process.exit(0)});" +
            "s.on('error',e=>{console.log('BLOCKED '+e.message);process.exit(0)});" +
            "setTimeout(()=>{console.log('BLOCKED timeout');process.exit(0)},3000)\"",
        });
        assert.match(probe.stdout, /BLOCKED/, `${host}: ${probe.stdout}${probe.stderr}`);
      }
    } finally {
      await neighbour.dispose().catch(() => undefined);
    }

    // Stopping the preview stops the database; the data survives, and the
    // next command starts it again.
    await owner.stopPreview("prj_db_owner");
    const state = execFileSync("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      databaseContainerName("prj_db_owner"),
    ]).toString();
    assert.equal(state.trim(), "false", "an idle project's database is stopped");
    await owner.exec("prj_db_owner", { command: "true" });
    assert.equal(sql("prj_db_owner", "app_user", "app", "SELECT body FROM notes").out, "kept");

    // Even with the container gone, as after a restart of the machine.
    execFileSync("docker", ["rm", "-f", databaseContainerName("prj_db_owner")]);
    await owner.dispose();
    const next = driver();
    try {
      await next.exec("prj_db_owner", { command: "true" });
      assert.equal(sql("prj_db_owner", "app_user", "app", "SELECT body FROM notes").out, "kept");
    } finally {
      await next.dispose().catch(() => undefined);
    }
  } finally {
    await owner.dispose().catch(() => undefined);
  }
});
