import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeWarmBrowsers, previewContext } from "../src/warm-browser.js";

/**
 * Page checks of one preview share a warm browser instead of starting one each (on the cloud,
 * a sandboxed container each time); each check still gets a fresh context of its own.
 */

after(closeWarmBrowsers);

test("checks close together share one browser, each with a fresh context", async () => {
  const first = await previewContext("http://127.0.0.1:4999", {
    viewport: { width: 375, height: 800 },
  });
  const browser = first.context.browser();
  await first.context.addCookies([{ name: "seen", value: "1", url: "http://127.0.0.1:4999" }]);
  await first.close();
  const second = await previewContext("http://127.0.0.1:4999", {
    viewport: { width: 1280, height: 800 },
  });
  assert.equal(second.context.browser(), browser, "the same browser, still warm");
  assert.deepEqual(await second.context.cookies(), [], "no state carried over");
  await second.close();
});

test("another preview gets a browser of its own", async () => {
  const a = await previewContext("http://127.0.0.1:4998", {});
  const b = await previewContext("http://127.0.0.1:4997", {});
  assert.notEqual(a.context.browser(), b.context.browser());
  await a.close();
  await b.close();
});
