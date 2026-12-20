import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NODE_MAJOR, projectRuntimeSchema } from "@zelyq/core";
import { missingCapabilityMessage } from "../src/services/projects.js";
import { listTemplates, loadTemplate, templateManifest } from "../src/services/templates.js";

/**
 * The NestJS starter as Zelyq offers and scaffolds it: a stack like the others.
 * Its own checks (types, lint, tests, build, the image) run in CI's "NestJS
 * starter" job; this is what Zelyq itself relies on.
 */

const TEMPLATES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "templates",
);
const VARS = { projectName: "Demo App", projectSlug: "demo-app", projectId: "prj_demo" };

test("it is offered by any runtime that runs an API-only stack, with an ordinary preview", async () => {
  const offered = (capabilities: string[]) =>
    listTemplates(TEMPLATES, capabilities).then((all) => all.find((t) => t.name === "nestjs"));
  assert.equal(await offered([]), undefined, "an older runtime host cannot run it");
  const listed = await offered(["managed-runtime-v2"]);
  assert.equal(listed?.agentSkill, "nestjs");
  assert.equal(listed?.icon, "nestjs.svg");
  const manifest = await templateManifest(TEMPLATES, "nestjs");
  assert.equal(manifest?.previewAccess, undefined, "previews work as for every other stack");
});

test("its manifest asks Zelyq for nothing but running it", async () => {
  const files = await loadTemplate(TEMPLATES, "nestjs", VARS);
  const file = (name: string) => files.find((f) => f.path === name);
  const raw = JSON.parse(file("zelyq.runtime.json")!.content);
  assert.equal("database" in raw, false, "no database made by Zelyq");
  const runtime = projectRuntimeSchema.parse(raw);
  assert.equal(runtime.stack, "nestjs");
  assert.equal(runtime.migrate, undefined, "the person's database is migrated only by them");
  assert.deepEqual(
    runtime.services.map((s) => [s.id, s.healthPath]),
    [["backend", "/health"]],
  );
  assert.deepEqual(
    runtime.checks.map((c) => c.name),
    ["Types", "Lint", "Tests", "Build"],
  );

  // Node is named by the template itself, and it is the Node Zelyq builds on.
  assert.equal(file(".nvmrc")?.content.trim(), String(NODE_MAJOR));
  const pkg = JSON.parse(file("package.json")!.content);
  assert.equal(pkg.engines.node, `>=${NODE_MAJOR} <${NODE_MAJOR + 1}`);
  assert.match(file("Dockerfile")!.content, new RegExp(`^FROM node:${NODE_MAJOR}-`, "m"));
  assert.equal(pkg.name, "demo-app", "names are filled in");
  assert.equal(pkg.dependencies["pg-boss"], undefined);

  // Lock file, .gitignore, settings list: one database URL, and no values in it.
  assert.ok(file("package-lock.json"));
  assert.ok(file(".gitignore"), "_gitignore becomes .gitignore");
  const example = file(".env.example")!.content;
  for (const name of ["PORT", "HOST", "DATABASE_URL", "TEST_DATABASE_URL"]) {
    assert.match(example, new RegExp(`^${name}=`, "m"));
  }
  assert.doesNotMatch(example, /^(JOBS_DATABASE_URL|DATABASE_MIGRATE_URL)=/m);
  assert.doesNotMatch(example, /^DATABASE_URL=\S/m, "no database is assumed");
});

test("a runtime that cannot run a stack is told what it lacks, not about Python", () => {
  const older = missingCapabilityMessage("NestJS API", "managed-runtime-v2");
  assert.match(older, /upgrade the runtime host/);
  assert.doesNotMatch(older, /Python|uv/);
  assert.match(missingCapabilityMessage("React + Python backend", "react-fastapi-v1"), /uv/);
});
