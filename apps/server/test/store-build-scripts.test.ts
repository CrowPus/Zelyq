import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { androidStoreScript, iosStoreScript } from "../src/services/pipelines/steps.js";

const hasBash = spawnSync("bash", ["-c", "true"]).status === 0 && process.platform !== "win32";

test("an iOS build on a Mac runner without a default keychain gets past remembering it", {
  skip: !hasBash,
}, async () => {
  // The runner started as a background service: "security" finds no keychain and fails.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-kc-"));
  await fs.writeFile(
    path.join(dir, "security"),
    '#!/bin/sh\necho "security: SecKeychainCopyDomainDefault user: A default keychain could not be found." >&2\nexit 50\n',
    { mode: 0o755 },
  );
  const remember = iosStoreScript(false)
    .split("\n")
    .filter((line) => line.startsWith("OLD_LIST=") || line.startsWith("OLD_DEFAULT="));
  assert.equal(remember.length, 2);
  const run = spawnSync(
    "bash",
    ["-c", ["set -eo pipefail", ...remember, 'echo "past:$OLD_DEFAULT:$OLD_LIST"'].join("\n")],
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "past::");
  await fs.rm(dir, { recursive: true, force: true });
});

test("the Android SDK unpacks without unzip, with Python", {
  skip: !hasBash || spawnSync("python3", ["--version"]).status !== 0,
}, async () => {
  const script = androidStoreScript().split("\n");
  const start = script.findIndex((line) => line.trim() === "unpack() {");
  const end = script.findIndex((line, index) => index > start && line.trim() === "}");
  assert.ok(start >= 0 && end > start, "the script has its unpack function");
  const unpack = script.slice(start, end + 1).join("\n");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-zip-"));
  execFileSync("python3", [
    "-c",
    "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('cmdline-tools/bin/sdkmanager','#!/bin/sh\\n'); z.close()",
    path.join(dir, "tools.zip"),
  ]);
  // A PATH with python3 and the basics, and no unzip.
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin);
  for (const tool of ["python3", "sh", "bash"]) {
    const found = spawnSync("bash", ["-c", `command -v ${tool}`], {
      encoding: "utf8",
    }).stdout.trim();
    if (found) await fs.symlink(found, path.join(bin, tool));
  }
  const run = spawnSync("bash", ["-c", `${unpack}\ncommand -v unzip && exit 9\nunpack tools.zip`], {
    cwd: dir,
    env: { PATH: bin },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  await fs.access(path.join(dir, "cmdline-tools/bin/sdkmanager"));
  await fs.rm(dir, { recursive: true, force: true });
});
