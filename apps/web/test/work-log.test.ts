import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolCall } from "@zelyq/core";
import {
  runningStep,
  shotLabel,
  shotsOf,
  spoken,
  stepWords,
  workedMs,
} from "../src/lib/work-log.js";

const call = (over: Partial<ToolCall>): ToolCall => ({
  id: "c",
  name: "read_file",
  input: {},
  ...over,
});

test("how long a reply worked: first step's start to last step's end", () => {
  const calls = [
    call({ startedAt: "2026-12-01T21:00:00.000Z", durationMs: 2_000, result: "" }),
    call({ startedAt: "2026-12-01T21:03:00.000Z", durationMs: 12_000, result: "" }),
  ];
  assert.equal(workedMs(calls), 192_000);
  assert.equal(spoken(192_000), "3 m 12 s");
  assert.equal(spoken(48_000), "48 s");
  assert.equal(workedMs([call({})]), null, "older replies carry no times: no made-up duration");
  // Thinking before the first step counts: the reply began before it.
  assert.equal(workedMs(calls, "2026-12-01T20:59:30.000Z"), 222_000);
});

test("a step in plain words, not a tool name", () => {
  assert.equal(
    stepWords(call({ name: "edit_file", input: { path: "src/index.css" } })),
    "Editing src/index.css",
  );
  assert.equal(
    stepWords(call({ name: "run_command", input: { command: "npm test 2>&1 | tail -7" } })),
    "Running the tests",
  );
  assert.equal(
    stepWords(call({ name: "run_command", input: { command: "npm run typecheck" } })),
    "Checking the code",
  );
  assert.equal(stepWords(call({ name: "test_responsive_layout" })), "Checking the page");
  assert.equal(stepWords(call({ name: "something_new" })), "Working");
  assert.equal(
    stepWords(call({ name: "make_tool", input: { name: "shout" } })),
    "Making a tool: shout",
  );
  assert.equal(stepWords(call({ name: "app_shout" })), "Using its tool shout");
  assert.equal(
    stepWords(call({ name: "make_skill", input: { name: "work-section-motion" } })),
    "Saving what it learned: work-section-motion",
  );
  assert.equal(
    stepWords(call({ name: "use_app_skill", input: { name: "work-section-motion" } })),
    "Reading its notes: work-section-motion",
  );
});

test("what it is doing now is the step without a result", () => {
  const calls = [call({ id: "a", result: "ok" }), call({ id: "b", name: "start_preview" })];
  assert.equal(runningStep(calls)?.id, "b");
  assert.equal(runningStep([call({ result: "ok" })]), null, "between steps: thinking");
});

test("pictures: only stored ones, labelled by the screen they were taken at", () => {
  const calls = [
    call({
      shots: [
        { id: "att_1", width: 375, height: 800 },
        { width: 1280, height: 800, data: "still on its way" },
      ],
    }),
    call({ shots: [{ id: "att_2", width: 1280, height: 800, path: "/cart" }] }),
  ];
  assert.deepEqual(
    shotsOf(calls).map((shot) => shot.id),
    ["att_1", "att_2"],
  );
  assert.equal(shotLabel({ width: 375 }), "Phone · 375 px");
  assert.equal(shotLabel({ width: 768 }), "Tablet · 768 px");
  assert.equal(shotLabel({ width: 1280, path: "/cart" }), "Desktop · 1280 px · /cart");
});
