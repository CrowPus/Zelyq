import {
  checkStoreKit,
  STORE_IDS,
  STORE_NAMES,
  type StoreId,
  shotSpecsFor,
  storeKitPatchSchema,
} from "@zelyq/core";
import { z } from "zod";
import { storePipelineName, storePipelineSource } from "../../stores/pipelines.js";
import type { StoreProject } from "../../stores/service.js";
import type { ActionContext, OpsAction } from "../actions.js";
import { approvalStands, nameField, waitUntil } from "./shared.js";

/**
 * The App Store and Google Play (Ops → store). Ops reads where an app
 * stands, writes its store kit (listing, screens, design: Zelyq's own record,
 * never the app's code), draws the screenshots, builds on the team's
 * machines, and takes each store step a person approved:
 *
 *   readiness → kit → screenshots → (a person approves) → build → testing
 *   → listing → submit for review (confirmed on its own) → release (the same)
 *
 * Each change is proven by asking the store itself.
 */

const appField = nameField("app");
const storeField = z.enum(STORE_IDS, { message: "Use appstore or googleplay." });
const storesWords = (store: StoreId | undefined) =>
  store ? STORE_NAMES[store] : "the App Store and Google Play";

async function mobileApp(ctx: ActionContext, name: string): Promise<StoreProject> {
  const projects = await ctx.services.store.projects.listForTeams([ctx.teamId], 500);
  const found = projects.find(
    (project) => project.name.toLowerCase() === name.trim().toLowerCase(),
  );
  if (!found) throw new Error(`There is no app called ${name} that you were given.`);
  const project = {
    id: found.id,
    name: found.name,
    teamId: found.teamId,
    template: found.template,
  };
  if (!ctx.services.stores.isMobile(project)) {
    throw new Error(
      `${found.name} is not a mobile (Expo) app: only those go to the App Store and Google Play.`,
    );
  }
  return project;
}

const storeTouch =
  (need: "see" | "manage") => async (_ctx: ActionContext, inputs: { app: string }) => [
    { kind: "store" as const, name: inputs.app, need },
  ];

// ------------------------------------------------------------------ looking

const lookInput = z.object({ app: appField, store: storeField.optional() }).strict();

const storeReadiness: OpsAction<z.infer<typeof lookInput>> = {
  name: "store_readiness",
  description:
    "Every check before a mobile app can go to the App Store or Google Play, passed or not, and who fixes each (Ops, the app's agent, or a person). Start every store job with it.",
  input: lookInput,
  risk: "read",
  touches: storeTouch("see"),
  words: (inputs) => `Check whether ${inputs.app} is ready for ${storesWords(inputs.store)}`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const readiness = await ctx.services.stores.readiness(
      project,
      inputs.store ? [inputs.store] : [...STORE_IDS],
    );
    const summary = readiness
      .map(
        (row) =>
          `${STORE_NAMES[row.store]}: ${row.checks.filter((c) => c.ok).length} of ${row.checks.length} checks pass`,
      )
      .join("; ");
    return { ok: true, summary: `${summary}.`, data: readiness };
  },
};

const storeStatus: OpsAction<z.infer<typeof lookInput>> = {
  name: "store_status",
  description:
    "Where the App Store and Google Play have the app now: found or not, the version and its state (in review, rejected, released…), testing, and what a person must do there that Zelyq cannot.",
  input: lookInput,
  risk: "read",
  touches: storeTouch("see"),
  words: (inputs) => `Look at ${inputs.app} on ${storesWords(inputs.store)}`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const stores = inputs.store ? [inputs.store] : [...STORE_IDS];
    const status = [];
    for (const store of stores) status.push(await ctx.services.stores.status(project, store));
    return {
      ok: true,
      summary: status
        .map(
          (row) =>
            `${STORE_NAMES[row.store]}: ${row.error ? `could not be asked (${row.error})` : row.state}`,
        )
        .join("; "),
      data: status,
    };
  },
};

