import assert from "node:assert/strict";
import { test } from "node:test";
import { nextFrame, type TypewriterState } from "../src/lib/use-typewriter";

test("each idea is typed, held, erased, and the next one follows; after the last, the first", () => {
  const examples = ["ab", "c"];
  let state: TypewriterState = { index: 0, shown: 0, phase: "typing" };
  const seen: string[] = [];
  for (let i = 0; i < 14; i++) {
    state = nextFrame(state, examples).state;
    seen.push(
      `${state.index}:${(examples[state.index] ?? "").slice(0, state.shown)}:${state.phase}`,
    );
  }
  assert.deepEqual(seen.slice(0, 7), [
    "0:a:typing",
    "0:ab:typing",
    "0:ab:holding",
    "0:ab:erasing",
    "0:a:erasing",
    "0::erasing",
    "1::typing",
  ]);
  assert.ok(seen.includes("1:c:holding"));
  assert.ok(seen.slice(7).includes("0::typing"), "back to the first idea after the last");
});

test("a whole idea is held long enough to read; typing is quick", () => {
  const holding = nextFrame({ index: 0, shown: 2, phase: "typing" }, ["ab"]);
  assert.equal(holding.state.phase, "holding");
  assert.ok(holding.delay >= 1_500);
  assert.ok(nextFrame({ index: 0, shown: 0, phase: "typing" }, ["ab"]).delay <= 60);
});
