import assert from "node:assert/strict";
import { test } from "node:test";
import { paragraphAfter } from "../src/session.js";

// Found on production: "…so it lands exactly at 1.Purpose: Make the taped photograph…" — the
// words after a tool step ran on from the words before it.
test("prose after a tool step starts a paragraph of its own", () => {
  assert.equal(paragraphAfter("so it lands exactly at 1.", "Purpose: Make"), "\n\nPurpose: Make");
  assert.equal(paragraphAfter("so it lands exactly at 1.", "  Purpose"), "\n\nPurpose");
});

test("the first words of a reply, or ones already on a new line, are left alone", () => {
  assert.equal(paragraphAfter("", "Hello"), "Hello");
  assert.equal(paragraphAfter("Done.\n", "Next"), "Next");
  assert.equal(paragraphAfter("Done.", "\nNext"), "\nNext");
});