const appInput = z.object({ app: appField }).strict();

const readStoreKit: OpsAction<z.infer<typeof appInput>> = {
  name: "read_store_kit",
  description:
    "The app's store kit: its ids, the listing in each language, App Review's contact, the screens and the design of the screenshots, what is drawn, whether a person approved it, and what the stores would refuse.",
  input: appInput,
  risk: "read",
  touches: storeTouch("see"),
  words: (inputs) => `Read ${inputs.app}'s store kit`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const kit = await ctx.services.stores.kit(project.id);
    const shots = Object.fromEntries(
      Object.entries(kit.shots).map(([set, byLocale]) => [
        set,
        Object.fromEntries(Object.entries(byLocale).map(([locale, list]) => [locale, list.length])),
      ]),
    );
    return {
      ok: true,
      summary: `${project.name}'s kit: ${Object.keys(kit.listings).length} language(s), ${kit.screens.length} screen(s), ${kit.approved && ctx.services.stores.approvedNow(kit) ? "approved" : "not approved"}.`,
      data: {
        app: kit.app,
        listings: kit.listings,
        review: kit.review,
        ageRating: kit.ageRating,
        screens: kit.screens,
        design: kit.design,
        shotsDrawn: shots,
        shotsAt: kit.shotsAt,
        approved: ctx.services.stores.approvedNow(kit),
        builds: kit.builds,
        storesWouldRefuse: checkStoreKit(kit),
      },
    };
  },
};

/** What an app's packages say it collects, for App Privacy and Data safety. */
const PRIVACY_HINTS: { match: RegExp; data: string; purpose: string }[] = [
  {
    match: /^expo-location$|react-native-geolocation|react-native-maps/,
    data: "Location (precise or coarse)",
    purpose: "App functionality",
  },
  {
    match: /^expo-camera$|^expo-image-picker$|react-native-vision-camera/,
    data: "Photos or videos",
    purpose: "App functionality",
  },
  { match: /^expo-contacts$/, data: "Contacts", purpose: "App functionality" },
  {
    match: /^expo-notifications$|@react-native-firebase\/messaging|onesignal/,
    data: "Device ID (push token)",
    purpose: "App functionality",
  },
  {
    match:
      /@supabase\/supabase-js|firebase\/auth|@react-native-firebase\/auth|^@clerk\/|^expo-auth-session$/,
    data: "Email address and user ID (sign-in)",
    purpose: "App functionality, account management",
  },
  {
    match: /@sentry\/|bugsnag|@react-native-firebase\/crashlytics/,
    data: "Crash data and diagnostics",
    purpose: "App functionality (analytics of crashes)",
  },
  {
    match:
      /posthog|mixpanel|amplitude|@segment\/|@react-native-firebase\/analytics|expo-firebase-analytics/,
    data: "Product interaction (usage data)",
    purpose: "Analytics",
  },
  {
    match: /stripe|revenuecat|react-native-purchases|react-native-iap/,
    data: "Purchase history (payments handled by the payment provider)",
    purpose: "App functionality",
  },
  {
    match: /google-mobile-ads|admob|applovin|facebook/,
    data: "Device ID and usage data for advertising",
    purpose: "Third-party advertising (tracking: likely yes)",
  },
];

