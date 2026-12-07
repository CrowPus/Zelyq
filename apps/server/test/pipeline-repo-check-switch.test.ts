import assert from "node:assert/strict";
import { test } from "node:test";
import { repoCheckFromEnv } from "../src/config.js";
import { RepoFiles } from "../src/services/pipelines/repo-files.js";

/**
 * Reading repositories for new pushes: on for a server of its own (it may be one
 * GitHub cannot reach), off on Zelyq Cloud unless asked for, where webhooks arrive
 * and thousands of teams would mean thousands of reads a minute.
 */
test("the repository check is on by default, off by default on Zelyq Cloud", () => {
  assert.equal(repoCheckFromEnv(undefined, false), true);
  assert.equal(repoCheckFromEnv("", false), true);
  assert.equal(repoCheckFromEnv(undefined, true), false);
  assert.equal(repoCheckFromEnv("on", true), true);
  assert.equal(repoCheckFromEnv(" OFF ", false), false);
  assert.throws(() => repoCheckFromEnv("sometimes", false), /on or off/);
});

test("an address git could take for an option is never read", async () => {
  const files = new RepoFiles("file");
  assert.equal(await files.heads("--upload-pack=touch /tmp/zelyq-pwned", null), null);
  assert.equal(await files.heads("-u", null), null);
});
