import assert from "node:assert/strict";
import { test } from "node:test";
import { oneShotSchema, runOneShot } from "../src/one-shot.js";

function scripted(chunks: string[]) {
  const seen: { system?: string; user?: string; tools?: number } = {};
  const factory = (() => ({
    id: "google",
    model: "m",
    createConversation: (options: { systemPrompt: string; tools: unknown[] }) => {
      seen.system = options.systemPrompt;
      seen.tools = options.tools.length;
      return {
        addUserMessage: (text: string) => {
          seen.user = text;
        },
        addToolResults: () => undefined,
        async *stream() {
          for (const text of chunks) yield { type: "text" as const, text };
          return {
            toolCalls: [],
            stopReason: "end_turn" as const,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      };
    },
  })) as never;
  return { factory, seen };
}

test("one question, one short answer, no tools", async () => {
  const { factory, seen } = scripted(["Salon ", "Booking\n"]);
  const input = oneShotSchema.parse({
    provider: "google",
    apiKey: "k",
    systemPrompt: "Name the app.",
    message: "a booking page for a hair salon",
  });
  assert.deepEqual(await runOneShot(input, factory), { text: "Salon Booking" });
  assert.equal(seen.tools, 0);
  assert.equal(seen.user, "a booking page for a hair salon");
});

test("a long answer is cut to the limit, and a missing key is refused", async () => {
  const { factory } = scripted(["x".repeat(500)]);
  const input = oneShotSchema.parse({
    provider: "google",
    apiKey: "k",
    systemPrompt: "s",
    message: "m",
    maxChars: 10,
  });
  assert.equal((await runOneShot(input, factory)).text.length, 10);
  await assert.rejects(runOneShot({ ...input, apiKey: "" }, factory), /No .* API key/);
});

test("a small job uses the provider's cheap model; a subscription keeps its own", async () => {
  const models: string[] = [];
  const factory = ((config: { model: string }) => {
    models.push(config.model);
    return scripted(["ok"]).factory(config as never);
  }) as never;
  const base = { provider: "google", apiKey: "k", systemPrompt: "s", message: "m", model: "big" };
  await runOneShot(oneShotSchema.parse({ ...base, cheap: true }), factory);
  await runOneShot(oneShotSchema.parse(base), factory);
  await runOneShot(
    oneShotSchema.parse({ ...base, cheap: true, authMode: "subscription" }),
    factory,
  );
  assert.notEqual(models[0], "big");
  assert.equal(models[1], "big");
  assert.equal(models[2], "big");
});
