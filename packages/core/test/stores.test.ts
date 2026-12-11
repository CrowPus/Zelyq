import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePipelineFile, pipelineVaultNames } from "../src/pipelines.js";
import {
  applyStoreKitPatch,
  carriesPassword,
  checkStoreKit,
  emptyStoreKit,
  playLocale,
  readStoreKit,
  SHOT_SPECS,
  shotSpecsFor,
  storeKitApprovalBasis,
  storeKitPatchSchema,
} from "../src/stores.js";

test("the screenshot sizes are the stores' own", () => {
  const iphone = SHOT_SPECS.find((spec) => spec.id === "iphone-6.9");
  assert.equal(iphone?.width, 1290);
  assert.equal(iphone?.height, 2796);
  // The capture, at its scale, fills the image less the status bar drawn on top.
  assert.equal((iphone?.viewport.width ?? 0) * (iphone?.viewport.scale ?? 0), 1290);
  const feature = SHOT_SPECS.find((spec) => spec.id === "android-feature");
  assert.deepEqual([feature?.width, feature?.height], [1024, 500]);
  assert.ok(
    !shotSpecsFor("appstore", false).some((spec) => spec.device === "ipad"),
    "no iPad set for a phone-only app",
  );
  assert.ok(shotSpecsFor("appstore", true).some((spec) => spec.device === "ipad"));
  for (const spec of shotSpecsFor("googleplay", false)) assert.equal(spec.store, "googleplay");
});

test("an empty kit lists everything a store would refuse, each in its place", () => {
  const problems = checkStoreKit(emptyStoreKit());
  const where = problems.map((problem) => problem.where);
  for (const expected of [
    "app privacyPolicyUrl",
    "app bundleId",
    "app package",
    "listing en-US name",
    "screens",
  ]) {
    assert.ok(where.includes(expected), expected);
  }
  assert.ok(
    !checkStoreKit(emptyStoreKit(), ["googleplay"]).some((problem) => problem.store === "appstore"),
  );
});

test("App Store keywords with a space after a comma are refused: the spaces count", () => {
  const kit = applyStoreKitPatch(emptyStoreKit(), {
    listings: { "en-US": { keywords: "shop, cart" } },
  });
  assert.ok(
    checkStoreKit(kit, ["appstore"]).some((problem) =>
      /No spaces after the commas/.test(problem.message),
    ),
  );
});

test("limits are the stores': a 31-character App Store name is refused before anything is sent", () => {
  assert.equal(
    storeKitPatchSchema.safeParse({ listings: { "en-US": { name: "x".repeat(31) } } }).success,
    false,
  );
  assert.equal(
    storeKitPatchSchema.safeParse({ listings: { "en-US": { name: "x".repeat(30) } } }).success,
    true,
  );
  assert.equal(
    storeKitPatchSchema.safeParse({ app: { bundleId: "not a bundle id" } }).success,
    false,
  );
  assert.equal(
    storeKitPatchSchema.safeParse({ app: { privacyPolicyUrl: "acme.com/privacy" } }).success,
    false,
    "a full address",
  );
  assert.equal(
    storeKitPatchSchema.safeParse({
      app: { appleIssuerId: "57246542-96fe-1a63-e053-0824d011072a" },
    }).success,
    true,
    "Apple's own issuer ids are not RFC UUIDs",
  );
});

test("a patch merges; an empty string clears a field; removed screens take their drawings with them", () => {
  let kit = applyStoreKitPatch(emptyStoreKit(), {
    listings: { "en-US": { name: "Shop", subtitle: "Buy things" } },
    screens: [
      { id: "home", path: "/", steps: [], caption: { "en-US": { title: "Home" } } },
      { id: "cart", path: "/cart", steps: [], caption: { "en-US": { title: "Cart" } } },
    ],
  });
  kit.shots = {
    "iphone-6.9": {
      "en-US": [
        { file: "1.png", screenId: "home", width: 1290, height: 2796, bytes: 1, sha256: "a" },
        { file: "2.png", screenId: "cart", width: 1290, height: 2796, bytes: 1, sha256: "b" },
      ],
    },
  };
  kit = applyStoreKitPatch(kit, { listings: { "en-US": { subtitle: "" } } });
  assert.equal(kit.listings["en-US"]?.name, "Shop");
  assert.equal(kit.listings["en-US"]?.subtitle, undefined);
  kit = applyStoreKitPatch(kit, {
    screens: [{ id: "home", path: "/", steps: [], caption: { "en-US": { title: "Home" } } }],
  });
  assert.deepEqual(
    kit.shots["iphone-6.9"]?.["en-US"]?.map((shot) => shot.screenId),
    ["home"],
  );
});

