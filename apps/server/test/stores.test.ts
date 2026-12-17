import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyStoreKitPatch,
  emptyStoreKit,
  parsePipelineFile,
  pipelineVaultNames,
  type StoreKit,
} from "@zelyq/core";
import forge from "node-forge";
import sharp from "sharp";
import { checkBlocks } from "../src/services/ops/blocks.js";
import { routeOf, STORE_ACTIONS } from "../src/services/ops/catalogue/stores.js";
import {
  AppleCallError,
  AppStoreConnect,
  appleLocalesFor,
  appleToken,
  normalisePem,
} from "../src/services/stores/apple.js";
import { makeUploadKeystore } from "../src/services/stores/keystore.js";
import { StoreKitFiles } from "../src/services/stores/kit-files.js";
import { storePipelineName, storePipelineSource } from "../src/services/stores/pipelines.js";
import {
  bundleRefusal,
  GooglePlay,
  isDraftAppRefusal,
  PlayCallError,
  readServiceAccount,
  sendBundle,
  serviceAccountAssertion,
} from "../src/services/stores/play.js";
import {
  nearlySame,
  type StoreScreensInput,
  StoreService,
  StoreStepError,
} from "../src/services/stores/service.js";

/**
 * The App Store and Google Play: the clients against fake stores, the keys
 * Zelyq makes, the pipelines Ops writes, and the kit on disk. The real stores
 * are not called here.
 */

const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const applePem = ec.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const appleKey = {
  keyId: "ABC123DEF4",
  issuerId: "57246542-96fe-1a63-e053-0824d011072a",
  privateKey: applePem,
};

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const account = {
  client_email: "zelyq@project.iam.gserviceaccount.com",
  private_key: rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

type Call = { method: string; url: string; body: unknown; headers: Record<string, string> };

/** A fake store: answers by "METHOD url-prefix", records every call. */
function fakeFetch(routes: Record<string, (call: Call) => { status?: number; json?: unknown }>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    let body: unknown = init?.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        // a form body stays as text
      }
    }
    const call = { method, url, body, headers: (init?.headers ?? {}) as Record<string, string> };
    calls.push(call);
    const key = Object.keys(routes)
      .filter((prefix) => `${method} ${url}`.startsWith(prefix))
      .sort((a, b) => b.length - a.length)[0];
    const answer = key
      ? routes[key]?.(call)
      : { status: 404, json: { errors: [{ title: "Not found" }] } };
    const status = answer?.status ?? 200;
    return new Response(answer?.json === undefined ? null : JSON.stringify(answer.json), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls };
}

test("Apple: the token is ES256, signed with the key, for App Store Connect, and lasts under 20 minutes", () => {
  const now = Date.UTC(2026, 0, 1);
  const token = appleToken(appleKey, now);
  const [header, payload, signature] = token.split(".");
  const head = JSON.parse(Buffer.from(header ?? "", "base64url").toString());
  const body = JSON.parse(Buffer.from(payload ?? "", "base64url").toString());
  assert.deepEqual(head, { alg: "ES256", kid: "ABC123DEF4", typ: "JWT" });
  assert.equal(body.iss, appleKey.issuerId);
  assert.equal(body.aud, "appstoreconnect-v1");
  assert.ok(body.exp - body.iat <= 20 * 60);
  const ok = verify(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    { key: ec.publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature ?? "", "base64url"),
  );
  assert.ok(ok, "Apple can check the signature with the public key");
});

test("a .p8 pasted on one line, or with \\n written out, still reads", () => {
  const flat = applePem.replace(/\n/g, " ");
  assert.equal(normalisePem(flat).trim().split("\n")[0], "-----BEGIN PRIVATE KEY-----");
  assert.ok(appleToken({ ...appleKey, privateKey: flat }));
  assert.ok(appleToken({ ...appleKey, privateKey: applePem.replace(/\n/g, "\\n") }));
});

test("Apple: an answer it refuses says Apple's own words; only App Store Connect paths are called", async () => {
  const { fetch } = fakeFetch({
    "GET https://api.appstoreconnect.apple.com/v1/apps": () => ({
      status: 403,
      json: {
        errors: [{ title: "Forbidden", detail: "The API key in use does not allow this request" }],
      },
    }),
  });
  const apple = new AppStoreConnect(appleKey, fetch);
  await assert.rejects(apple.findApp("com.acme.shop"), (error: unknown) => {
    assert.ok(error instanceof AppleCallError);
    assert.equal(error.status, 403);
    assert.match(error.message, /does not allow this request/);
    return true;
  });
  await assert.rejects(
    apple.request("GET", "https://elsewhere.example/v1/apps"),
    /Not an App Store Connect path/,
  );
});

