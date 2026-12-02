import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runMigrations } from "@zelyq/db";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { parseGithubSource, TeamSkillService } from "../src/services/team-skills.js";

/**
 * Skills a team installs from a GitHub repository (the folders Claude Code installs) or a folder,
 * against a stand-in GitHub that serves real tarballs, and the routes that guard them.
 */

const tmp = path.join(os.tmpdir(), `zelyq-team-skills-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const LONG = `${"deep-folder-name/".repeat(7)}notes.md`;

const skillMd = (name: string, description: string, body = "Do the thing well.") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

/** One commit of the stand-in repository: path → text. */
const COMMIT_1: Record<string, string> = {
  "README.md": "# A skills repo",
  ".claude-plugin/marketplace.json": "{}",
  "skills/pdf/SKILL.md": skillMd("pdf-tools", "Read and fill PDF files."),
  "skills/pdf/reference.md": "PDF reference v1",
  [`skills/pdf/${LONG}`]: "a file with a long path",
  "skills/pdf/forms/SKILL.md": skillMd("pdf-forms", "Fill PDF forms."),
  "skills/broken/SKILL.md": "---\nname: broken\n---\n\nno description\n",
  "node_modules/thing/SKILL.md": skillMd("ignored", "Never offered."),
  ".github/SKILL.md": skillMd("hidden", "Never offered either."),
  ".claude/skills/house/SKILL.md": skillMd("house-rules", "Kept where Claude Code keeps skills."),
  "skills/wordy/SKILL.md": skillMd("wordy", "x".repeat(2100)),
};
const COMMIT_2: Record<string, string> = {
  ...COMMIT_1,
  "skills/pdf/reference.md": "PDF reference v2",
};
const SHA_1 = "1".repeat(40);
const SHA_2 = "2".repeat(40);

let github: http.Server;
let githubApi = "";
let branchAt = SHA_1;
let seenAuth: string | undefined;
const tarballs = new Map<string, Buffer>();

/** A tarball as GitHub makes one: every path under "<owner>-<repo>-<sha>/", pax headers. */
async function tarball(files: Record<string, string>, sha: string): Promise<Buffer> {
  const dir = path.join(tmp, `tar-${sha}`);
  const top = `acme-skills-${sha.slice(0, 7)}`;
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, top, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const out = path.join(tmp, `${sha}.tar.gz`);
  execFileSync("tar", ["--format=pax", "-czf", out, "-C", dir, top]);
  return fs.readFile(out);
}

before(async () => {
  await fs.mkdir(tmp, { recursive: true });
  tarballs.set(SHA_1, await tarball(COMMIT_1, SHA_1));
  tarballs.set(SHA_2, await tarball(COMMIT_2, SHA_2));
  github = http.createServer((request, response) => {
    seenAuth = request.headers.authorization;
    const url = request.url ?? "";
    if (url.startsWith("/repos/acme/private") && request.headers.authorization !== "Bearer t0k") {
      response.writeHead(404).end();
      return;
    }
    const repo = url.match(/^\/repos\/acme\/(skills|private)(.*)$/);
    if (!repo) {
      response.writeHead(404).end();
      return;
    }
    const rest = repo[2] ?? "";
    if (rest === "") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ default_branch: "main" }));
    } else if (rest.startsWith("/commits/")) {
      response.writeHead(200).end(branchAt);
    } else if (rest.startsWith("/tarball/")) {
      const body = tarballs.get(rest.slice("/tarball/".length));
      if (!body) response.writeHead(404).end();
      else response.writeHead(200, { "content-type": "application/gzip" }).end(body);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
  githubApi = `http://127.0.0.1:${(github.address() as net.AddressInfo).port}`;
});

