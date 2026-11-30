import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentEvent } from "@zelyq/core";
import { createRuntimeDriver } from "@zelyq/runtime";
import type { Conversation, ModelProvider } from "../src/providers/index.js";
import { AgentSession } from "../src/session.js";

/**
 * Talking to the agent while it works: a message sent mid-turn is taken in before its next
 * step (the turn does not stop), and one sent as it answers makes it carry on and answer that.
 */

test("a message sent while the agent works joins the running turn", async () => {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-steer-"));
  await fs.mkdir(path.join(workspaceDir, "prj_s", "src"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "prj_s", "src", "App.tsx"), "export default 1;\n");
  const runtime = createRuntimeDriver({
    kind: "local",
    workspaceDir,
    execTimeoutMs: 10_000,
    previewPortRange: [4992, 4995],
    previewHost: "127.0.0.1",
  });
  const told: string[] = [];
  let steps = 0;
  let session: AgentSession | null = null;
  const provider = {
    id: "anthropic",
    model: "scripted",
    createConversation() {
      const conversation: Conversation = {
        addUserMessage: (text) => told.push(text),
        addToolResults: () => undefined,
        async *stream() {
          steps += 1;
          // The person writes while the agent is giving its answer.
          if (steps === 1) assert.equal(session?.steer("Make the button blue too"), true);
          yield { type: "text" as const, text: steps === 1 ? "Done." : "And the button is blue." };
          return {
            toolCalls: [],
            stopReason: "end_turn" as const,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      };
      return conversation;
    },
  } as ModelProvider;
  session = new AgentSession({
    sessionId: "s_steer",
    projectId: "prj_s",
    projectName: "Shop",
    template: "vite-react",
    provider: "anthropic",
    model: "scripted",
    effort: "high",
    apiKey: "k",
    runtime,
    maxIterations: 6,
    providerFactory: () => provider,
  });
  const events: AgentEvent[] = [];
  try {
    assert.equal(session.steer("nobody is working"), false, "no turn: it starts one of its own");
    await session.run("Add a checkout page", (event) => events.push(event));
    assert.equal(steps, 2, "it carried on to answer the message");
    assert.ok(
      told.some((text) => /While you were working[\s\S]*Make the button blue too/.test(text)),
    );
    assert.ok(events.some((event) => event.type === "notice" && event.code === "steer_taken"));
    assert.ok(!events.some((event) => event.type === "notice" && event.code === "steer_left"));
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
});
