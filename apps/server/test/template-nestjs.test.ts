import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NODE_MAJOR, projectRuntimeSchema } from "@zelyq/core";
import { missingCapabilityMessage } from "../src/services/projects.js";
import { listTemplates, loadTemplate, templateManifest } from "../src/services/templates.js";

/**
 * The NestJS starter as Zelyq offers and scaffolds it. Its own checks (types,
 * lint, tests on a real PostgreSQL, build, the image) run in CI's "NestJS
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

test("it is offered only where a project can have its own PostgreSQL, with a private preview", async () => {
  const offered = (capabilities: string[]) =>
    listTemplates(TEMPLATES, capabilities).then((all) => all.find((t) => t.name === "nestjs"));
  assert.equal(await offered(["managed-runtime-v2"]), undefined);
  const listed = await offered(["managed-runtime-v2", "preview-postgres-v1"]);
  assert.equal(listed?.agentSkill, "nestjs");
  assert.equal(listed?.icon, "nestjs.svg");
  const manifest = await templateManifest(TEMPLATES, "nestjs");
  assert.equal(manifest?.previewAccess, "team", "an API's preview is its data");
});

test("its manifest asks for a database, migrates, and checks what Zelyq checks", async () => {
  const files = await loadTemplate(TEMPLATES, "nestjs", VARS);
  const file = (name: string) => files.find((f) => f.path === name);
  const runtime = projectRuntimeSchema.parse(JSON.parse(file("zelyq.runtime.json")!.content));
  assert.equal(runtime.stack, "nestjs");
  assert.deepEqual(runtime.database, { engine: "postgresql" });
  assert.equal(runtime.migrate?.command, "npm run db:migrate");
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

  // Lock file, .gitignore, settings list; no secrets in the settings list.
  assert.ok(file("package-lock.json"));
  assert.ok(file(".gitignore"), "_gitignore becomes .gitignore");
  const example = file(".env.example")!.content;
  for (const name of ["PORT", "DATABASE_URL", "DATABASE_MIGRATE_URL", "JOBS_DATABASE_URL"]) {
    assert.match(example, new RegExp(`^${name}=`, "m"));
  }
  assert.doesNotMatch(example, /:\/\/[^:\s]+:(?!CHANGE_ME@)[^@\s]+@/, "placeholders only");
});

test("a runtime that cannot run a stack is told what it lacks, not about Python", () => {
  const postgres = missingCapabilityMessage("NestJS API", "preview-postgres-v1");
  assert.match(postgres, /ZELYQ_RUNTIME=container/);
  assert.doesNotMatch(postgres, /Python|uv/);
  assert.match(missingCapabilityMessage("React + Python backend", "react-fastapi-v1"), /uv/);
});