const storePrivacyAnswers: OpsAction<z.infer<typeof appInput>> = {
  name: "store_privacy_answers",
  description:
    "What to answer in App Store Connect's App Privacy and Google Play's Data safety forms (neither store's API takes them), worked out from the app's packages. A starting point a person checks, not a legal answer.",
  input: appInput,
  risk: "read",
  touches: async (_ctx, inputs) => [
    { kind: "store", name: inputs.app, need: "see" },
    { kind: "project", name: inputs.app, need: "see" },
  ],
  words: (inputs) => `Work out ${inputs.app}'s privacy answers`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    let dependencies: string[] = [];
    try {
      const file = await ctx.services.runtime.readFile(project.id, "package.json");
      const pkg = JSON.parse(file.content) as { dependencies?: Record<string, string> };
      dependencies = Object.keys(pkg.dependencies ?? {});
    } catch {
      return { ok: false, summary: "Could not read the app's package.json." };
    }
    const found = PRIVACY_HINTS.filter((hint) =>
      dependencies.some((dep) => hint.match.test(dep)),
    ).map((hint) => ({
      data: hint.data,
      purpose: hint.purpose,
      because: dependencies.filter((dep) => hint.match.test(dep)),
    }));
    return {
      ok: true,
      summary: found.length
        ? `The app's packages suggest it collects: ${found.map((f) => f.data).join("; ")}.`
        : "The app's packages suggest it collects no personal data: answer 'Data not collected', after checking what the app itself sends to its own server.",
      data: {
        collects: found,
        reminder:
          "Also count what the app's own code sends to its server (forms, accounts). Data linked to a person's identity must be marked as linked. Data shared with an advertising network is tracking (Apple then needs the App Tracking Transparency prompt).",
      },
    };
  },
};

const pipelineInput = z
  .object({
    app: appField,
    store: storeField,
    /** A runner's name, or labels. Default: any Mac for the App Store, this server for Google Play. */
    machine: z
      .union([
        z.string().trim().min(1).max(100),
        z.array(z.string().trim().min(1).max(50)).min(1).max(10),
      ])
      .optional(),
  })
  .strict();

const storePipeline: OpsAction<z.infer<typeof pipelineInput>> = {
  name: "store_pipeline",
  description:
    "The pipeline file that builds the app for one store, from Zelyq's blocks only (checkout, setup, expo-build, which reads the app's own eas.json production profile): pass it to create_pipeline. App Store: on the team's Mac (runs-on: [macos]); Google Play: on this server (local, Zelyq's Android image) or a Linux machine.",
  input: pipelineInput,
  risk: "read",
  touches: storeTouch("see"),
  words: (inputs) => `Write ${inputs.app}'s ${STORE_NAMES[inputs.store]} build pipeline`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const kit = await ctx.services.stores.kit(project.id);
    const machine = inputs.machine ?? (inputs.store === "appstore" ? ["macos"] : "local");
    const made = storePipelineSource({
      app: project.name,
      store: inputs.store,
      kit,
      machine,
      lockfile: await ctx.services.stores.lockfile(project.id),
    });
    if (!made.ok) {
      return {
        ok: false,
        summary: `Set these first (set_store_details): ${made.missing.join(", ")}.`,
      };
    }
    return {
      ok: true,
      summary: `The pipeline "${storePipelineName(project.name, inputs.store)}": save it with create_pipeline.`,
      data: { name: storePipelineName(project.name, inputs.store), source: made.source },
    };
  },
};

