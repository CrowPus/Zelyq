import assert from "node:assert/strict";
import { test } from "node:test";
import { INITIAL, reduce } from "../src/hooks/useChatSocket.js";

/**
 * A reply an error ends stays on screen with its reason (it used to vanish until a reload), and a
 * retry in progress is not an end at all (the chat used to look idle while the AI was retrying).
 */

const start = () =>
  reduce(INITIAL, {
    type: "turn.start",
    sessionId: "s",
    messageId: "m1",
    at: "2026-12-02T20:00:00.000Z",
  } as never);
const delta = (text: string) =>
  ({ type: "text.delta", sessionId: "s", messageId: "m1", text }) as never;

test("a retry keeps the reply streaming and the chat busy", () => {
  let s = reduce(start(), delta("Adding the list"));
  s = reduce(s, {
    type: "error",
    sessionId: "s",
    code: "retrying",
    message: "High demand — retrying (1/3) in 2s…",
    fatal: false,
  } as never);
  assert.equal(s.busy, true);
  assert.equal(s.error, null);
  s = reduce(s, delta(" and the search."));
  assert.equal(s.streaming?.text, "Adding the list and the search.");
});

test("an error keeps what the reply said, with the reason the server added", () => {
  let s = reduce(start(), delta("Adding the list"));
  s = reduce(s, delta("\n\n_Grok stopped with an error, so this reply ended early._"));
  s = reduce(s, {
    type: "error",
    sessionId: "s",
    code: "bad_request",
    message: "Provider returned error",
    fatal: false,
  } as never);
  assert.equal(s.busy, false);
  assert.equal(s.streaming, null);
  assert.equal(s.messages.length, 1);
  assert.match(s.messages[0]?.content ?? "", /^Adding the list\n\n_Grok stopped/);
});

test("an error followed by the turn's end: the saved reply replaces the kept one, no double", () => {
  let s = reduce(start(), delta("Too long"));
  s = reduce(s, {
    type: "error",
    sessionId: "s",
    code: "max_tokens",
    message: "The response was too long.",
    fatal: false,
  } as never);
  s = reduce(s, {
    type: "turn.end",
    sessionId: "s",
    messageId: "m1",
    stopReason: "max_tokens",
    message: {
      id: "message_9",
      sessionId: "s",
      role: "assistant",
      content: "Too long\n\n_The response was too long._",
      thinking: null,
      toolCalls: [{ id: "c", name: "write_file", input: { path: "a.ts" } }],
      attachments: [],
      tokensIn: 1,
      tokensOut: 1,
      createdAt: "2026-12-02T20:00:01.000Z",
    },
  } as never);
  assert.deepEqual(
    s.messages.map((one) => one.id),
    ["message_9"],
  );
  assert.equal(s.messages[0]?.toolCalls.length, 1, "the saved copy's steps are kept");
});

test("a stop the server already explained is not marked twice", () => {
  let s = reduce(start(), delta("Working.\n\n_Stopped by you._"));
  s = reduce(s, { type: "aborted", sessionId: "s", messageId: "m1" } as never);
  assert.equal(s.messages[0]?.content, "Working.\n\n_Stopped by you._");
});

test("New chat: the screen empties and the counts start again; a reconnect keeps them", () => {
  const used = { ...INITIAL, tokensIn: 340_000, tokensOut: 2_000, cacheReadTokens: 90_000 };
  const reconnect = reduce(used, {
    type: "connected",
    sessionId: "s",
    projectId: "p",
    history: [],
  } as never);
  assert.equal(reconnect.tokensIn, 340_000);
  const fresh = reduce(used, {
    type: "connected",
    sessionId: "s2",
    projectId: "p",
    history: [],
    fresh: true,
  } as never);
  assert.equal(fresh.tokensIn, 0);
  assert.equal(fresh.tokensOut, 0);
  assert.equal(fresh.cacheReadTokens, 0);
  assert.deepEqual(fresh.messages, []);
});
