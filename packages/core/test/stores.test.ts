import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePipelineFile, pipelineVaultNames } from "../src/pipelines.js";
import {
  applyStoreKitPatch,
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