/** An Expo Router file's address in the app: app/(tabs)/cart.tsx → /cart. */
export function routeOf(file: string): string | null {
  const relative = file.replace(/^\/?app\//, "");
  if (!/\.(tsx|ts|jsx|js)$/.test(relative)) return null;
  const parts = relative.replace(/\.(tsx|ts|jsx|js)$/, "").split("/");
  const last = parts[parts.length - 1] ?? "";
  if (last.startsWith("_") || last.startsWith("+")) return null;
  const kept = parts.filter((part) => !/^\(.*\)$/.test(part));
  if (kept[kept.length - 1] === "index") kept.pop();
  return `/${kept.join("/")}`;
}

const storeAppScreens: OpsAction<z.infer<typeof appInput>> = {
  name: "store_app_screens",
  description:
    "The app's screens (Expo Router pages) with their addresses and the start of each file, to choose which screens the store screenshots show and how to reach real content on each. A sign-in screen comes whole (signIn: true): read its boxes' placeholders and its button's words from it for set_store_details signIn.",
  input: appInput,
  risk: "read",
  touches: async (_ctx, inputs) => [
    { kind: "store", name: inputs.app, need: "see" },
    { kind: "project", name: inputs.app, need: "see" },
  ],
  words: (inputs) => `Look at ${inputs.app}'s screens`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const entries = await ctx.services.runtime
      .listFiles(project.id, { path: "app", depth: 6 })
      .catch(() => []);
    const screens: { route: string; file: string; signIn?: boolean; start: string }[] = [];
    for (const entry of entries) {
      if (entry.type !== "file") continue;
      const route = routeOf(entry.path);
      if (!route || screens.length >= 20) continue;
      const file = await ctx.services.runtime.readFile(project.id, entry.path).catch(() => null);
      const content = file?.content ?? "";
      // A sign-in screen whole (up to 8000): its boxes' and button's words are what signIn needs.
      const signIn = /secureTextEntry|type=["']password/.test(content);
      screens.push({
        route,
        file: entry.path,
        ...(signIn ? { signIn: true } : {}),
        start: content.slice(0, signIn ? 8000 : 1500),
      });
    }
    return {
      ok: true,
      summary: screens.length
        ? `${screens.length} screen(s): ${screens.map((s) => s.route).join(", ")}.`
        : "No Expo Router screens found under app/.",
      data: screens,
    };
  },
};

const reviewsInput = z.object({ app: appField, store: storeField }).strict();
const storeReviews: OpsAction<z.infer<typeof reviewsInput>> = {
  name: "store_reviews",
  description: "The newest reviews people left on the App Store or Google Play.",
  input: reviewsInput,
  risk: "read",
  touches: storeTouch("see"),
  words: (inputs) => `Read ${inputs.app}'s reviews on ${STORE_NAMES[inputs.store]}`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const reviews = await ctx.services.stores.reviews(project, inputs.store);
    return { ok: true, summary: `${reviews.length} recent review(s).`, data: reviews };
  },
};

// ------------------------------------------------------------------ Ops's own kit

// `app` names the app, as in every action; the kit's own app part (ids, version, addresses) is `details`.
const detailsInput = storeKitPatchSchema
  .omit({ app: true })
  .extend({ app: appField, details: storeKitPatchSchema.shape.app })
  .strict();

const setStoreDetails: OpsAction<z.infer<typeof detailsInput>> = {
  name: "set_store_details",
  description:
    "Write the app's store kit: details (bundleId, package, appleTeamId, appleKeyId, appleIssuerId, version, privacyPolicyUrl, supportUrl, marketingUrl, contactEmail, copyright, appleCategory, primaryLocale, locales, tablet; \"\" clears one); the listing per locale (App Store: name, subtitle, promotionalText, description, keywords, whatsNew; Google Play: title, shortDescription, fullDescription, releaseNotes); App Review's contact and notes; age rating answers by Apple's field name (unset ones are answered no or NONE: ask the person when the app may have chat or messaging, content its users post, ads, ways to check age, parental controls, health topics, weapons or loot boxes, and set messagingAndChat, userGeneratedContent, advertising, ageAssurance, parentalControls, healthOrWellnessTopics, gunsOrOtherWeapons, lootBox); shotsBy, who makes the screenshots (ops: you draw them; person: they bring their own and you never draw); the screens to show (id, path inside the app, steps to reach it, caption per locale with *accent* words); signIn, how the screenshots get past the app's sign-in (path of the sign-in page, userField and passwordField as the boxes' labels or placeholders, submit as the button's words, done as words shown once signed in; null when not needed): it signs in with review.demoUser and the password a person keeps in Vault, never one written here; the screenshot design (layout, background, backgroundTo, angle, textColor, accent, font, glow). It is Zelyq's own record, not the app's code or the store; any change clears a person's approval.",
  input: detailsInput,
  risk: "change",
  freeUse: true,
  touches: storeTouch("manage"),
  words: (inputs) =>
    `Write ${inputs.app}'s store kit (${Object.keys(inputs)
      .filter((key) => key !== "app")
      .join(", ")})`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const { app: _app, details, ...rest } = inputs;
    const patch = { ...rest, ...(details ? { app: details } : {}) };
    const kit = await ctx.services.stores.patch(project, patch);
    const problems = checkStoreKit(kit);
    return {
      ok: true,
      summary: `Saved. ${problems.length ? `${problems.length} thing(s) the stores would still refuse.` : "Nothing the stores would refuse."}`,
      data: { storesWouldRefuse: problems.slice(0, 20) },
    };
  },
  async prove(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const kit = await ctx.services.stores.kit(project.id);
    const saved = (part: string, value: unknown) =>
      value === undefined ||
      JSON.stringify((kit as unknown as Record<string, unknown>)[part]).length > 2;
    const ok = saved("listings", inputs.listings) && saved("screens", inputs.screens);
    return {
      kind: "store_kit_saved",
      target: project.name,
      ok,
      detail: ok ? "The kit holds it." : "The kit does not hold it.",
    };
  },
};