test("Apple: the bundle id is registered only when Apple does not have it", async () => {
  let registered = false;
  const { fetch, calls } = fakeFetch({
    "GET https://api.appstoreconnect.apple.com/v1/bundleIds": () => ({
      json: {
        data: registered
          ? [{ id: "B1", type: "bundleIds", attributes: { identifier: "com.acme.shop" } }]
          : [],
      },
    }),
    "POST https://api.appstoreconnect.apple.com/v1/bundleIds": () => {
      registered = true;
      return { status: 201, json: { data: { id: "B1", type: "bundleIds", attributes: {} } } };
    },
  });
  const apple = new AppStoreConnect(appleKey, fetch);
  assert.equal(await apple.hasBundleId("com.acme.shop"), false);
  assert.deepEqual(await apple.ensureBundleId("com.acme.shop", "Acme Shop!"), {
    id: "B1",
    created: true,
  });
  const post = calls.find((call) => call.method === "POST");
  assert.equal(
    (post?.body as { data: { attributes: { name: string } } } | undefined)?.data.attributes.name,
    "Acme Shop",
  );
  assert.deepEqual(await apple.ensureBundleId("com.acme.shop", "Acme Shop"), {
    id: "B1",
    created: false,
  });
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
});

test("Apple: the age rating answers the questions Apple added, and one it adds later is answered no", async () => {
  const sent: Record<string, unknown>[] = [];
  const { fetch } = fakeFetch({
    "GET https://api.appstoreconnect.apple.com/v1/appInfos/I1/ageRatingDeclaration": () => ({
      json: { data: { id: "A1", type: "ageRatingDeclarations", attributes: {} } },
    }),
    "PATCH https://api.appstoreconnect.apple.com/v1/ageRatingDeclarations/A1": (call) => {
      const attributes = (call.body as { data: { attributes: Record<string, unknown> } }).data
        .attributes;
      sent.push(attributes);
      return "aNewQuestion" in attributes
        ? { json: { data: { id: "A1", type: "ageRatingDeclarations", attributes } } }
        : {
            status: 409,
            json: {
              errors: [
                {
                  title: "The provided entity is missing a required attribute",
                  detail:
                    "You must provide a value for the attribute 'aNewQuestion' with this request",
                },
              ],
            },
          };
    },
  });
  const apple = new AppStoreConnect(appleKey, fetch);
  await apple.setAgeRating("I1", { messagingAndChat: true });
  assert.equal(sent.length, 2);
  const last = sent[1] as Record<string, unknown>;
  assert.equal(last.ageAssurance, false);
  assert.equal(last.gunsOrOtherWeapons, "NONE");
  assert.equal(last.messagingAndChat, true, "the person's answer wins");
  assert.equal(last.aNewQuestion, false);
});

test("Apple: the account's apps and the app's names are read as App Store Connect has them", async () => {
  const { fetch } = fakeFetch({
    "GET https://api.appstoreconnect.apple.com/v1/apps": () => ({
      json: {
        data: [
          {
            id: "1",
            type: "apps",
            attributes: { name: "Shop App", bundleId: "com.acme.shop", primaryLocale: "en-GB" },
          },
          { id: "2", type: "apps", attributes: { name: "Other", bundleId: "de.other" } },
        ],
      },
    }),
    "GET https://api.appstoreconnect.apple.com/v1/appInfos/I1/appInfoLocalizations": () => ({
      json: {
        data: [
          {
            id: "L1",
            type: "appInfoLocalizations",
            attributes: { locale: "de-DE", name: "Shop App" },
          },
          {
            id: "L2",
            type: "appInfoLocalizations",
            attributes: { locale: "en-US", name: "Shop App" },
          },
        ],
      },
    }),
  });
  const apple = new AppStoreConnect(appleKey, fetch);
  assert.deepEqual(await apple.listApps(), [
    { id: "1", name: "Shop App", bundleId: "com.acme.shop", primaryLocale: "en-GB" },
    { id: "2", name: "Other", bundleId: "de.other", primaryLocale: null },
  ]);
  assert.deepEqual(await apple.appNames("I1"), { "de-DE": "Shop App", "en-US": "Shop App" });
});

