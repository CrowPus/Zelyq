import assert from "node:assert/strict";
import { test } from "node:test";
import {
  lineCount,
  nameFromPrompt,
  PASTE_AS_FILE_CHARS,
  pastedFile,
} from "../src/lib/start-prompt";

test("an app is named from what was asked, without the filler words", () => {
  assert.equal(nameFromPrompt("Build me a todo app with dark mode"), "Todo app with dark mode");
  assert.equal(
    nameFromPrompt("please create a simple booking page for a hair salon"),
    "Booking page for a hair salon",
  );
  assert.equal(nameFromPrompt("I want you to make an invoice tracker."), "Invoice tracker");
  assert.equal(
    nameFromPrompt("Can you build a KPI dashboard for sales, marketing and finance teams"),
    "KPI dashboard for sales, marketing and",
  );
  assert.equal(nameFromPrompt("Portfolio"), "Portfolio");
  // A command line is not a name; the next line is.
  assert.equal(
    nameFromPrompt("/figma https://figma.com/x\nLanding page for Rovax"),
    "Landing page for Rovax",
  );
  assert.equal(nameFromPrompt(""), "New app");
  assert.equal(nameFromPrompt("   "), "New app");
  assert.ok(nameFromPrompt("x".repeat(500)).length <= 60);
});

test("a long paste becomes a text file with a free name", async () => {
  assert.ok(PASTE_AS_FILE_CHARS >= 1000);
  const first = pastedFile("a\nb\nc", []);
  assert.equal(first.name, "Pasted text.txt");
  assert.equal(first.type, "text/plain");
  assert.equal(await first.text(), "a\nb\nc");
  assert.equal(pastedFile("x", ["Pasted text.txt"]).name, "Pasted text 2.txt");
  assert.equal(pastedFile("x", ["Pasted text.txt", "Pasted text 2.txt"]).name, "Pasted text 3.txt");
  assert.equal(lineCount("a\nb\r\nc"), 3);
});
