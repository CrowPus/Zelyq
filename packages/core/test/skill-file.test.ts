import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSkillFile } from "../src/skill-file.js";

/**
 * SKILL.md frontmatter as skills written for Claude Code have it: the long description is often
 * quoted, or a folded or literal block, and other fields (license, a metadata map) sit beside it.
 */

const parse = (frontmatter: string) => parseSkillFile(`---\n${frontmatter}\n---\n\nThe body.\n`);

test("a plain one-line name and description", () => {
  assert.deepEqual(parse("name: plain\ndescription: Does one thing."), {
    name: "plain",
    description: "Does one thing.",
    body: "The body.",
  });
});

test("a quoted description loses its quotes", () => {
  const double = parse('name: quoted\ndescription: "Use for \\"Word doc\\" requests."');
  assert.equal(typeof double !== "string" && double.description, 'Use for "Word doc" requests.');
  const single = parse("name: quoted\ndescription: 'It''s for slides.'");
  assert.equal(typeof single !== "string" && single.description, "It's for slides.");
});

test("a folded block joins its lines; a literal block keeps them", () => {
  const folded = parse(
    "name: folded\ndescription: >\n  Stop and check this skill\n  before finishing.\nlicense: MIT",
  );
  assert.equal(
    typeof folded !== "string" && folded.description,
    "Stop and check this skill before finishing.",
  );
  const literal = parse(
    "name: literal\ndescription: |-\n  line one\n  line two\nmetadata:\n  owner: x",
  );
  assert.equal(typeof literal !== "string" && literal.description, "line one\nline two");
});

test("a plain description continued on indented lines is one description", () => {
  const result = parse("name: wrapped\ndescription: Use this skill whenever\n  the user asks.");
  assert.equal(
    typeof result !== "string" && result.description,
    "Use this skill whenever the user asks.",
  );
});

test("a nested map's keys are never read as the skill's own fields", () => {
  const result = parse(
    "name: nested\ndescription: Real one.\nmetadata:\n  name: Not-the-name\n  description: nope",
  );
  assert.equal(typeof result !== "string" && result.name, "nested");
  assert.equal(typeof result !== "string" && result.description, "Real one.");
});

test("an empty block still counts as no description", () => {
  assert.match(
    String(parse("name: empty\ndescription: >\nlicense: MIT")),
    /missing a 'description'/,
  );
});
