import assert from "node:assert/strict";
import { test } from "node:test";
import type { AvailableProviders } from "@zelyq/core";
import { hasNoAiKey } from "../src/lib/ai-keys";

const answer = (...configured: boolean[]) =>
  ({
    default: "google",
    providers: configured.map((on, index) => ({ id: `p${index}`, configured: on })),
  }) as unknown as AvailableProviders;

test("sending is stopped only when the team is known to have no AI key", () => {
  assert.equal(hasNoAiKey({ data: answer(false, false), isSuccess: true }), true);
  assert.equal(hasNoAiKey({ data: answer(false, true), isSuccess: true }), false);
  // Still loading, or the list could not load: the server decides, the box does not guess.
  assert.equal(hasNoAiKey({ data: undefined, isSuccess: false }), false);
});
