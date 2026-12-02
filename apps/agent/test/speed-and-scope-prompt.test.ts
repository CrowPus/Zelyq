import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSystemPrompt, withFirstBuild } from "../src/prompt.js";

// Found in a real run: "change the page title" on a new app also rewrote the README and added a
// meta description, because the first-build guidance asked for both on any first message.
test("a small first request is just that change; the extras are for building the app", () => {
  const first = withFirstBuild("Change the page title to 'Bakery Prices'.");
  assert.match(first, /one small, specific change[\s\S]*make exactly that change and nothing else/);
  assert.match(first, /When this message builds the app, also set[\s\S]*README/);
});

// The automatic check already runs the typecheck and loads the page; the agent repeating it, or
// restarting a preview that reloads by itself, is time the person waits for nothing.
test("the agent knows what Zelyq checks for it, so it does not repeat it", () => {
  const prompt = buildSystemPrompt({ projectName: "Shop", template: "vite-react" });
  assert.match(prompt, /Zelyq does part of that for you/);
  assert.match(prompt, /do not run the typecheck or build yourself just to finish/);
  assert.match(prompt, /do not restart a running preview to see an edit/);
});