test("Apple: screenshots are reserved, sent to Apple's host in parts, committed with their checksum, in order", async () => {
  let next = 0;
  const { fetch, calls } = fakeFetch({
    "GET https://api.appstoreconnect.apple.com/v1/appStoreVersionLocalizations/L1/appScreenshotSets":
      () => ({
        json: {
          data: [
            {
              id: "S1",
              type: "appScreenshotSets",
              attributes: { screenshotDisplayType: "APP_IPHONE_67" },
            },
          ],
        },
      }),
    "GET https://api.appstoreconnect.apple.com/v1/appScreenshotSets/S1/appScreenshots": () => ({
      json: { data: [{ id: "OLD", type: "appScreenshots", attributes: {} }] },
    }),
    "DELETE https://api.appstoreconnect.apple.com/v1/appScreenshots/OLD": () => ({ status: 204 }),
    "POST https://api.appstoreconnect.apple.com/v1/appScreenshots": () => {
      next += 1;
      return {
        status: 201,
        json: {
          data: {
            id: `N${next}`,
            type: "appScreenshots",
            attributes: {
              uploadOperations: [
                {
                  method: "PUT",
                  url: `https://store-upload.apple.com/part/${next}`,
                  offset: 0,
                  length: 3,
                  requestHeaders: [],
                },
              ],
            },
          },
        },
      };
    },
    "PUT https://store-upload.apple.com/": () => ({ status: 200 }),
    "PATCH https://api.appstoreconnect.apple.com/v1/appScreenshots/": () => ({
      json: { data: {} },
    }),
    "PATCH https://api.appstoreconnect.apple.com/v1/appScreenshotSets/S1/relationships/appScreenshots":
      () => ({ status: 204 }),
  });
  const apple = new AppStoreConnect(appleKey, fetch);
  const sent = await apple.replaceScreenshots("L1", "APP_IPHONE_67", [
    { name: "1.png", bytes: Buffer.from("abc") },
    { name: "2.png", bytes: Buffer.from("def") },
  ]);
  assert.deepEqual(sent, [
    { id: "N1", name: "1.png" },
    { id: "N2", name: "2.png" },
  ]);
  assert.ok(
    calls.some((call) => call.method === "DELETE"),
    "the old screenshot is removed",
  );
  const commit = calls.find(
    (call) => call.method === "PATCH" && call.url.endsWith("/v1/appScreenshots/N1"),
  );
  assert.equal(
    (commit?.body as { data: { attributes: { sourceFileChecksum: string } } } | undefined)?.data
      .attributes.sourceFileChecksum,
    "900150983cd24fb0d6963f7d28e17f72",
  );
  const order = calls.find((call) => call.url.endsWith("/relationships/appScreenshots"));
  assert.deepEqual(
    (order?.body as { data: { id: string }[] } | undefined)?.data.map((row) => row.id),
    ["N1", "N2"],
  );
});

// Apple accepts every request and then processes the image: one it refuses never shows, and a
// push that only counted requests said "8 screenshots" while App Store Connect showed none.
test("Apple: what Apple made of the screenshots is read back: shown, refused with its reason, still processing", async () => {
  const { fetch } = fakeFetch({
    "GET https://api.appstoreconnect.apple.com/v1/appScreenshots/A": () => ({
      json: {
        data: {
          id: "A",
          type: "appScreenshots",
          attributes: { assetDeliveryState: { state: "COMPLETE" } },
        },
      },
    }),
    "GET https://api.appstoreconnect.apple.com/v1/appScreenshots/B": () => ({
      json: {
        data: {
          id: "B",
          type: "appScreenshots",
          attributes: {
            assetDeliveryState: {
              state: "FAILED",
              errors: [
                { code: "IMAGE_INCORRECT_DIMENSIONS", description: "The dimensions are wrong." },
              ],
            },
          },
        },
      },
    }),
    "GET https://api.appstoreconnect.apple.com/v1/appScreenshots/C": () => ({
      json: {
        data: {
          id: "C",
          type: "appScreenshots",
          attributes: { assetDeliveryState: { state: "UPLOAD_COMPLETE" } },
        },
      },
    }),
  });
  const apple = new AppStoreConnect(appleKey, fetch);
  const result = await apple.screenshotResults(
    [
      { id: "A", name: "1.png" },
      { id: "B", name: "2.png" },
      { id: "C", name: "3.png" },
      { id: "D", name: "4.png" },
    ],
    { waitMs: 0 },
  );
  assert.equal(result.done, 1);
  assert.deepEqual(result.failed, [
    { name: "2.png", reason: "The dimensions are wrong." },
    { name: "4.png", reason: "Apple no longer has it" },
  ]);
  assert.deepEqual(result.pending, ["3.png"]);
});

// The kit said en-US, the app's primary language was English (U.K.): the listing went into a
// second language App Store Connect does not show first.
test("Apple: the kit's main listing goes into the app's primary language; others keep theirs", () => {
  assert.deepEqual(appleLocalesFor(["en-US", "de-DE"], "en-US", "en-GB"), [
    { kit: "en-US", apple: "en-GB" },
    { kit: "de-DE", apple: "de-DE" },
  ]);
  assert.deepEqual(appleLocalesFor(["en-US"], "en-US", "en-US"), [
    { kit: "en-US", apple: "en-US" },
  ]);
  assert.deepEqual(appleLocalesFor(["en-US"], "en-US", null), [{ kit: "en-US", apple: "en-US" }]);
  // A second kit language that would land on the same App Store Connect language is not sent.
  assert.deepEqual(appleLocalesFor(["en-US", "en-GB", "fr-FR"], "en-US", "en-GB"), [
    { kit: "en-US", apple: "en-GB" },
    { kit: "fr-FR", apple: "fr-FR" },
  ]);
});