after(async () => {
  github?.close();
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const service = (name: string, token: string | null = null) =>
  new TeamSkillService(path.join(tmp, name), { githubApi, githubToken: async () => token });

test("a pasted repository address is read the ways people paste it", () => {
  const cases: Array<[string, { owner: string; repo: string; ref: string | null; path: string }]> =
    [
      ["acme/skills", { owner: "acme", repo: "skills", ref: null, path: "" }],
      ["https://github.com/acme/skills", { owner: "acme", repo: "skills", ref: null, path: "" }],
      ["github.com/acme/skills.git", { owner: "acme", repo: "skills", ref: null, path: "" }],
      ["git@github.com:acme/skills.git", { owner: "acme", repo: "skills", ref: null, path: "" }],
      [
        "https://github.com/acme/skills/tree/main/skills/pdf",
        { owner: "acme", repo: "skills", ref: "main", path: "skills/pdf" },
      ],
      [
        "https://github.com/acme/skills/blob/v2/skills/pdf/SKILL.md",
        { owner: "acme", repo: "skills", ref: "v2", path: "skills/pdf" },
      ],
    ];
  for (const [input, expected] of cases)
    assert.deepEqual(parseGithubSource(input), expected, input);
  for (const bad of [
    "https://gitlab.com/acme/skills",
    "acme",
    "https://github.com/../skills",
    "../skills",
    "https://github.com/acme/skills/tree/main/../../etc",
    "https://github.com/acme/skills/blob/main/README.md",
    "https://github.com/acme/skills/issues/1",
  ]) {
    assert.throws(() => parseGithubSource(bad), /not a GitHub repository/, bad);
  }
});

test("a preview lists every skill folder in the repository, and says why one cannot be installed", async () => {
  const preview = await service("preview").preview("team1", "acme/skills");
  assert.equal(preview.repo, "acme/skills");
  assert.equal(preview.ref, "main");
  assert.equal(preview.commit, SHA_1);
  assert.deepEqual(
    preview.skills.map((s) => [s.path, s.name, s.fileCount]),
    [
      // Where Claude Code keeps a project's skills; other hidden folders are skipped.
      [".claude/skills/house", "house-rules", 1],
      ["skills/pdf", "pdf-tools", 3],
      ["skills/pdf/forms", "pdf-forms", 1],
    ],
  );
  assert.deepEqual(
    preview.skipped.map((s) => s.path),
    ["skills/broken", "skills/wordy"],
  );
  assert.match(preview.skipped[0]!.reason, /description/);
  // A description is in every chat's instructions, so a long one is refused.
  assert.match(preview.skipped[1]!.reason, /over 2000 characters/);
});

test("a hidden folder pasted by address is read", async () => {
  const preview = await service("dot").preview(
    "team1",
    "https://github.com/acme/skills/tree/main/.claude/skills/house",
  );
  assert.deepEqual(
    preview.skills.map((s) => s.name),
    ["house-rules"],
  );
});

test("a team reads one repository at a time", async () => {
  const skills = service("busy");
  const results = await Promise.allSettled([
    skills.preview("team1", "acme/skills"),
    skills.preview("team1", "acme/skills"),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "rejected"],
  );
  assert.match(String((results[1] as PromiseRejectedResult).reason), /already reading/);
  // Another team is not held up by it, and the first team can read again once it is done.
  await skills.preview("team1", "acme/skills");
});

test("an update that cannot be written leaves the installed version", async () => {
  const skills = service("swap");
  await skills.upload("team1", null, [
    { path: "SKILL.md", bytes: Buffer.from(skillMd("steady", "Stays put.")) },
    { path: "notes.md", bytes: Buffer.from("version one") },
  ]);
  await assert.rejects(
    skills.upload("team1", null, [
      { path: "SKILL.md", bytes: Buffer.from(skillMd("steady", "Stays put.")) },
      { path: "a", bytes: Buffer.from("a file") },
      { path: "a/b", bytes: Buffer.from("and a folder of the same name") },
    ]),
  );
  const dir = path.join(skills.skillsDir("team1"), "steady");
  assert.equal(await fs.readFile(path.join(dir, "notes.md"), "utf8"), "version one");
  assert.deepEqual(
    (await skills.list("team1")).map((s) => s.name),
    ["steady"],
  );
  // Nothing half-written is left beside it.
  assert.deepEqual(await fs.readdir(skills.skillsDir("team1")), ["steady"]);
});

test("a folder address offers only the skills inside it", async () => {
  const preview = await service("folder").preview(
    "team1",
    "https://github.com/acme/skills/tree/main/skills/pdf/forms",
  );
  assert.deepEqual(
    preview.skills.map((s) => s.name),
    ["pdf-forms"],
  );
  await assert.rejects(
    service("folder").preview("team1", "https://github.com/acme/skills/tree/main/docs"),
    /no SKILL\.md in docs/,
  );
});

test("installing writes the chosen skills with where they came from; updating follows the branch", async () => {
  const skills = service("install");
  const installed = await skills.installFromGithub("team1", "usr_1", {
    source: "acme/skills",
    commit: SHA_1,
    paths: ["skills/pdf"],
  });
  assert.deepEqual(
    installed.map((s) => s.name),
    ["pdf-tools"],
  );
  assert.deepEqual(installed[0]!.source, {
    kind: "github",
    repo: "acme/skills",
    ref: "main",
    path: "skills/pdf",
    commit: SHA_1,
  });
  const dir = skills.skillsDir("team1");
  assert.equal(
    await fs.readFile(path.join(dir, "pdf-tools", "reference.md"), "utf8"),
    "PDF reference v1",
  );
  assert.equal(
    await fs.readFile(path.join(dir, "pdf-tools", LONG), "utf8"),
    "a file with a long path",
  );
  // The nested skill is its own; the outer one does not carry its files.
  await assert.rejects(fs.stat(path.join(dir, "pdf-tools", "forms")));

  const session1 = await skills.forSession("team1");
  assert.equal(session1?.dir, dir);

  // Nothing new on the branch: nothing changes.
  assert.equal((await skills.update("team1", "usr_1", "pdf-tools")).changed, false);
  branchAt = SHA_2;
  try {
    const updated = await skills.update("team1", "usr_1", "pdf-tools");
    assert.equal(updated.changed, true);
    assert.equal(updated.skill.source.kind === "github" && updated.skill.source.commit, SHA_2);
    assert.equal(
      await fs.readFile(path.join(dir, "pdf-tools", "reference.md"), "utf8"),
      "PDF reference v2",
    );
  } finally {
    branchAt = SHA_1;
  }
  // The chat sees the change: the fingerprint moved.
  assert.notEqual((await skills.forSession("team1"))?.digest, session1?.digest);

  // Another team has none of it.
  assert.deepEqual(await skills.list("team2"), []);
  assert.equal(await skills.forSession("team2"), null);

  await skills.remove("team1", "pdf-tools");
  assert.deepEqual(await skills.list("team1"), []);
  await assert.rejects(skills.remove("team1", "pdf-tools"), /not found/i);
});

test("a folder that is not in the repository, or a skill that cannot be installed, is refused", async () => {
  const skills = service("refuse");
  await assert.rejects(
    skills.installFromGithub("team1", null, {
      source: "acme/skills",
      commit: SHA_1,
      paths: ["skills/nothing"],
    }),
    /no skill in "skills\/nothing"/,
  );
  await assert.rejects(
    skills.installFromGithub("team1", null, {
      source: "acme/skills",
      commit: SHA_1,
      paths: ["skills/broken"],
    }),
    /description/,
  );
  assert.deepEqual(await skills.list("team1"), []);
});

test("a private repository is read with the team's GitHub connection, and named plainly without one", async () => {
  await assert.rejects(
    service("private-none").preview("team1", "acme/private"),
    /not found.*connect/s,
  );
  const preview = await service("private", "t0k").preview("team1", "acme/private");
  assert.equal(seenAuth, "Bearer t0k");
  assert.equal(preview.skills.length, 3);
});

test("an uploaded folder is a team skill too, and cannot be updated from GitHub", async () => {
  const skills = service("upload");
  const skill = await skills.upload("team1", "usr_1", [
    { path: "SKILL.md", bytes: Buffer.from(skillMd("house-style", "How we write copy.")) },
  ]);
  assert.equal(skill.source.kind, "upload");
  await assert.rejects(skills.update("team1", "usr_1", "house-style"), /uploaded/);
});

// --- Routes -----------------------------------------------------------------

const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "team-skills.db")}`,
  agentUrl: "http://127.0.0.1:59998",
  provider: "anthropic",
  model: "claude-opus-5",
  effort: "high",
  allowRegistration: true,
  sessionTtlDays: 30,
  templatesDir: path.join(repoRoot, "templates"),
  webDir: null,
  secretKey: undefined,
  secretKeyFile: path.join(tmp, "secret.key"),
  attachmentsDir: path.join(tmp, "attachments"),
  uploadedSkillsDir: path.join(tmp, "skills"),
  teamSkillsDir: path.join(tmp, "team-skills"),
  runtime: {
    kind: "local",
    workspaceDir: path.join(tmp, "workspace"),
    execTimeoutMs: 30_000,
    previewPortRange: [4996, 4999],
    previewHost: "127.0.0.1",
  },
};

let server: ZelyqServer;

async function register(email: string): Promise<string> {
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, name: email.split("@")[0], password: "correct-horse-battery" },
  });
  assert.equal(response.statusCode, 201, response.body);
  return `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
}

