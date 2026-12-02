import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BLIND_EDITS_ALLOWED, BlindLayoutGuard, visualComplaint } from "../src/blind-layout.js";
import type { AgentConfig } from "../src/config.js";
import { replyDrift } from "../src/drift.js";
import { longChatThreshold } from "../src/long-chat.js";
import type {
  Conversation,
  ModelProvider,
  ProviderEvent,
  TurnResult,
} from "../src/providers/index.js";
import { buildAgentServer } from "../src/server.js";
import { untestedClaim } from "../src/tested-claim.js";

/**
 * A reply that goes off course is taken back and tried once more; a second time ends the turn
 * with what the person can do. Production, 2026-12: a Gemini reply on a very long chat reasoned
 * aloud for pages ("Wait! … Ah! …") and then ran into a news article ending in "Also Read: …
 * Share it Let Friends Know". This reply is made up in the same shape.
 */
const THINKING_ALOUD = [
  "The problem is the line isn't drawn. Wait, I see the black segments. That's the SVG path!",
  "Ah! strokeDasharray is applied, but the progress goes from 0 to 1 over the whole section.",
  "Wait! vector-effect causes the dash array to be in screen units. Let's check the overlay.",
  "Wait, the children are inside the flex container, not inside the image's wrapper.",
  "Hmm, if it is absolute without top and left it is centred. Let's check App.tsx!",
  "Wait! The wrapper has no size. Ah! Let's give it inset 0 and margin auto.",
  "Wait, I'm not seeing ANY content of the composition. Why? Let's check App.tsx!",
].join("\n\n");
const NEWS = [
  "The governor, who is billed for inauguration next month for a second term, has said there",
  "would be no elaborate ceremony in view of the harsh economic reality in the state.",
  "",
  "He made the disclosure at a media briefing on Friday at the Government House.",
  "",
  "<strong>Also Read:</strong>",
  "",
  "Share it Let Friends Know",
].join("\n");

test("the detector: the production shapes are caught", () => {
  assert.equal(replyDrift(THINKING_ALOUD), "thinking_aloud");
  assert.equal(replyDrift(`Checking the layout.\n\n${NEWS}`), "web_text");
  const loop = "I will now update the header component to use the new tokens.\n".repeat(5);
  assert.equal(replyDrift(loop), "repeating");
});

test("the detector: ordinary replies are left alone", () => {
  for (const reply of [
    "Built the shop: a product grid, a cart drawer and checkout. Wait times on the API are handled with a spinner.",
    "Ah, that was the port. Fixed it, and the preview loads. Wait for the build to finish, then reload.",
    "Added the blog. Each post ends with a related list:\n\n```tsx\n<h3>Also Read:</h3>\n<button>Share it, Let Friends Know</button>\n```\n\nIt shows three posts.",
    "Changed:\n- src/App.tsx\n- src/App.tsx\n- src/App.tsx",
    "The footer now says `© 2026 Shop. All rights reserved.` as you asked.",
    "The footer now reads:\n\n© 2026 Acme Studio. All rights reserved.",
    Array.from(
      { length: 4 },
      (_, i) => `| Page ${i} | Status |\n|------------|-----------|\n| Home | done |`,
    ).join("\n\n"),
    "──────────────────────────────\n".repeat(5),
  ]) {
    assert.equal(replyDrift(reply), null, reply);
  }
});

type Step = { events: ProviderEvent[]; result: TurnResult };
const usage = { inputTokens: 1, outputTokens: 1 };
/** Streams `text` in small pieces, the way a provider does. */
const streamed = (text: string): Step => ({
  events: (text.match(/[\s\S]{1,80}/g) ?? []).map((piece) => ({ type: "text", text: piece })),
  result: { toolCalls: [], stopReason: "end_turn", usage },
});