test("Apple: an upload to a host that is not Apple's is refused, and nothing is sent there", async () => {
  const { fetch, calls } = fakeFetch({
    "GET https://api.appstoreconnect.apple.com/v1/appStoreVersionLocalizations/L1/appScreenshotSets":
      () => ({
        json: {
          data: [
            {
              id: "S1",
              type: "appScreenshotSets",
              attributes: { screenshotDisplayType: "APP_IPHONE_67" },
            },
          ],
        },
      }),
    "GET https://api.appstoreconnect.apple.com/v1/appScreenshotSets/S1/appScreenshots": () => ({
      json: { data: [] },
    }),
    "POST https://api.appstoreconnect.apple.com/v1/appScreenshots": () => ({
      status: 201,
      json: {
        data: {
          id: "N1",
          type: "appScreenshots",
          attributes: {
            uploadOperations: [
              { method: "PUT", url: "https://apple.com.evil.example/x", offset: 0, length: 3 },
            ],
          },
        },
      },
    }),
  });
  const apple = new AppStoreConnect(appleKey, fetch);
  await assert.rejects(
    apple.replaceScreenshots("L1", "APP_IPHONE_67", [{ name: "1.png", bytes: Buffer.from("abc") }]),
    /not Apple's/,
  );
  assert.ok(!calls.some((call) => call.url.includes("evil")));
});

test("Google Play: the service account JSON is read, and a file that is not one is refused plainly", () => {
  assert.equal(readServiceAccount(JSON.stringify(account)).client_email, account.client_email);
  assert.throws(() => readServiceAccount("not json"), /not the service account's JSON/);
  assert.throws(() => readServiceAccount("{}"), /no client_email or private_key/);
});

test("Google Play: the token request is RS256 for the Android Publisher scope; a foreign token address is refused", async () => {
  const assertion = serviceAccountAssertion(
    { ...account, token_uri: "https://oauth2.googleapis.com/token" },
    Date.UTC(2026, 0, 1),
  );
  const [header, payload, signature] = assertion.split(".");
  const body = JSON.parse(Buffer.from(payload ?? "", "base64url").toString());
  assert.equal(JSON.parse(Buffer.from(header ?? "", "base64url").toString()).alg, "RS256");
  assert.equal(body.scope, "https://www.googleapis.com/auth/androidpublisher");
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      rsa.publicKey,
      Buffer.from(signature ?? "", "base64url"),
    ),
  );

  const { fetch, calls } = fakeFetch({});
  for (const token_uri of [
    "https://attacker.example/token",
    "http://oauth2.googleapis.com/token",
    "https://oauth2.googleapis.com:8443/token",
    "https://oauth2.googleapis.com/elsewhere",
    "http://169.254.169.254/latest/meta-data",
    "not a url",
  ]) {
    const play = new GooglePlay({ ...account, token_uri }, "com.acme.shop", fetch);
    await assert.rejects(play.verify(), /not Google's/, token_uri);
  }
  assert.equal(calls.length, 0, "the signed request never leaves for another address");
});

test("Google Play: work happens inside an edit, committed when it succeeds and thrown away when it fails", async () => {
  const base =
    "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.acme.shop";
  const { fetch, calls } = fakeFetch({
    "POST https://oauth2.googleapis.com/token": () => ({
      json: { access_token: "T", expires_in: 3600 },
    }),
    [`POST ${base}/edits`]: (call) =>
      call.url.endsWith(":commit") ? { json: {} } : { json: { id: "E1" } },
    [`PUT ${base}/edits/E1/listings/en-US`]: () => ({ json: {} }),
    [`DELETE ${base}/edits/E1`]: () => ({ status: 204 }),
    [`GET ${base}/edits/E1/tracks`]: () => ({
      status: 500,
      json: { error: { message: "Backend error" } },
    }),
  });
  const play = new GooglePlay(account, "com.acme.shop", fetch);
  await play.inEdit((edit) =>
    play.setListing(edit, "en-US", { title: "Shop", shortDescription: "s", fullDescription: "f" }),
  );
  assert.ok(
    calls.some((call) => call.url.endsWith("/edits/E1:commit")),
    "the listing is committed",
  );
  assert.equal(
    calls.filter((call) => call.url === "https://oauth2.googleapis.com/token").length,
    1,
    "one token for the hour",
  );
  assert.equal(
    calls.find((call) => call.url.includes("/listings/"))?.headers.authorization,
    "Bearer T",
  );

  await assert.rejects(
    play.inEdit((edit) => play.tracks(edit)),
    /Backend error/,
  );
  assert.ok(
    calls.some((call) => call.method === "DELETE" && call.url.endsWith("/edits/E1")),
    "a failed edit is thrown away",
  );
  assert.ok(
    isDraftAppRefusal(new Error("Only releases with status draft may be created on draft app.")),
  );
});

