import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { ALL_TOOLS } from "@zelyq/tools";
import type { AgentConfig } from "../src/config.js";
import type {
  Conversation,
  ModelProvider,
  ProviderEvent,
  ToolResult,
  TurnResult,
} from "../src/providers/index.js";
import { buildAgentServer } from "../src/server.js";
import { buildUseSkillTool, loadSkills } from "../src/skills.js";

/**
 * A team's installed skills reach that team's chats only, beside the server's own: listed in the
 * prompt as installed by the team, readable through use_skill (deeper files too), and the
 * session reports their fingerprint so the server knows when to start a fresh one.
 */

let tmp: string;
before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-team-skills-"));
});
after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function skill(
  root: string,
  name: string,
  description: string,
  files: Record<string, string>,
) {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${name.toUpperCase()} BODY\n`,
  );
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), text);
  }
}

test("a team's installed skills reach its chats beside the server's, and no other team's", async () => {
  const serverRoot = path.join(tmp, "server");
  const teamRoot = path.join(tmp, "team", "skills");
  await skill(serverRoot, "server-skill", "One the server ships", {});
  await skill(teamRoot, "team-skill", "One <b>the team</b> installed", {
    "references/how.md": "THE TEAM'S DEEPER FILE",
  });
  const { skills } = await loadSkills(serverRoot, undefined, undefined, {
    warn: () => undefined,
    info: () => undefined,
  });
  const shared = buildUseSkillTool(skills);
  ALL_TOOLS.push(shared);

  const prompts = new Map<string, string>();
  let calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const provider: ModelProvider = {
    id: "anthropic",
    model: "scripted",
    createConversation: (options) => {
      prompts.set(String(prompts.size), options.systemPrompt);
      let at = 0;
      const conversation: Conversation = {
        addUserMessage: () => undefined,
        addToolResults: (_results: ToolResult[]) => undefined,
        async *stream() {
          const step = at++;
          const result: TurnResult =
            step === 0
              ? {
                  toolCalls: calls.map((call, index) => ({ id: `c${index}`, ...call })),
                  stopReason: "tool_use",
                  usage: { inputTokens: 1, outputTokens: 1 },
                }
              : {
                  toolCalls: [],
                  stopReason: "end_turn",
                  usage: { inputTokens: 1, outputTokens: 1 },
                };
          const events: ProviderEvent[] = step === 0 ? [] : [{ type: "text", text: "done" }];
          for (const event of events) yield event;
          return result;
        },
      };
      return conversation;
    },
  };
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
    maxTurnIterations: 4,
    runtime: {
      kind: "local",
      workspaceDir: path.join(tmp, "workspace"),
      execTimeoutMs: 10_000,
      previewPortRange: [4972, 4975],
      previewHost: "127.0.0.1",
    },
  };
  const server = buildAgentServer(config, {
    providerFactory: () => provider,
    skills: [
      { name: "server-skill", description: "One the server ships", body: "SERVER-SKILL BODY" },
    ],
  });

  const results = async (base: string, sessionId: string) => {
    const text = await (
      await fetch(`${base}/sessions/${sessionId}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "go" }),
      })
    ).text();
    return text
      .split("\n\n")
      .map((frame) => frame.split("\n").find((line) => line.startsWith("data: ")))
      .filter((line): line is string => Boolean(line))
      .map((line) => JSON.parse(line.slice(6)) as { type: string; call?: { result?: string } })
      .filter((event) => event.type === "tool.end")
      .map((event) => event.call?.result ?? "");
  };

  try {
    await server.app.listen({ host: "127.0.0.1", port: 0 });
    const address = server.app.server.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    const created = await fetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "ses_team",
        projectId: "prj_team",
        teamSkills: { dir: teamRoot, digest: "abc123" },
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    assert.equal((await created.json()).teamSkills, "abc123");
    const prompt = prompts.get("0") ?? "";
    assert.match(prompt, /- server-skill: One the server ships/);
    // Listed as the team's, on one plain line: a description cannot add a tag.
    assert.match(prompt, /- team-skill \(installed by the team\): One bthe team\/b installed/);
    assert.match(prompt, /installed by the team\) was added by this team from outside Zelyq/);

    calls = [
      { name: "use_skill", input: { name: "team-skill" } },
      { name: "use_skill", input: { name: "team-skill", path: "references/how.md" } },
      { name: "use_skill", input: { name: "server-skill" } },
      {
        name: "use_skill",
        input: { name: "team-skill", path: "../../server/server-skill/SKILL.md" },
      },
    ];
    // The calls run side by side, so their results can finish in any order.
    const found = await results(base, "ses_team");
    assert.equal(found.length, 4);
    const one = (pattern: RegExp) =>
      assert.ok(
        found.some((r) => pattern.test(r)),
        String(pattern),
      );
    one(/TEAM-SKILL BODY[\s\S]*references\/how\.md/);
    one(/^THE TEAM'S DEEPER FILE$/);
    one(/SERVER-SKILL BODY/);
    one(/outside this skill/);

    // A folder the agent cannot see (not shared with the server): the chat still reports the
    // fingerprint it was given, so the server does not start it afresh on every message.
    const unseen = await fetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "ses_unseen",
        projectId: "prj_unseen",
        teamSkills: { dir: path.join(tmp, "not-shared"), digest: "def456" },
      }),
    });
    assert.equal(unseen.status, 201);
    assert.equal((await unseen.json()).teamSkills, "def456");

    // A chat of a team without installed skills: the server's only.
    const other = await fetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "ses_other", projectId: "prj_other" }),
    });
    assert.equal((await other.json()).teamSkills, null);
    assert.doesNotMatch(prompts.get("1") ?? "", /team-skill/);
    assert.doesNotMatch(prompts.get("2") ?? "", /team-skill/);
    calls = [{ name: "use_skill", input: { name: "team-skill" } }];
    const [refused] = await results(base, "ses_other");
    assert.match(refused ?? "", /No skill named "team-skill"/);
  } finally {
    await server.close();
    const index = ALL_TOOLS.indexOf(shared);
    if (index !== -1) ALL_TOOLS.splice(index, 1);
  }
});