test("what a person approves changes with anything that goes to a store, and not with what does not", () => {
  const kit = applyStoreKitPatch(emptyStoreKit(), { listings: { "en-US": { name: "Shop" } } });
  const before = storeKitApprovalBasis(kit);
  assert.notEqual(
    storeKitApprovalBasis(applyStoreKitPatch(kit, { listings: { "en-US": { name: "Shop!" } } })),
    before,
  );
  assert.equal(
    storeKitApprovalBasis({
      ...kit,
      builds: { appstore: { version: "1", build: 2, runId: null, at: "" } },
    }),
    before,
  );
});

test("a kit file from an older or broken write still opens", () => {
  assert.deepEqual(readStoreKit("not json").screens, []);
  const read = readStoreKit(
    JSON.stringify({ listings: { "en-US": { name: "Shop", nonsense: 1 } }, approved: null }),
  );
  assert.equal(
    read.listings["en-US"],
    undefined,
    "a listing the schema refuses is dropped, not trusted",
  );
  assert.equal(read.app.primaryLocale, "en-US");
});

test("Google Play's language codes from the App Store's", () => {
  assert.equal(playLocale("en-US"), "en-US");
  assert.equal(typeof playLocale("de-DE"), "string");
});

const IOS = `
name: Shop App Store build
runs-on: [macos]
stages:
  - name: Build
    steps:
      - store-build:
          platform: ios
          version: "1.0.0"
          build: "3"
          bundle-id: com.acme.shop
          team-id: ABCDE12345
          key-id: ABC123DEF4
          issuer-id: 57246542-96fe-1a63-e053-0824d011072a
          api-key: vault://APPSTORE_CONNECT_API_KEY
`;

test("a store-build step: its keys come from Vault only, and each platform needs its own fields", () => {
  const parsed = parsePipelineFile(IOS);
  assert.ok(parsed.ok, JSON.stringify(parsed.issues));
  if (parsed.ok && parsed.file)
    assert.deepEqual(pipelineVaultNames(parsed.file), ["APPSTORE_CONNECT_API_KEY"]);

  const plainKey = parsePipelineFile(
    IOS.replace("vault://APPSTORE_CONNECT_API_KEY", "-----BEGIN PRIVATE KEY-----"),
  );
  assert.equal(plainKey.ok, false, "a key written into the file is refused");

  const android = parsePipelineFile(IOS.replace("platform: ios", "platform: android"));
  assert.equal(android.ok, false, "Android needs its package and upload key");
});

test("a person may clear an optional field: an empty address or id is a clear, not an error", () => {
  const patch = storeKitPatchSchema.parse({
    app: { marketingUrl: "", appleCategory: "", bundleId: "" },
    review: { email: "" },
  });
  let kit = applyStoreKitPatch(emptyStoreKit(), {
    app: { marketingUrl: "https://acme.com", bundleId: "com.acme.shop" },
  });
  kit = applyStoreKitPatch(kit, patch);
  assert.equal(kit.app.marketingUrl, undefined);
  assert.equal(kit.app.bundleId, undefined);
  assert.equal(
    storeKitPatchSchema.safeParse({ app: { marketingUrl: "not an address" } }).success,
    false,
  );
});