const shotsInput = z
  .object({
    app: appField,
    store: storeField.optional(),
    locales: z.array(z.string().trim().min(2).max(10)).max(30).optional(),
  })
  .strict();

const makeScreenshots: OpsAction<z.infer<typeof shotsInput>> = {
  name: "make_screenshots",
  description:
    "Only when the kit's shotsBy is \"ops\" (a person may bring their own instead; then this is refused). Draw the App Store and Google Play screenshots: each screen of the kit is opened in the app's preview at each phone's size (signed in first when the kit has signIn), then drawn into the kit's design with its caption, in every language, at the stores' exact sizes (plus Google Play's feature graphic). Takes a few minutes. It says what words each screen showed (you cannot see the pictures: read these to know what is on them) and what looked wrong. They are not done while anything looked wrong: fix the screens, steps or sign-in and draw again. A set a person filled with their own screenshots (own: true in the kit) is theirs: it is never drawn in or redrawn, and those are the screenshots that go to the store. Do not draw again just because a person added theirs.",
  input: shotsInput,
  risk: "change",
  freeUse: true,
  touches: async (_ctx, inputs) => [
    { kind: "store", name: inputs.app, need: "manage" },
    { kind: "project", name: inputs.app, need: "see" },
  ],
  words: (inputs) => `Draw ${inputs.app}'s screenshots for ${storesWords(inputs.store)}`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const result = await ctx.services.stores.makeScreenshots(project, {
      ...(inputs.store ? { stores: [inputs.store] } : {}),
      ...(inputs.locales ? { locales: inputs.locales } : {}),
    });
    return {
      ok: true,
      summary: `Drew ${result.drawn} image(s).${result.kept.length ? ` Left as they are, the person's own: ${result.kept.join(", ")}.` : ""}${result.problems.length ? ` ${result.problems.length} thing(s) looked wrong: read them, fix them and draw again. Do not tell the person they are ready.` : ""}`,
      data: {
        lookedWrong: result.problems,
        eachScreenShowed: result.seen,
        personsOwnKept: result.kept,
      },
    };
  },
  async prove(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const kit = await ctx.services.stores.kit(project.id);
    const stores = inputs.store ? [inputs.store] : [...STORE_IDS];
    const missing = checkStoreKit(kit, stores).filter((p) => p.where.startsWith("screenshots"));
    const sets = stores.flatMap((store) =>
      shotSpecsFor(store, kit.app.tablet).map((spec) => spec.label),
    );
    const wrong = kit.shotProblems;
    return {
      kind: "screenshots_drawn",
      target: project.name,
      ok: missing.length === 0 && wrong.length === 0,
      detail: missing.length
        ? missing
            .map((p) => `${p.where}: ${p.message}`)
            .join(" ")
            .slice(0, 500)
        : wrong.length
          ? `Drawn, but ${wrong.length} thing(s) looked wrong: ${wrong.slice(0, 3).join(" ")}`.slice(
              0,
              500,
            )
          : `Every set is there at its exact size, and nothing looked wrong: ${sets.join(", ")}.`,
    };
  },
};

