import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project } from "@zelyq/core";
import { AppNamer, cleanName } from "../src/services/app-namer.js";

test("the model's answer becomes a name only when it is one", () => {
  assert.equal(cleanName('"Salon Booking"\n'), "Salon Booking");
  assert.equal(cleanName("Name: Bakery Order Tracker."), "Bakery Order Tracker");
  assert.equal(cleanName("**Recipe Sharing Hub**"), "Recipe Sharing Hub");
  assert.equal(cleanName(""), null);
  assert.equal(cleanName("1234"), null);
  assert.equal(cleanName("This is a much longer sentence than any app name should ever be"), null);
});

function setup(answer: string | Error, current = "Booking page for a hair") {
  let name = current;
  const taken = new Set(["Salon Booking"]);
  const asked: Array<{ provider: string; model: string; message: string }> = [];
  const project = {
    id: "prj_1",
    teamId: "tem_1",
    name,
    modelProvider: null,
    model: null,
  } as unknown as Project;
  const settings = {
    forTeam: async <T>(_team: unknown, work: () => Promise<T>) => work(),
    value: async (key: string) => (key === "provider" ? "google" : ""),
    serverKeysFor: async () => false,
    apiKeyFor: async (provider: string) => (provider === "google" ? "key" : ""),
    modelFor: async () => "gemini-flash-latest",
    resolveGoogleModel: async (model: string) => model,
    googleBaseUrl: async () => "",
    authModeFor: async () => "api_key",
  };
  const namer = new AppNamer({
    settings: settings as never,
    agent: {
      oneShot: async (input) => {
        asked.push(input);
        if (answer instanceof Error) throw answer;
        return { text: answer };
      },
    },
    projects: {
      get: async () => ({ ...project, name }),
      update: async (_id, patch) => {
        if (patch.name && taken.has(patch.name)) throw new Error("taken");
        name = patch.name ?? name;
        return { ...project, name };
      },
    },
  });
  return { namer, project, asked, rename: (to: string) => (name = to) };
}

test("an app is named from what the request is about, with the team's model", async () => {
  const { namer, project, asked } = setup("Hair Salon Booking");
  const named = await namer.name(project, "Build me a booking page for a hair salon", project.name);
  assert.equal(named.name, "Hair Salon Booking");
  assert.equal(asked[0]?.provider, "google");
  assert.match(asked[0]?.message ?? "", /hair salon/);
});

test("a name taken in the team gets the next free one", async () => {
  const { namer, project } = setup("Salon Booking");
  assert.equal((await namer.name(project, "salon bookings", project.name)).name, "Salon Booking 2");
});

test("a name the person gave meanwhile is kept, and so is the old one when the model fails", async () => {
  const renamed = setup("Hair Salon Booking");
  renamed.rename("My Salon");
  assert.equal(
    (await renamed.namer.name(renamed.project, "a salon", renamed.project.name)).name,
    "My Salon",
  );
  const failed = setup(new Error("no network"));
  await assert.rejects(failed.namer.name(failed.project, "a salon", failed.project.name));
  const empty = setup("");
  assert.equal(
    (await empty.namer.name(empty.project, "a salon", empty.project.name)).name,
    "Booking page for a hair",
  );
});