test("Google Play: a bundle goes to its track in one edit; a never-published app takes it as a draft", async () => {
  const base =
    "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.acme.shop";
  let published = true;
  const { fetch, calls } = fakeFetch({
    "POST https://oauth2.googleapis.com/token": () => ({
      json: { access_token: "T", expires_in: 3600 },
    }),
    [`POST ${base}/edits`]: (call) =>
      call.url.includes(":commit") ? { json: {} } : { json: { id: "E1" } },
    "POST https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/com.acme.shop/edits/E1/bundles":
      () => ({ json: { versionCode: 96 } }),
    [`PUT ${base}/edits/E1/tracks/production`]: (call) =>
      published || (call.body as { releases: { status: string }[] }).releases[0]?.status === "draft"
        ? { json: {} }
        : {
            status: 400,
            json: {
              error: { message: "Only releases with status draft may be created on draft app." },
            },
          },
    [`DELETE ${base}/edits/E1`]: () => ({ status: 204 }),
  });
  const play = new GooglePlay(account, "com.acme.shop", fetch);
  const release = {
    track: "production",
    status: "inProgress" as const,
    userFraction: 0.1,
    name: (code: number) => `1.2.0 (${code})`,
    changesNotSentForReview: true,
  };

  assert.deepEqual(await sendBundle(play, Buffer.from("aab"), release), {
    versionCode: 96,
    draft: false,
  });
  const track = calls.find((call) => call.url.endsWith("/tracks/production"));
  assert.deepEqual(track?.body, {
    track: "production",
    releases: [
      { name: "1.2.0 (96)", versionCodes: ["96"], status: "inProgress", userFraction: 0.1 },
    ],
  });
  assert.ok(
    calls.some((call) => call.url.endsWith("/edits/E1:commit?changesNotSentForReview=true")),
    "Play's own option goes with the commit",
  );

  published = false;
  calls.length = 0;
  assert.deepEqual(await sendBundle(play, Buffer.from("aab"), release), {
    versionCode: 96,
    draft: true,
  });
  assert.ok(
    calls.some((call) => call.method === "DELETE"),
    "the refused edit is thrown away before the draft",
  );

  // What a person does about Google's refusals, in plain words.
  assert.match(
    bundleRefusal(new PlayCallError("Google Play answered 404: not found", 404), "com.acme.shop") ??
      "",
    /first \.aab by hand/,
  );
  assert.match(
    bundleRefusal(new PlayCallError("Google Play answered 403: denied", 403), "com.acme.shop") ??
      "",
    /Users and permissions/,
  );
  assert.match(
    bundleRefusal(
      new PlayCallError("Google Play answered 403: Version code 96 has already been used.", 403),
      "com.acme.shop",
    ) ?? "",
    /higher build-number/,
  );
  assert.equal(bundleRefusal(new Error("socket hang up"), "com.acme.shop"), null);
});

test("the Android upload key: a PKCS#12 that opens with its password, holding the key and its certificate", () => {
  const made = makeUploadKeystore(
    { commonName: "com.acme.shop", organization: "Acme" },
    new Date(Date.UTC(2026, 0, 1)),
  );
  assert.equal(made.alias, "upload");
  assert.ok(made.password.length >= 24);
  assert.match(made.sha256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.ok(new Date(made.validUntil).getUTCFullYear() >= 2051, "Google asks for 25 years or more");
  const der = forge.util.decode64(made.keystore);
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(der), made.password);
  const certs = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [];
  const keys =
    p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
      forge.pki.oids.pkcs8ShroudedKeyBag
    ] ?? [];
  assert.equal(certs.length, 1);
  assert.equal(keys.length, 1);
  assert.equal(keys[0]?.attributes.friendlyName?.[0], "upload");
  assert.throws(() => forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(der), "wrong password"));
});

function readyKit(): StoreKit {
  return applyStoreKitPatch(emptyStoreKit(), {
    app: {
      bundleId: "com.acme.shop",
      package: "com.acme.shop",
      appleTeamId: "ABCDE12345",
      appleKeyId: "ABC123DEF4",
      appleIssuerId: "57246542-96fe-1a63-e053-0824d011072a",
      version: "1.2.0",
    },
  });
}

