import assert from "node:assert/strict";
import { test } from "node:test";
import {
  looksOutOfMemory,
  oomKillCount,
  outOfMemoryMessage,
  previewFailureReason,
} from "../src/preview-failure.js";

test("out of memory is recognised in a dev server's log", () => {
  assert.ok(looksOutOfMemory("Starting Metro Bundler\nKilled\n"));
  assert.ok(
    looksOutOfMemory(
      "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory",
    ),
  );
  assert.ok(looksOutOfMemory("npm error signal SIGKILL\nnpm error command sh -c expo start"));
  assert.ok(!looksOutOfMemory("VITE v7 ready in 300 ms\n  Local: http://localhost:4301/"));
  assert.ok(
    !looksOutOfMemory("Process killed the old server"),
    "the word inside a sentence is not it",
  );
});

test("the cgroup's count of memory kills is read", () => {
  assert.equal(oomKillCount("low 0\nhigh 0\nmax 12\noom 3\noom_kill 2\n"), 2);
  assert.equal(oomKillCount("oom_kill_disable 0\nunder_oom 0\noom_kill 1"), 1);
  assert.equal(oomKillCount("nothing here"), null);
});

test("every failure gets a reason word", () => {
  assert.equal(previewFailureReason(outOfMemoryMessage("1500m")), "out_of_memory");
  assert.equal(previewFailureReason("Dependency install failed (exit 1)"), "install_failed");
  assert.equal(previewFailureReason("Dev server did not start listening in time"), "not_listening");
  assert.equal(
    previewFailureReason(
      "The dev server did not open port 4305 within 90 seconds. Its last lines:\nStarting Metro Bundler",
    ),
    "not_listening",
  );
  assert.equal(
    previewFailureReason("The dev server started on port 9999, not the 4301 Zelyq assigned it."),
    "wrong_port",
  );
  assert.equal(previewFailureReason("The dev server stopped while starting."), "exited");
  assert.equal(previewFailureReason(null), "error");
  assert.match(outOfMemoryMessage("1500m"), /each app gets 1500m here/);
});