async function run(script: Step[], message = "the line is not drawn") {
  let i = 0;
  const told: string[] = [];
  const conversation: Conversation = {
    addUserMessage: (text: string) => {
      told.push(text);
    },
    addToolResults: () => undefined,
    async *stream() {
      const step = script[Math.min(i++, script.length - 1)] as Step;
      for (const event of step.events) yield event;
      return step.result;
    },
  };
  const provider = {
    id: "google",
    model: "scripted",
    createConversation: () => conversation,
  } as unknown as ModelProvider;
  const workspaceDir = path.join(os.tmpdir(), `zelyq-drift-${Date.now()}-${Math.random()}`);
  const config: AgentConfig = {
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
    isProduction: true,
    corsOrigin: ["*"],
    provider: "anthropic",
    model: "scripted",
    effort: "high",
    apiKey: "test-key",
    maxTurnIterations: 12,
    runtime: {
      kind: "local",
      workspaceDir,
      execTimeoutMs: 20_000,
      previewPortRange: [4960, 4969],
      previewHost: "127.0.0.1",
    },
  };
  const server = buildAgentServer(config, { providerFactory: () => provider });
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const addr = server.app.server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  try {
    await fetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "ses_d", projectId: "prj_d" }),
    });
    const res = await fetch(`${base}/sessions/ses_d/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message }),
    });
    const events = (await res.text())
      .split("\n\n")
      .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
      .filter((l): l is string => Boolean(l))
      .map((l) => JSON.parse(l.slice(6))) as Array<{ type: string; [k: string]: unknown }>;
    // What the person ends up seeing: every piece, minus every take-back.
    let seen = "";
    for (const event of events) {
      if (event.type === "text.delta") seen += event.text as string;
      if (event.type === "text.retract")
        seen = seen.slice(0, Math.max(0, seen.length - (event.chars as number)));
    }
    const end = events.find((e) => e.type === "turn.end") as
      | { message: { content: string } }
      | undefined;
    const calls = events
      .filter((e) => e.type === "tool.end")
      .map((e) => e.call as { name: string; isError?: boolean; result?: string });
    return { seen, saved: end?.message.content ?? "", told, calls };
  } finally {
    await server.close();
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}

test("off course once: taken back, the AI is told why, and its next answer is the reply", async () => {
  const { seen, saved, told } = await run([
    streamed(`${THINKING_ALOUD}\n\n${NEWS}`),
    streamed(
      "The line's wrapper had no size. Gave it the paper's size; the line draws as you scroll.",
    ),
  ]);
  assert.doesNotMatch(seen, /Wait!|Let Friends Know|governor/);
  assert.match(seen, /^The line's wrapper had no size/);
  assert.equal(saved, seen, "the saved reply is what was seen");
  assert.ok(told.some((one) => /taken out of your reply/.test(one)));
});

test("off course at the very end of a short reply: still caught", async () => {
  const { seen } = await run([streamed(`Done.\n\n${NEWS}`), streamed("Fixed the overlay.")]);
  assert.equal(seen, "Fixed the overlay.");
});

test("off course twice: the turn ends saying so, with New chat or another AI", async () => {
  const { seen } = await run([
    streamed(`${THINKING_ALOUD}\n\n${NEWS}`),
    streamed(`Let me look again.\n\n${NEWS}`),
    streamed("never reached"),
  ]);
  assert.doesNotMatch(seen, /governor|never reached/);
  assert.match(seen, /twice, so this reply was stopped/);
  assert.match(seen, /New chat/);
  assert.match(seen, /another AI in the model menu/);
});

test("a 'tested' claim needs a tool that looked at the app", () => {
  const none: never[] = [];
  const looked = [{ id: "a", name: "inspect_page", input: { path: "/" } }];
  const ranTests = [{ id: "b", name: "run_command", input: { command: "npm test" } }];
  const failedLook = [{ id: "c", name: "drive_preview", input: {}, isError: true }];
  for (const claim of [
    "I tested it in the preview and the line now draws as you scroll.",
    "I've verified in the preview that the menu works.",
    "✅ Tested — the cart drawer opens.",
    "Fixed the overlay. Verified in the browser.",
  ]) {
    assert.equal(untestedClaim(claim, none), true, claim);
    assert.equal(untestedClaim(claim, failedLook), true, `a failed look is no look: ${claim}`);
    assert.equal(untestedClaim(claim, looked), false, claim);
  }
  assert.equal(untestedClaim("I ran the tests and they pass; the page works.", ranTests), false);
  const notATest = [{ id: "d", name: "run_command", input: { command: "cat src/test-utils.ts" } }];
  assert.equal(
    untestedClaim("I tested it in the preview.", notATest),
    true,
    "reading a test file is not testing",
  );
  for (const honest of [
    "Changed the header. I have not tested it in the browser yet.",
    "Gave the wrapper the paper's size. Open the preview and scroll to check it.",
    "The test file `tested in the browser.spec.ts` was renamed.",
    "I checked `App.tsx` and the page title was hard-coded, so I moved it into the config.",
    "I verified the build works after the change.",
    "I've confirmed it compiles and the page renders the new list.",
  ]) {
    assert.equal(untestedClaim(honest, none), false, honest);
  }
});

test("a reply claiming a test no tool did is taken back; the AI replies again", async () => {
  const { seen, told } = await run([
    streamed("Gave the wrapper the paper's size. I tested it in the preview and it works."),
    streamed("Gave the wrapper the paper's size. I have not checked it in the browser."),
  ]);
  assert.equal(seen, "Gave the wrapper the paper's size. I have not checked it in the browser.");
  assert.ok(told.some((one) => /no tool looked at the running app/.test(one)));
});

test("a looks-wrong complaint: two blind changes to a layout file, then a look first", () => {
  assert.equal(visualComplaint("the line is not showing when I scroll"), true);
  assert.equal(visualComplaint("Still broken on mobile, the cards overlap"), true);
  assert.equal(visualComplaint("The header looks wrong"), true);
  assert.equal(visualComplaint("Build a shop with a sidebar layout and good spacing"), false);
  assert.equal(visualComplaint("Add a login page"), false);

  const guard = new BlindLayoutGuard(true);
  for (let i = 0; i < BLIND_EDITS_ALLOWED; i++) {
    assert.equal(guard.check("edit_file", "src/Work.tsx"), null);
    guard.record("edit_file", "src/Work.tsx", true);
  }
  assert.match(guard.check("edit_file", "src/Work.tsx") ?? "", /measure first.*inspect_page/is);
  assert.equal(guard.check("edit_file", "src/Other.tsx"), null, "another file is not held");
  assert.equal(guard.check("edit_file", "src/store.ts"), null, "logic files are not held");
  guard.record("inspect_page", null, false);
  assert.equal(
    guard.check("edit_file", "src/Work.tsx"),
    null,
    "a look, even a failed one, frees it",
  );

  const repairing = new BlindLayoutGuard(true);
  repairing.record("edit_file", "src/Work.tsx", true);
  repairing.record("edit_file", "src/Work.tsx", true);
  repairing.standDown();
  assert.equal(repairing.check("edit_file", "src/Work.tsx"), null, "a failing check's repair");

  const off = new BlindLayoutGuard(false);
  for (let i = 0; i < 5; i++) off.record("edit_file", "src/Work.tsx", true);
  assert.equal(off.check("edit_file", "src/Work.tsx"), null, "no complaint, no hold");
});

test("in a turn: the third blind change to the same component is refused", async () => {
  const write = (id: string): Step => ({
    events: [],
    result: {
      toolCalls: [
        { id, name: "write_file", input: { path: "src/Work.tsx", content: `// ${id}\n` } },
      ],
      stopReason: "tool_use",
      usage,
    },
  });
  const { calls } = await run(
    [write("w1"), write("w2"), write("w3"), streamed("Gave up guessing.")],
    "the line is not showing when I scroll",
  );
  const writes = calls.filter((call) => call.name === "write_file");
  assert.deepEqual(
    writes.map((call) => Boolean(call.isError)),
    [false, false, true],
  );
  assert.match(writes[2]?.result ?? "", /measure first/i);
});

