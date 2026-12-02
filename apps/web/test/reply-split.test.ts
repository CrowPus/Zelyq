import assert from "node:assert/strict";
import { test } from "node:test";
import { INITIAL, reduce } from "../src/hooks/useChatSocket.js";

/**
 * A message sent while the agent works. When the agent takes it in, the reply so far is finished,
 * the message follows it, and the agent's answer streams below: the question above the answer,
 * the way a conversation reads.
 */

const said = (content: string) =>
  ({
    id: `local_${content}`,
    sessionId: "",
    role: "user",
    content,
    thinking: null,
    toolCalls: [],
    attachments: [],
    mentions: null,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: "2026-12-01T21:53:33.983Z",
  }) as const;

const part = {
  id: "message_1",
  sessionId: "s",
  role: "assistant",
  content: "Building the hero.",
  thinking: null,
  toolCalls: [],
  attachments: [],
  tokensIn: 0,
  tokensOut: 0,
  createdAt: "2026-12-01T21:39:45.543Z",
} as const;

test("the reply so far, then the message, then the answer streaming below", () => {
  let s = reduce(INITIAL, {
    type: "turn.start",
    sessionId: "s",
    messageId: "m1",
    at: "2026-12-01T21:39:45.543Z",
  } as never);
  s = reduce(s, { type: "text.delta", sessionId: "s", messageId: "m1", text: "Building" } as never);
  s = { ...s, addedMidTurn: [said("what is going on?"), said("and the image?")] };

  s = reduce(s, {
    type: "reply.split",
    sessionId: "s",
    message: part,
    nextMessageId: "message_2",
    taken: ["local_what is going on?"],
  } as never);

  assert.deepEqual(
    s.messages.map((message) => message.content),
    ["Building the hero.", "what is going on?"],
  );
  assert.deepEqual(
    s.addedMidTurn.map((message) => message.content),
    ["and the image?"],
    "a message said after it took the others in still waits",
  );
  assert.equal(s.streaming?.messageId, "message_2");
  assert.equal(s.streaming?.text, "", "the answer starts fresh, below");
  assert.equal(s.busy, true, "the agent is still working");
});

const saved = (id: string, content: string) => ({ ...said(content), id });

test("what this tab sent becomes the saved message; what another tab sent is added", () => {
  let s = { ...INITIAL, busy: true, addedMidTurn: [said("make it blue")] };
  s = reduce(s, {
    type: "reply.said",
    sessionId: "s",
    message: saved("message_9", "make it blue"),
  } as never);
  assert.deepEqual(
    s.addedMidTurn.map((one) => one.id),
    ["message_9"],
    "no second copy of this tab's own message",
  );
  s = reduce(s, {
    type: "reply.said",
    sessionId: "s",
    message: saved("message_10", "and red"),
  } as never);
  assert.deepEqual(
    s.addedMidTurn.map((one) => one.id),
    ["message_9", "message_10"],
  );
});

test("a tab that reconnected mid-turn puts the question above the answer too", () => {
  // `connected` brings the history without the running turn; the replay rebuilds it.
  let s = reduce(INITIAL, {
    type: "connected",
    sessionId: "s",
    projectId: "p",
    history: [],
  } as never);
  s = reduce(s, { type: "turn.start", sessionId: "s", messageId: "m1", at: "" } as never);
  s = reduce(s, {
    type: "reply.said",
    sessionId: "s",
    message: saved("message_9", "what is going on?"),
  } as never);
  s = reduce(s, {
    type: "reply.split",
    sessionId: "s",
    message: part,
    nextMessageId: "message_2",
    taken: ["message_9"],
  } as never);
  assert.deepEqual(
    s.messages.map((message) => message.content),
    ["Building the hero.", "what is going on?"],
  );
  assert.deepEqual(s.addedMidTurn, []);
});

test("only the messages the agent took move up; one still on its way waits", () => {
  let s = {
    ...INITIAL,
    busy: true,
    streaming: { messageId: "m1", text: "", thinking: "", toolCalls: [], activity: [] },
  };
  s = { ...s, addedMidTurn: [saved("message_9", "x"), said("z")] };
  s = reduce(s, {
    type: "reply.split",
    sessionId: "s",
    nextMessageId: "message_2",
    taken: ["message_9"],
  } as never);
  assert.deepEqual(
    s.messages.map((one) => one.content),
    ["x"],
    "nothing said yet: no empty part",
  );
  assert.deepEqual(
    s.addedMidTurn.map((one) => one.content),
    ["z"],
  );
});