// ------------------------------------------------------------------ store steps

const registerBundleId: OpsAction<z.infer<typeof appInput>> = {
  name: "register_bundle_id",
  description:
    "Register the app's bundle id with Apple, so a person can pick it when they create the app in App Store Connect (Apple's API cannot create the app itself).",
  input: appInput,
  risk: "change",
  touches: storeTouch("manage"),
  words: (inputs) => `Register ${inputs.app}'s bundle id with Apple`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const result = await ctx.services.stores.registerBundleId(project);
    return { ok: true, summary: result };
  },
  async prove(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const ok = await ctx.services.stores.bundleIdRegistered(project);
    return {
      kind: "bundle_id_registered",
      target: project.name,
      ok,
      detail: ok ? "Apple has it." : "Apple does not have it.",
    };
  },
};

const storeInput = z.object({ app: appField, store: storeField }).strict();

const buildForStore: OpsAction<z.infer<typeof storeInput>> = {
  name: "build_for_store",
  description:
    "Build the app for one store with its store pipeline (store_pipeline, then create_pipeline, first), with the next build number, and wait for it (up to 75 minutes). App Store: built, signed and uploaded on the team's Mac. Google Play: a signed .aab kept for release_to_testing.",
  input: storeInput,
  risk: "change",
  touches: async (_ctx, inputs) => [
    { kind: "store", name: inputs.app, need: "manage" },
    {
      kind: "pipeline",
      name: storePipelineName(inputs.app, inputs.store),
      need: "manage",
      contents: true,
    },
  ],
  words: (inputs) => `Build ${inputs.app} for ${STORE_NAMES[inputs.store]} (the next build number)`,
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    const name = storePipelineName(project.name, inputs.store);
    const pipeline = await ctx.services.store.pipelines.pipelines.findByName(ctx.teamId, name);
    if (!pipeline)
      return {
        ok: false,
        summary: `There is no pipeline "${name}": make it with store_pipeline and create_pipeline first.`,
      };
    const next = await ctx.services.stores.nextBuild(project, inputs.store);
    const startedAt = new Date().toISOString();
    const started = await ctx.services.pipelines.startRun(ctx.user, ctx.teamId, pipeline.id, {
      inputs: { version: next.version, build: String(next.build) },
    });
    const ended = await waitUntil(
      async () => {
        const detail = await ctx.services.pipelines.getRun(ctx.user, ctx.teamId, started.id);
        if (
          detail.status === "waiting" &&
          !(await approvalStands(ctx.services.store, ctx.jobId, startedAt))
        )
          return null;
        return ["passed", "failed", "cancelled", "timed_out"].includes(detail.status)
          ? detail
          : null;
      },
      75 * 60_000,
      5000,
    );
    if (!ended)
      return { ok: false, summary: `${name} #${started.number} is still going after 75 minutes.` };
    if (ended.status !== "passed") {
      const logs = await ctx.services.pipelines.logs(ctx.user, ctx.teamId, ended.id, 0);
      return {
        ok: false,
        summary: `${name} #${ended.number} ${ended.status}.`,
        data: {
          lastLines: logs.lines
            .slice(-40)
            .map((line) => line.text)
            .join("\n"),
        },
      };
    }
    await ctx.services.stores.recordBuild(project.id, inputs.store, { ...next, runId: ended.id });
    return {
      ok: true,
      summary: `${name} #${ended.number} passed: ${next.version} (${next.build})${inputs.store === "appstore" ? " is uploaded to App Store Connect" : " is built and signed"}.`,
      data: { runId: ended.id, version: next.version, build: next.build },
    };
  },
  async prove(ctx, inputs, outcome) {
    const runId = (outcome.data as { runId?: string } | undefined)?.runId;
    const run = runId ? await ctx.services.store.pipelines.runs.findById(runId) : null;
    if (inputs.store === "googleplay" && run?.status === "passed") {
      const ok = await ctx.services.stores
        .androidBundle(run.id)
        .then((bytes) => bytes.length > 0)
        .catch(() => false);
      return {
        kind: "store_build",
        target: inputs.app,
        ok,
        detail: ok ? "The signed .aab is kept." : "The run kept no .aab.",
      };
    }
    return {
      kind: "store_build",
      target: inputs.app,
      ok: run?.status === "passed",
      detail: run ? `The run ${run.status}.` : "No run.",
    };
  },
};