test("a long chat: the reply ends with a pointer to New chat; a short one does not", async () => {
  const big: Step = {
    events: [{ type: "text", text: "Added the search." }],
    result: {
      toolCalls: [],
      stopReason: "end_turn",
      usage: { inputTokens: 40_000, outputTokens: 10, cacheReadInputTokens: 150_000 },
    },
  };
  const long = await run([big]);
  assert.match(long.seen, /^Added the search\.\n\n_This chat is long: .*about 190k tokens/);
  assert.match(long.seen, /New chat/);
  assert.equal(long.saved, long.seen);
  const short = await run([streamed("Added the search.")]);
  assert.equal(short.seen, "Added the search.");
  assert.equal(longChatThreshold({ ZELYQ_LONG_CHAT_TOKENS: "0" }), 0);
  assert.equal(longChatThreshold({}), 120_000);
});

test("off course in the last words: the AI's history never holds them", async () => {
  // A provider records its reply only after its stream ends; here the stream is a generator that
  // records in its last lines, the way the real providers do.
  let recorded: string[] = [];
  let i = 0;
  const script = [`Done.\n\n${NEWS}`, "Fixed the overlay."];
  const conversation: Conversation = {
    addUserMessage: () => undefined,
    addToolResults: () => undefined,
    async *stream() {
      const text = script[Math.min(i++, script.length - 1)] as string;
      yield { type: "text", text };
      recorded = [...recorded, text];
      return { toolCalls: [], stopReason: "end_turn", usage } as TurnResult;
    },
  };
  const provider = {
    id: "google",
    model: "scripted",
    createConversation: () => conversation,
  } as unknown as ModelProvider;
  const workspaceDir = path.join(os.tmpdir(), `zelyq-drift-h-${Date.now()}`);
  const server = buildAgentServer(
    {
      host: "127.0.0.1",
      port: 0,
      logLevel: "silent",
      isProduction: true,
      corsOrigin: ["*"],
      provider: "anthropic",
      model: "scripted",
      effort: "high",
      apiKey: "test-key",
      maxTurnIterations: 12,
      runtime: {
        kind: "local",
        workspaceDir,
        execTimeoutMs: 20_000,
        previewPortRange: [4950, 4959],
        previewHost: "127.0.0.1",
      },
    },
    { providerFactory: () => provider },
  );
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const addr = server.app.server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  try {
    await fetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "ses_h2", projectId: "prj_h2" }),
    });
    const res = await fetch(`${base}/sessions/ses_h2/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "fix it" }),
    });
    const events = (await res.text()).split("\n\n");
    assert.ok(events.some((one) => one.includes('"text.retract"')));
    const usage = events
      .filter((one) => one.includes('"type":"usage"'))
      .map((one) => JSON.parse(one.slice(one.indexOf("{"))));
    assert.ok(usage.length > 0);
  } finally {
    await server.close();
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
  assert.deepEqual(recorded, ["Fixed the overlay."], "the news never entered the history");
});
