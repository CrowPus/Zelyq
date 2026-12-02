import assert from "node:assert/strict";
import { test } from "node:test";
import { mainScript, updated } from "../src/lib/update-check.js";

const page = (name: string) =>
  `<!doctype html><html><head><script type="module" crossorigin src="/assets/${name}"></script></head></html>`;

// Found on production: a tab opened before an update kept showing the old chat history.
test("a different main script on the server means Zelyq was updated", () => {
  assert.equal(mainScript(page("index-BlGIQPuC.js")), "/assets/index-BlGIQPuC.js");
  assert.equal(updated("/assets/index-OLD123.js", page("index-NEW456.js")), true);
  assert.equal(updated("/assets/index-SAME.js", page("index-SAME.js")), false);
});

test("no answer, or a development server, is never an update", () => {
  assert.equal(updated(null, page("index-NEW.js")), false);
  assert.equal(updated("/assets/index-OLD.js", "<html>Starting…</html>"), false);
  assert.equal(mainScript('<script type="module" src="/src/main.tsx"></script>'), null);
});