test("the store pipelines Ops writes are building blocks only: no command a person must read", () => {
  for (const store of ["appstore", "googleplay"] as const) {
    const made = storePipelineSource({
      app: "Shop",
      store,
      kit: readyKit(),
      machine: store === "appstore" ? ["macos"] : "local",
      lockfile: true,
    });
    assert.ok(made.ok, store);
    if (!made.ok) continue;
    const blocks = checkBlocks(made.source);
    assert.ok(blocks.ok, `${store}: ${"error" in blocks ? blocks.error : ""}`);
    assert.deepEqual(blocks.free, [], `${store}: ${blocks.free.join(", ")}`);
    assert.deepEqual(blocks.deploysTo, [], "a store build deploys nowhere");
    const parsed = parsePipelineFile(made.source, { version: "1.2.0", build: "7" });
    assert.ok(parsed.ok && parsed.file);
    if (!parsed.ok || !parsed.file) continue;
    const names = pipelineVaultNames(parsed.file);
    if (store === "appstore") assert.deepEqual(names, ["APPSTORE_CONNECT_API_KEY"]);
    else
      assert.deepEqual(names, [
        "ANDROID_UPLOAD_KEYSTORE",
        "ANDROID_UPLOAD_KEYSTORE_PASSWORD",
        "ANDROID_UPLOAD_KEY_PASSWORD",
      ]);
    assert.doesNotMatch(
      made.source,
      /BEGIN PRIVATE KEY|password: [^v]/,
      "no secret value is written into the file",
    );
  }
  assert.equal(storePipelineName("Shop", "appstore"), "Shop App Store build");
});

test("a store pipeline says what is missing instead of writing a broken one", () => {
  const made = storePipelineSource({
    app: "Shop",
    store: "appstore",
    kit: emptyStoreKit(),
    machine: ["macos"],
    lockfile: false,
  });
  assert.equal(made.ok, false);
  if (!made.ok) assert.ok(made.missing.length > 0);
});

test("Expo Router files become the paths Ops can photograph", () => {
  assert.equal(routeOf("app/index.tsx"), "/");
  assert.equal(routeOf("app/(tabs)/settings.tsx"), "/settings");
  assert.equal(
    routeOf("app/products/[id].tsx"),
    "/products/[id]",
    "shown as it is: Ops fills in a real id",
  );
  assert.equal(routeOf("app/_layout.tsx"), null);
  assert.equal(routeOf("app/styles.css"), null);
});

