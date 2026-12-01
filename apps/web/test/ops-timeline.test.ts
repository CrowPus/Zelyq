import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpsMessage, OpsTrailEntry } from "@zelyq/core";
import { buildTimeline } from "../src/lib/ops-timeline";

const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, second)).toISOString();
const message = (id: string, role: OpsMessage["role"], second: number, text = id): OpsMessage => ({
  id,
  role,
  author: role === "person" ? "Mohamed" : role === "ops" ? "Ops" : null,
  text,
  at: at(second),
});
const entry = (
  second: number | null,
  text: string,
  kind: OpsTrailEntry["kind"] = "look",
  ok: boolean | null = true,
): OpsTrailEntry => ({ at: second === null ? null : at(second), text, kind, ok, ms: 400 });

test("each answer carries the work that led to it, repeats folded, failures counted", () => {
  const timeline = buildTimeline({
    messages: [message("ask", "person", 0), message("answer", "ops", 20)],
    trail: [
      entry(2, "Look at the team's connected services"),
      entry(3, "Look at the team's connected services"),
      entry(5, "Look at the team's pipelines", "look", false),
    ],
    steps: [],
  });
  assert.deepEqual(
    timeline.items.map((item) => item.type),
    ["message", "message"],
  );
  const answer = timeline.items[1];
  assert.ok(answer?.type === "message" && answer.work);
  assert.equal(answer.work.steps, 3);
  assert.equal(answer.work.failed, 1);
  assert.deepEqual(
    answer.work.lines.map((line) => [line.text, line.times]),
    [
      ["Look at the team's connected services", 2],
      ["Look at the team's pipelines", 1],
    ],
  );
  assert.equal(answer.work.from, at(2));
  assert.equal(answer.work.to, at(20));
  assert.equal(timeline.current, null);
});

test("the plan sits after the answer that proposed it; the approval is an event after it", () => {
  const timeline = buildTimeline({
    messages: [
      message("ask", "person", 0),
      message("first", "ops", 5),
      message("again", "person", 10),
      message("plan-answer", "ops", 20),
      message("approved", "system", 30, "Mohamed approved the plan."),
    ],
    trail: [
      entry(12, "Look at the team's connected services"),
      entry(15, "Proposed a plan", "plan"),
    ],
    steps: [{} as never],
  });
  assert.deepEqual(
    timeline.items.map((item) =>
      item.type === "plan" ? "plan" : item.type === "work" ? "work" : item.message.id,
    ),
    ["ask", "first", "again", "plan-answer", "plan", "approved"],
  );
});

test("work after the last message is Ops at work now; older untimed lines are kept apart", () => {
  const timeline = buildTimeline({
    messages: [message("ask", "person", 0)],
    trail: [entry(null, "Looked at Shop"), entry(4, "Add bai-bureh.com to Resend", "change")],
    steps: [],
  });
  assert.equal(timeline.current?.lines[0]?.text, "Add bai-bureh.com to Resend");
  assert.equal(timeline.earlier?.lines[0]?.text, "Looked at Shop");
  assert.deepEqual(
    timeline.items.map((item) => item.type),
    ["message"],
  );
});

test("work that ended in no answer stays where it happened, before the next message", () => {
  const timeline = buildTimeline({
    messages: [message("ask", "person", 0), message("stopped", "system", 10, "Ops stopped.")],
    trail: [entry(3, "Look at the apps' databases")],
    steps: [],
  });
  assert.deepEqual(
    timeline.items.map((item) => item.type),
    ["message", "work", "event"],
  );
});

test("a plain 'Finished' is left out; a job that could not finish is shown", () => {
  const timeline = buildTimeline({
    messages: [message("ask", "person", 0), message("answer", "ops", 20)],
    trail: [
      entry(2, "Add bai-bureh.com to Resend", "change"),
      entry(3, "Finished", "finish"),
      entry(4, "Finished: could not complete it", "finish", false),
    ],
    steps: [],
  });
  const answer = timeline.items[1];
  assert.ok(answer?.type === "message" && answer.work);
  assert.deepEqual(
    answer.work.lines.map((line) => line.text),
    ["Add bai-bureh.com to Resend", "Finished: could not complete it"],
  );
});

test("a proposal that was turned down does not move the plan card", () => {
  const timeline = buildTimeline({
    messages: [
      message("ask", "person", 0),
      message("plan-answer", "ops", 10),
      message("more", "person", 20),
      message("later", "ops", 30),
    ],
    trail: [entry(5, "Proposed a plan", "plan"), entry(25, "Proposed a plan", "plan", false)],
    steps: [{} as never],
  });
  assert.deepEqual(
    timeline.items.map((item) =>
      item.type === "plan" ? "plan" : item.type === "work" ? "work" : item.message.id,
    ),
    ["ask", "plan-answer", "plan", "more", "later"],
  );
});
