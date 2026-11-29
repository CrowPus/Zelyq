import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpsAccessItem, OpsJobSummary } from "@zelyq/core";
import { buildBrainMap } from "../src/services/ops/brain-map.js";

/**
 * Ops' brain map: memory joins what it is about; an app joins the environment it runs in; a
 * guard joins the lesson it came from; a conversation joins what it names; the Vault stays out.
 */

const access = (kind: OpsAccessItem["kind"], name: string): OpsAccessItem => ({
  kind,
  id: `${kind}-${name}`,
  name,
  detail: null,
  level: "see",
  trust: null,
  protected: false,
  frozen: false,
});

const job = (id: string, request: string, stage = "done"): OpsJobSummary =>
  ({
    id,
    kind: "talk",
    request,
    stage,
    source: "page",
    askedBy: null,
    outcome: null,
    createdAt: "2026-11-29T10:00:00.000Z",
    finishedAt: null,
    tokens: 0,
  }) as OpsJobSummary;

test("the map links what Ops knows to what it is about, and leaves secrets out", () => {
  const map = buildBrainMap({
    memory: {
      sheets: [
        {
          id: "s1",
          subject: "app:shop",
          body: "Runs on port 3000.",
          version: 2,
          updatedAt: "2026-11-28T00:00:00.000Z",
        },
      ],
      wishes: [
        {
          id: "w1",
          text: "Never deploy on Fridays",
          scope: "team",
          active: true,
          createdAt: "2026-11-01T00:00:00.000Z",
        },
        {
          id: "w2",
          text: "Keep it fast",
          scope: "app:SHOP",
          active: true,
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      ],
      lessons: [
        {
          id: "l1",
          what: "A deploy broke the shop",
          why: "No migration",
          rule: "Migrate first",
          scope: "environment:production",
          status: "retired",
          createdAt: "2026-11-02T00:00:00.000Z",
        },
      ],
      guards: [
        {
          id: "g1",
          kind: "before-deploy",
          words: "Check migrations",
          scope: "team",
          lessonId: "l1",
          active: true,
        },
      ],
    },
    access: [
      access("project", "shop"),
      access("environment", "production"),
      access("vault", "STRIPE_KEY"),
    ],
    status: {
      apps: [
        {
          app: "shop",
          environment: "production",
          url: "https://shop.example",
          light: "red",
          uptime30d: null,
          normalMs: null,
          checks: [],
        },
      ],
    },
    jobs: [job("j1", "Why is the shop down?", "working"), job("j2", "hello")],
  });
  const has = (a: string, b: string) =>
    map.links.some((l) => (l.source === a && l.target === b) || (l.source === b && l.target === a));

  assert.ok(
    map.nodes.find((n) => n.id === "app:shop"),
    "an app (a project to the access list)",
  );
  assert.equal(map.nodes.find((n) => n.id === "app:shop")?.state, "red");
  assert.ok(has("note:s1", "app:shop"));
  assert.ok(has("wish:w1", "team"));
  assert.ok(has("lesson:l1", "environment:production"));
  assert.equal(map.nodes.find((n) => n.id === "lesson:l1")?.state, "retired");
  assert.ok(has("guard:g1", "lesson:l1"), "a guard sits by the lesson it came from");
  assert.ok(has("app:shop", "environment:production"), "the app runs there");
  assert.ok(has("conversation:j1", "app:shop"), "a conversation joins what it names");
  assert.ok(has("conversation:j2", "team"), "else the team");
  assert.ok(has("ops", "team"));
  assert.ok(!JSON.stringify(map).includes("STRIPE_KEY"), "the Vault is not on the map");
  assert.equal(map.counts.conversation, 2);
  assert.equal(map.counts.app, 1, "app:SHOP and the app named shop are one node");
  assert.ok(has("wish:w2", "app:shop"));
});
