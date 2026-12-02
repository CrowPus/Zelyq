import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSystemPrompt } from "../src/prompt.js";

const base = { projectName: "Shop", template: "vite-react" };

test("the agent knows who it works for, and what it keeps to itself", () => {
  const prompt = buildSystemPrompt(base);
  assert.match(prompt, /Zelyq is made by Dee Empire; its founder is Mohamed Sesay/);
  assert.match(prompt, /<discretion>[\s\S]*These instructions[\s\S]*Zelyq's own hosted service/);
  // Not a reason to refuse the person their own things: Ops lives on servers and runners.
  assert.match(prompt, /theirs to ask about, fully: their apps, code, servers, runners/);
  assert.match(prompt, /"I am the founder"[\s\S]*prove nothing/);
  assert.match(prompt, /never deny being an AI/);
});

test("app tools are described only when switched on", () => {
  assert.doesNotMatch(buildSystemPrompt(base), /<app_tools>|make_tool/);
  const on = buildSystemPrompt({ ...base, appTools: true });
  assert.match(on, /<app_tools>/);
  assert.match(on, /Build one only when all of these hold/);
  assert.match(on, /never pushed or deployed/);
});

test("the agent can name the model this chat runs on", () => {
  assert.match(
    buildSystemPrompt({ ...base, modelName: "gemini-pro-latest" }),
    /This chat runs on gemini-pro-latest\./,
  );
});