test("a password never goes into the kit's notes; one already there is read, and said to be taken out", () => {
  for (const text of [
    "Password: Secret1!",
    "passwort ist Geheim9@",
    "pwd=hunter22",
    "Kennwort: abc1",
  ]) {
    assert.equal(carriesPassword(text), true, text);
  }
  for (const text of [
    "Sign in with the demo account; its password is set in App Store Connect.",
    "Tap the password field, then Sign in.",
    undefined,
  ]) {
    assert.equal(carriesPassword(text), false, String(text));
  }
  assert.equal(
    storeKitPatchSchema.safeParse({ review: { notes: "Login: demo@acme.com, Password: Secret1!" } })
      .success,
    false,
  );
  const kit = readStoreKit(
    JSON.stringify({
      review: { firstName: "Ada", notes: "Password: Secret1!" },
    }),
  );
  assert.equal(kit.review.firstName, "Ada", "the rest of the review is kept");
  assert.ok(checkStoreKit(kit).some((problem) => problem.where === "review notes"));
  const changed = applyStoreKitPatch(kit, { review: { demoUser: "demo@acme.com" } });
  assert.equal(changed.review.demoUser, "demo@acme.com", "other changes still go through");
  const cleaned = applyStoreKitPatch(kit, { review: { notes: "" } });
  assert.ok(!checkStoreKit(cleaned).some((problem) => problem.where === "review notes"));
});

test("the screenshots' sign-in is kept in the kit, needs the demo account, and is cleared with null", () => {
  let kit = applyStoreKitPatch(
    emptyStoreKit(),
    storeKitPatchSchema.parse({ signIn: { path: "/login", submit: "Sign in" } }),
  );
  assert.deepEqual(kit.signIn, { path: "/login", submit: "Sign in" });
  assert.ok(checkStoreKit(kit).some((problem) => problem.where === "review demoUser"));
  kit = applyStoreKitPatch(kit, { review: { demoUser: "demo@acme.com" } });
  assert.ok(!checkStoreKit(kit).some((problem) => problem.where === "review demoUser"));
  assert.deepEqual(readStoreKit(JSON.stringify(kit)).signIn, kit.signIn, "read back");
  kit = applyStoreKitPatch(kit, storeKitPatchSchema.parse({ signIn: null }));
  assert.equal(kit.signIn, null);
  assert.equal(storeKitPatchSchema.safeParse({ signIn: { path: "login" } }).success, false);
});

test("screenshots drawn with something wrong are not ready", () => {
  const kit = { ...emptyStoreKit(), shotProblems: ["home on iPhone: only a logo shows."] };
  assert.ok(checkStoreKit(kit).some((problem) => problem.where === "screenshots"));
  assert.deepEqual(readStoreKit(JSON.stringify(kit)).shotProblems, kit.shotProblems);
});

test("a person's own screenshots stay when the screens change", () => {
  const shot = (screenId: string, own?: boolean) => ({
    file: `01-${screenId}.png`,
    screenId,
    width: 1290,
    height: 2796,
    bytes: 1,
    sha256: "x",
    ...(own ? { own } : {}),
  });
  const kit = {
    ...emptyStoreKit(),
    shots: { "iphone-6.9": { "en-US": [shot("own-ab12", true), shot("home"), shot("gone")] } },
  };
  const next = applyStoreKitPatch(kit, {
    screens: [{ id: "home", path: "/", steps: [], caption: { "en-US": { title: "Home" } } }],
  });
  assert.deepEqual(
    next.shots["iphone-6.9"]?.["en-US"]?.map((s) => s.screenId),
    ["own-ab12", "home"],
  );
});

test("when the person brings their own screenshots, no screens or captions are asked for, only images", () => {
  let kit = { ...emptyStoreKit(), shotProblems: ["home on iPhone: only a logo."] };
  assert.ok(checkStoreKit(kit).some((problem) => problem.where === "screens"));
  kit = applyStoreKitPatch(kit, storeKitPatchSchema.parse({ shotsBy: "person" }));
  assert.equal(kit.shotsBy, "person");
  assert.deepEqual(kit.shotProblems, [], "what Ops drew wrong is no longer theirs to fix");
  const problems = checkStoreKit(kit);
  assert.ok(
    !problems.some(
      (problem) => problem.where === "screens" || problem.where.startsWith("screens "),
    ),
    "no screens or captions asked for",
  );
  assert.ok(
    problems.some(
      (problem) =>
        problem.where.startsWith("screenshots") &&
        /adds theirs on the Store page/.test(problem.message),
    ),
  );
  assert.equal(readStoreKit(JSON.stringify(kit)).shotsBy, "person");
  assert.equal(readStoreKit("{}").shotsBy, "ops");
});
