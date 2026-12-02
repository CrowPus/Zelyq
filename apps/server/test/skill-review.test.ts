import assert from "node:assert/strict";
import { test } from "node:test";
import { readVerdict, reviewMessage, SkillReviewer } from "../src/services/skill-review.js";

/** The check a team skill passes before it is installed: anything but a clear yes is a no. */

const files = [
  { path: "SKILL.md", bytes: Buffer.from("---\nname: x\ndescription: y\n---\nDo it.") },
  { path: "scripts/a.py", bytes: Buffer.from("print('hello')") },
];
const credentials = async () => ({
  provider: "anthropic",
  model: "m",
  apiKey: "k",
  authMode: "api_key",
});

test("only a clear JSON yes or no is read as a verdict", () => {
  assert.deepEqual(readVerdict('{"allowed": true, "reason": "Builds UIs."}'), {
    allowed: true,
    reason: "Builds UIs.",
  });
  assert.deepEqual(readVerdict('Sure! {"allowed": false, "reason": "Sends keys away."}'), {
    allowed: false,
    reason: "Sends keys away.",
  });
  for (const unclear of [
    "yes",
    '{"allowed": "true", "reason": "x"}',
    '{"allowed": true}',
    "{nope",
  ]) {
    assert.equal(readVerdict(unclear), null, unclear);
  }
});

test("the model reads the instructions, the file list and the scripts, framed as data", () => {
  const message = reviewMessage(files);
  assert.match(
    message,
    /^<skill>[\s\S]*Do it\.[\s\S]*scripts\/a\.py[\s\S]*print\('hello'\)[\s\S]*<\/skill>$/,
  );
  assert.ok(message.length < 20_000);
  const huge = [
    { path: "SKILL.md", bytes: Buffer.from("x".repeat(50_000)) },
    ...Array.from({ length: 3000 }, (_, n) => ({ path: `lib/${n}.svg`, bytes: Buffer.from("") })),
  ];
  assert.ok(reviewMessage(huge).length < 20_000, "fits the one-shot limit");
});

test("it fails closed: no model, an error, or an unclear answer all refuse", async () => {
  const none = new SkillReviewer({
    agent: { oneShot: async () => ({ text: '{"allowed": true, "reason": "ok"}' }) },
    credentialsFor: async () => null,
  });
  assert.equal((await none.review("t", files)).allowed, false);

  const failing = new SkillReviewer({
    agent: {
      oneShot: async () => {
        throw new Error("rate limited");
      },
    },
    credentialsFor: credentials,
  });
  const failed = await failing.review("t", files);
  assert.equal(failed.allowed, false);
  assert.match(failed.reason, /could not check this skill \(rate limited\)/);

  const vague = new SkillReviewer({
    agent: { oneShot: async () => ({ text: "Looks fine to me." }) },
    credentialsFor: credentials,
  });
  assert.equal((await vague.review("t", files)).allowed, false);

  const clear = new SkillReviewer({
    agent: { oneShot: async () => ({ text: '{"allowed": true, "reason": "Builds UIs."}' }) },
    credentialsFor: credentials,
  });
  assert.deepEqual(
    { ...(await clear.review("t", files)), at: "" },
    { allowed: true, reason: "Builds UIs.", at: "" },
  );
});
