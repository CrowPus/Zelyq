import assert from "node:assert/strict";
import { test } from "node:test";
import { deployOptionsOf, parsePipelineFile } from "@zelyq/core";
import {
  privateName,
  proxiedHealthScript,
  removeAppScript,
  removeSiteScript,
} from "../src/services/deploy.js";

/** A private app: no public address and no port on the machine; other apps reach it by name. */

function pipeline(deploy: string) {
  return parsePipelineFile(
    `name: Ship\nruns-on: local\nsource: {app: Shop}\nstages:\n  - name: Ship\n    steps:\n      - checkout: true\n      - deploy: {to: production, app: api, port: 3000, ${deploy}}\n`,
  );
}

test("private: true is a deploy option; old rows stay public", () => {
  const parsed = pipeline("private: true");
  assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.issues));
  const step = parsed.file?.stages[0]?.steps[1];
  assert.equal(step?.deploy?.private, true);
  // Rows written before private apps existed have no such key: they keep their address.
  assert.equal(deployOptionsOf(JSON.stringify({ volumes: [], migrate: null })).private, false);
  assert.equal(deployOptionsOf(null).private, false);
  assert.equal(deployOptionsOf("not json").private, false);
  assert.equal(deployOptionsOf(JSON.stringify({ private: "yes" })).private, false);
  assert.equal(deployOptionsOf(JSON.stringify({ private: true })).private, true);
});

test("a private app cannot also be given an address or a port", () => {
  for (const [key, value] of [
    ["domain", "api.example.com"],
    ["url", "https://api.example.com"],
    ["host-port", "8080"],
  ] as const) {
    const parsed = pipeline(`private: true, ${key}: ${value}`);
    assert.equal(parsed.ok, false, key);
    assert.ok(
      !parsed.ok &&
        parsed.issues.some((issue) =>
          issue.message.includes(`A private app has no address: remove ${key}:`),
        ),
      JSON.stringify(!parsed.ok && parsed.issues),
    );
    // Without private, the same step is fine.
    assert.ok(pipeline(`${key}: ${value}`).ok, key);
  }
  assert.ok(pipeline("private: false, host-port: 8080").ok);
});

test("its health is asked from inside the private network, not from the proxy", () => {
  const inside = proxiedHealthScript("zelyq-api-production-3", 3000, "/health", 60, true);
  assert.match(inside, /docker run --rm --network zelyq --entrypoint wget caddy:/);
  assert.doesNotMatch(inside, /docker exec zelyq-proxy/);
  assert.match(inside, /http:\/\/zelyq-api-production-3:3000\/health/);
  // Behind the proxy, as before.
  const proxied = proxiedHealthScript("zelyq-api-production-3", 3000, "/health", 60);
  assert.match(proxied, /docker exec zelyq-proxy wget/);
  assert.doesNotMatch(proxied, /docker run --rm/);
});

test("the name it is reached by, and taking its name off the proxy", () => {
  assert.equal(privateName("api", "production"), "api.production");
  const site = removeSiteScript("api", "production");
  assert.match(site, /rm -f '\/etc\/caddy\/sites\/production--api\.caddy'/);
  assert.match(site, /caddy reload/);
  // Removing an app still takes its containers, its site and its images.
  const removed = removeAppScript("api", "production");
  assert.ok(removed.includes(site.trimEnd()));
  assert.match(removed, /label=zelyq\.app='api'/);
  assert.match(removed, /docker rmi -f/);
});