async function statusProof(
  ctx: ActionContext,
  app: string,
  store: StoreId,
  test: (state: { raw: string | null; testing: string | null; state: string }) => boolean,
  kind: string,
) {
  const project = await mobileApp(ctx, app);
  const status = await ctx.services.stores.status(project, store);
  const facts = { raw: status.raw, testing: status.testing?.state ?? null, state: status.state };
  return {
    kind,
    target: `${project.name} on ${STORE_NAMES[store]}`,
    ok: !status.error && test(facts),
    detail:
      status.error ??
      `${status.state}${status.testing ? `; testing: ${status.testing.state}${status.testing.build ? ` (${status.testing.build})` : ""}` : ""}.`,
  };
}

const releaseToTesting: OpsAction<z.infer<typeof storeInput>> = {
  name: "release_to_testing",
  description:
    "Put the newest build in testers' hands: App Store, once Apple has processed it (waits up to 25 minutes), into TestFlight's internal group; Google Play, uploaded into Internal testing.",
  input: storeInput,
  risk: "change",
  touches: storeTouch("manage"),
  words: (inputs) =>
    `Put ${inputs.app}'s newest build in ${inputs.store === "appstore" ? "TestFlight" : "Google Play's Internal testing"}`,
  undo: (inputs) =>
    inputs.store === "appstore"
      ? "Expire the build in TestFlight"
      : "Halt the internal release in Play Console",
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    return { ok: true, summary: await ctx.services.stores.releaseToTesting(project, inputs.store) };
  },
  prove: (ctx, inputs) =>
    statusProof(
      ctx,
      inputs.app,
      inputs.store,
      (s) =>
        inputs.store === "appstore" ? s.testing === "Ready in TestFlight" : s.testing !== null,
      "in_testing",
    ),
};

const pushStoreListing: OpsAction<z.infer<typeof storeInput>> = {
  name: "push_store_listing",
  description:
    "Send the approved listing and screenshots to the store (App Store: the version being prepared, the app info, category, age rating, App Review's details; Google Play: listing, images, icon). Only what a person approved goes.",
  input: storeInput,
  risk: "change",
  touches: storeTouch("manage"),
  words: (inputs) =>
    `Send ${inputs.app}'s approved listing and screenshots to ${STORE_NAMES[inputs.store]}`,
  undo: () => "Send the earlier listing again (the kit keeps its history in the Activity)",
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    return { ok: true, summary: await ctx.services.stores.pushListing(project, inputs.store) };
  },
  prove: (ctx, inputs) => statusProof(ctx, inputs.app, inputs.store, () => true, "listing_sent"),
};

const submitInput = z
  .object({
    app: appField,
    store: storeField,
    /** App Store: release over seven days once approved. */
    phased: z.boolean().optional(),
    /** Google Play: the share of people who get it first, 0.01–1. */
    rollout: z.number().min(0.01).max(1).optional(),
  })
  .strict();