test("the kit on disk: written whole, read back, one change at a time, and ids that are not ids are refused", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-store-kits-"));
  try {
    const files = new StoreKitFiles(root);
    assert.equal(await files.exists("prj_one"), false);
    assert.deepEqual((await files.read("prj_one")).screens, []);
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        files.update("prj_one", (kit) => ({
          ...kit,
          ageRating: { ...kit.ageRating, [`q${index}`]: true },
        })),
      ),
    );
    const kit = await files.read("prj_one");
    assert.equal(Object.keys(kit.ageRating).length, 8, "no change was lost to another");
    await assert.rejects(files.read("../../etc"));
    await assert.rejects(files.readShot("prj_one", "iphone-6.9", "en-US", "../kit.json"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("set_store_details: `app` names the app, and the kit's ids and version go under `details`", () => {
  const action = STORE_ACTIONS.find((row) => row.name === "set_store_details");
  assert.ok(action);
  const parsed = action.input.safeParse({
    app: "Shop",
    details: { bundleId: "com.acme.shop", version: "1.3.0", marketingUrl: "" },
    listings: { "en-US": { name: "Shop" } },
  });
  assert.ok(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues));
  assert.equal((parsed.data as { app: string }).app, "Shop");
  assert.equal(
    (parsed.data as { details: { bundleId: string } }).details.bundleId,
    "com.acme.shop",
  );
});

/** A phone screen: one colour, with a block where a screen's own content would be. */
function screen(color: string, block: { top: number; color: string } | null) {
  return sharp({ create: { width: 200, height: 400, channels: 3, background: color } })
    .composite(
      block
        ? [
            {
              input: {
                create: { width: 160, height: 120, channels: 3, background: block.color },
              },
              top: block.top,
              left: 20,
            },
          ]
        : [],
    )
    .png()
    .toBuffer();
}

test("two screens that differ only in barely a pixel are the same; different content is not", async () => {
  const logo = await screen("#ffffff", { top: 140, color: "#2244aa" });
  assert.equal(
    await nearlySame(logo, await screen("#ffffff", { top: 141, color: "#2244aa" })),
    true,
  );
  assert.equal(
    await nearlySame(logo, await screen("#ffffff", { top: 10, color: "#aa2222" })),
    false,
  );
});

test("make_screenshots: signs in with the password from Vault, says when screens look the same, and keeps what looked wrong", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-store-shots-"));
  const asked: StoreScreensInput[] = [];
  let vault = new Map<string, string>();
  const logo = await screen("#ffffff", { top: 140, color: "#2244aa" });
  try {
    const files = new StoreKitFiles(root);
    const stores = new StoreService({
      store: {} as never,
      files,
      runtime: {
        previewStatus: async () => ({ status: "running", url: "http://127.0.0.1:1" }),
        readFile: async () => {
          throw new Error("no file");
        },
        listFiles: async () => [],
      } as never,
      agent: {
        storeScreen: async () => {
          throw new Error("not used");
        },
        storeScreens: async (_id, input) => {
          asked.push(input);
          return {
            signIn: null,
            screens: input.screens.map(() => ({
              png: logo,
              topColor: "#ffffff",
              topDark: false,
              problems: [],
              text: "Shop",
            })),
          };
        },
        storeArt: async (_id, input) =>
          sharp({
            create: {
              width: input.width as number,
              height: input.height as number,
              channels: 3,
              background: "#123456",
            },
          })
            .png()
            .toBuffer(),
      },
      resolveSecrets: async (_team, names) =>
        new Map(
          names.flatMap((name) => (vault.has(name) ? [[name, vault.get(name) as string]] : [])),
        ),
      startPreview: async () => {
        throw new Error("not used");
      },
    });
    const project = {
      id: "prj_shots",
      name: "Shop",
      teamId: "team_1",
      template: "expo-react-native",
    };
    const caption = { "en-US": { title: "Your *tests*" } };
    await stores.patch(project, {
      screens: [
        { id: "home", path: "/", steps: [], caption },
        { id: "offers", path: "/offers", steps: [], caption },
        { id: "tests", path: "/tests", steps: [], caption },
      ],
      signIn: { path: "/login", submit: "Sign in" },
      review: { demoUser: "demo@acme.com" },
    });

    await assert.rejects(stores.makeScreenshots(project, { stores: ["appstore"] }), (error) => {
      assert.ok(error instanceof StoreStepError);
      assert.match(error.message, /not in Vault/);
      return true;
    });

    vault = new Map([["STORE_REVIEW_DEMO_PASSWORD", "Demo-pass-7"]]);
    await assert.rejects(
      stores.patch(project, { review: { notes: "Sign in with Demo-pass-7" } }),
      /never written into the kit/,
      "the password itself is refused, even without the word password",
    );

    const result = await stores.makeScreenshots(project, { stores: ["appstore"] });
    assert.equal(asked.length > 0, true);
    assert.deepEqual(asked.at(-1)?.signIn, {
      path: "/login",
      user: "demo@acme.com",
      password: "Demo-pass-7",
      submit: "Sign in",
    });
    assert.equal(asked.at(-1)?.screens.length, 3, "every screen in one browser");
    assert.ok(result.problems.some((problem) => /home and offers .* look the same/.test(problem)));
    assert.deepEqual(result.seen[0], {
      screen: "home",
      on: result.seen[0]?.on,
      locale: "en-US",
      words: "Shop",
    });
    const kit = await stores.kit(project.id);
    assert.deepEqual(
      kit.shotProblems,
      result.problems,
      "kept until drawn again with nothing wrong",
    );
    assert.ok(!JSON.stringify(kit).includes("Demo-pass-7"), "the password is nowhere in the kit");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a person's own screenshots are used as they are; a set with theirs is never drawn in again", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-store-own-"));
  const drawnScreen = await screen("#ffffff", { top: 20, color: "#aa2222" });
  const framed: Record<string, unknown>[] = [];
  const captured: string[] = [];
  try {
    const files = new StoreKitFiles(root);
    const stores = new StoreService({
      store: {} as never,
      files,
      runtime: {
        previewStatus: async () => ({ status: "running", url: "http://127.0.0.1:1" }),
        readFile: async () => {
          throw new Error("no file");
        },
        listFiles: async () => [],
      } as never,
      agent: {
        storeScreen: async () => {
          throw new Error("not used");
        },
        storeScreens: async (_id, input) => {
          captured.push(input.device);
          return {
            signIn: null,
            screens: input.screens.map(() => ({
              png: drawnScreen,
              topColor: "#ffffff",
              topDark: false,
              problems: [],
              text: "Your tests",
            })),
          };
        },
        storeArt: async (_id, input) => {
          framed.push(input);
          return sharp({
            create: {
              width: input.width as number,
              height: input.height as number,
              channels: 3,
              background: "#123456",
            },
          })
            .png()
            .toBuffer();
        },
      },
      resolveSecrets: async () => new Map(),
      startPreview: async () => {
        throw new Error("not used");
      },
    });
    const project = {
      id: "prj_own",
      name: "Shop",
      teamId: "team_1",
      template: "expo-react-native",
    };
    const image = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 4, background: "#33aa5580" } })
        .png()
        .toBuffer();

    // Their finished image at the exact size, and one of the same shape at half the size.
    let kit = await stores.addOwnShot(project, {
      set: "iphone-6.9",
      locale: "en-US",
      bytes: await image(1290, 2796),
      mode: "exact",
    });
    kit = await stores.addOwnShot(project, {
      set: "iphone-6.9",
      locale: "en-US",
      bytes: await image(645, 1398),
      mode: "exact",
    });
    const own = kit.shots["iphone-6.9"]?.["en-US"] ?? [];
    assert.equal(own.length, 2);
    assert.ok(own.every((shot) => shot.own && shot.width === 1290 && shot.height === 2796));
    const stored = await sharp(
      await files.readShot(project.id, "iphone-6.9", "en-US", own[0]?.file ?? ""),
    ).metadata();
    assert.equal(stored.hasAlpha, false, "no transparency: the stores refuse it");

    // Another shape is refused, and says what to do.
    await assert.rejects(
      stores.addOwnShot(project, {
        set: "iphone-6.9",
        locale: "en-US",
        bytes: await image(1080, 1920),
        mode: "exact",
      }),
      /must be 1290×2796.*Put it in the design/,
    );
    await assert.rejects(
      stores.addOwnShot(project, {
        set: "iphone-6.9",
        locale: "en-US",
        bytes: Buffer.from("nope"),
        mode: "exact",
      }),
      /not a PNG, JPEG or WebP/,
    );

    // A plain screen of any size, put in the design with a caption.
    kit = await stores.addOwnShot(project, {
      set: "android-phone",
      locale: "en-US",
      bytes: await image(720, 1600),
      mode: "design",
      title: "Your *tests*",
    });
    assert.equal(framed.at(-1)?.title, "Your *tests*");
    assert.equal(framed.at(-1)?.device, "android-phone");
    assert.equal(kit.shots["android-phone"]?.["en-US"]?.[0]?.own, true);
    await assert.rejects(
      stores.addOwnShot(project, {
        set: "android-phone",
        locale: "en-US",
        bytes: await image(720, 1600),
        mode: "design",
      }),
      /caption/,
    );

    // Ops draws: a set with theirs is left exactly as it is, not even captured.
    await stores.patch(project, {
      screens: [{ id: "home", path: "/", steps: [], caption: { "en-US": { title: "Home" } } }],
    });
    const drawnNow = await stores.makeScreenshots(project, { stores: ["appstore"] });
    assert.equal(drawnNow.drawn, 0);
    assert.deepEqual(drawnNow.kept, ['iPhone 6.9" (en-US)']);
    assert.deepEqual(captured, [], "nothing is captured for a set that is theirs");
    kit = await stores.kit(project.id);
    const set = kit.shots["iphone-6.9"]?.["en-US"] ?? [];
    assert.deepEqual(
      set.map((shot) => shot.file),
      own.map((shot) => shot.file),
      "exactly their two, untouched",
    );

    // A set Ops drew becomes theirs when they add one: what Ops drew there goes.
    await stores.patch(project, { app: { locales: ["de-DE"] } });
    await stores.makeScreenshots(project, { stores: ["googleplay"], locales: ["de-DE"] });
    kit = await stores.kit(project.id);
    const drawnDe = kit.shots["android-phone"]?.["de-DE"] ?? [];
    assert.ok(drawnDe.length > 0 && drawnDe.every((shot) => !shot.own), "Ops drew this set");
    kit = await stores.addOwnShot(project, {
      set: "android-phone",
      locale: "de-DE",
      bytes: await image(1080, 1920),
      mode: "exact",
    });
    assert.deepEqual(
      kit.shots["android-phone"]?.["de-DE"]?.map((shot) => shot.own),
      [true],
      "only theirs is left",
    );
    await assert.rejects(
      files.readShot(project.id, "android-phone", "de-DE", drawnDe[0]?.file ?? ""),
      "the drawn image is gone from disk too",
    );

    // When the person brings their own, Ops does not draw at all.
    await stores.patch(project, { shotsBy: "person" });
    await assert.rejects(
      stores.makeScreenshots(project, { stores: ["googleplay"] }),
      /brings their own/,
    );
    await stores.patch(project, { shotsBy: "ops" });

    // A person takes one out.
    kit = await stores.removeShot(project, "iphone-6.9", "en-US", set[0]?.file ?? "");
    assert.equal(kit.shots["iphone-6.9"]?.["en-US"]?.length, 1);
    await assert.rejects(files.readShot(project.id, "iphone-6.9", "en-US", set[0]?.file ?? ""));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