const call = (cookie: string, method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) =>
  server.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

test("routes: a team's admin installs and removes; its members see the list; other teams see nothing", async () => {
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  const owner = await register("owner@example.com");
  const viewer = await register("viewer@example.com");
  const outsider = await register("outsider@example.com");
  const teamId = (await call(owner, "GET", "/api/teams")).json().teams[0].id;
  const added = await call(owner, "POST", `/api/teams/${teamId}/members`, {
    email: "viewer@example.com",
    role: "viewer",
  });
  assert.equal(added.statusCode, 201, added.body);

  const files = [
    {
      path: "SKILL.md",
      data: Buffer.from(skillMd("house-style", "How we write copy.")).toString("base64"),
    },
    { path: "references/tone.md", data: Buffer.from("Warm, short.").toString("base64") },
  ];
  const skills = `/api/teams/${teamId}/skills`;
  assert.equal((await call(viewer, "POST", `${skills}/upload`, { files })).statusCode, 403);
  assert.equal((await call(outsider, "POST", `${skills}/upload`, { files })).statusCode, 404);
  const uploaded = await call(owner, "POST", `${skills}/upload`, { files });
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  assert.equal(uploaded.json().skill.fileCount, 2);

  const listed = await call(viewer, "GET", skills);
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(
    listed.json().skills.map((s: { name: string }) => s.name),
    ["house-style"],
  );
  assert.equal((await call(outsider, "GET", skills)).statusCode, 404);
  assert.equal(
    (await call(viewer, "POST", `${skills}/github/preview`, { source: "acme/skills" })).statusCode,
    403,
  );
  assert.equal(
    (await call(owner, "POST", `${skills}/github/preview`, { source: "not a repo" })).statusCode,
    400,
  );
  assert.equal(
    (await call(owner, "POST", `${skills}/upload`, { files: [{ path: "../x", data: "eA==" }] }))
      .statusCode,
    400,
  );

  assert.equal((await call(viewer, "DELETE", `${skills}/house-style`)).statusCode, 403);
  assert.equal((await call(owner, "DELETE", `${skills}/house-style`)).statusCode, 204);
  assert.deepEqual((await call(owner, "GET", skills)).json().skills, []);
  assert.equal((await call(owner, "DELETE", `${skills}/house-style`)).statusCode, 404);

  // A team that goes takes its skills with it.
  const outsiderTeam = (await call(outsider, "GET", "/api/teams")).json().teams[0].id;
  const own = await call(outsider, "POST", `/api/teams/${outsiderTeam}/skills/upload`, { files });
  assert.equal(own.statusCode, 201, own.body);
  const folder = path.join(config.teamSkillsDir!, outsiderTeam);
  await fs.stat(folder);
  const gone = await server.app.inject({
    method: "DELETE",
    url: "/api/auth/me",
    headers: { cookie: outsider },
    payload: { password: "correct-horse-battery" },
  });
  assert.equal(gone.statusCode, 204, gone.body);
  await assert.rejects(fs.stat(folder), "the deleted team's skills are gone");
});