const submitForReview: OpsAction<z.infer<typeof submitInput>> = {
  name: "submit_for_review",
  description:
    "Send the app to the store's review: the approved listing first, then the tested build. App Store: App Review (usually 1–2 days). Google Play: the build from Internal testing goes to production, which Google reviews. A person confirms this step on its own.",
  input: submitInput,
  risk: "always-ask",
  touches: storeTouch("manage"),
  words: (inputs) =>
    `Submit ${inputs.app} to ${inputs.store === "appstore" ? "App Review" : "Google Play's production review"}${inputs.phased ? ", released over 7 days once approved" : ""}${inputs.rollout && inputs.rollout < 1 ? `, to ${Math.round(inputs.rollout * 100)}% of people first` : ""}`,
  undo: (inputs) =>
    inputs.store === "appstore"
      ? "Remove it from review in App Store Connect"
      : "Halt the production release in Play Console",
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    return {
      ok: true,
      summary: await ctx.services.stores.submitForReview(project, inputs.store, {
        ...(inputs.phased !== undefined ? { phased: inputs.phased } : {}),
        ...(inputs.rollout !== undefined ? { rollout: inputs.rollout } : {}),
      }),
    };
  },
  prove: (ctx, inputs) =>
    statusProof(
      ctx,
      inputs.app,
      inputs.store,
      (s) =>
        inputs.store === "appstore"
          ? [
              "WAITING_FOR_REVIEW",
              "IN_REVIEW",
              "READY_FOR_REVIEW",
              "PENDING_DEVELOPER_RELEASE",
              "PENDING_APPLE_RELEASE",
              "READY_FOR_SALE",
              "READY_FOR_DISTRIBUTION",
              "ACCEPTED",
            ].includes(s.raw ?? "")
          : ["completed", "inProgress", "draft"].includes(s.raw ?? ""),
      "submitted",
    ),
};

const releaseInput = z
  .object({ app: appField, store: storeField, rollout: z.number().min(0.01).max(1).optional() })
  .strict();

const releaseApp: OpsAction<z.infer<typeof releaseInput>> = {
  name: "release_app",
  description:
    "Put an approved version in people's hands: App Store, release a version Apple approved that waits for you; Google Play, roll production out to a share of people (rollout) or everyone. A person confirms this step on its own.",
  input: releaseInput,
  risk: "always-ask",
  touches: storeTouch("manage"),
  words: (inputs) =>
    `Release ${inputs.app} on ${STORE_NAMES[inputs.store]}${inputs.rollout && inputs.rollout < 1 ? ` to ${Math.round(inputs.rollout * 100)}% of people` : " to everyone"}`,
  undo: (inputs) =>
    inputs.store === "appstore"
      ? "Remove the version from sale in App Store Connect"
      : "Halt the rollout in Play Console",
  async run(ctx, inputs) {
    const project = await mobileApp(ctx, inputs.app);
    return {
      ok: true,
      summary: await ctx.services.stores.release(
        project,
        inputs.store,
        inputs.rollout !== undefined ? { rollout: inputs.rollout } : {},
      ),
    };
  },
  prove: (ctx, inputs) =>
    statusProof(
      ctx,
      inputs.app,
      inputs.store,
      (s) =>
        inputs.store === "appstore"
          ? [
              "READY_FOR_SALE",
              "READY_FOR_DISTRIBUTION",
              "PROCESSING_FOR_APP_STORE",
              "PROCESSING_FOR_DISTRIBUTION",
              "PENDING_APPLE_RELEASE",
            ].includes(s.raw ?? "")
          : ["completed", "inProgress"].includes(s.raw ?? ""),
      "released",
    ),
};

// Store work that changes something: once a person fixed what it failed on (a key or password in
// Vault, the kit), it may be tried again.
for (const action of [
  makeScreenshots,
  registerBundleId,
  buildForStore,
  releaseToTesting,
  pushStoreListing,
  submitForReview,
  releaseApp,
] as unknown as OpsAction<{ app: string }>[]) {
  action.dependsOn = async (ctx, inputs) =>
    ctx.services.stores.storeState(await mobileApp(ctx, inputs.app));
}

export const STORE_ACTIONS = [
  storeReadiness,
  storeStatus,
  readStoreKit,
  storePrivacyAnswers,
  storeAppScreens,
  storePipeline,
  storeReviews,
  setStoreDetails,
  makeScreenshots,
  registerBundleId,
  buildForStore,
  releaseToTesting,
  pushStoreListing,
  submitForReview,
  releaseApp,
] as unknown as OpsAction[];
