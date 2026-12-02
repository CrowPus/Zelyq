/**
 * Parsing a `SKILL.md`'s own frontmatter and body. Shared, not duplicated:
 * `apps/agent/src/skills.ts` uses
 * this to load a skill from disk, `apps/server`'s upload route uses the
 * same function to validate an uploaded one before it's ever written, and
 * the upload form in `apps/web` uses it to give instant feedback before a
 * file is even sent. One parser, three callers, never three chances for
 * the rules to quietly drift apart.
 *
 * Deliberately hand-rolled rather than a real YAML library: the
 * frontmatter this needs is two flat strings, a shape that never
 * justifies the dependency.
 */

export const SKILL_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

export interface ParsedSkillFile {
  name: string;
  description: string;
  body: string;
}

/** Returns the parsed fields, or a human-readable reason it was rejected. Never throws. */
export function parseSkillFile(raw: string): ParsedSkillFile | string {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return "missing the --- frontmatter block SKILL.md starts with";

  const [, frontmatter, body] = match;
  const fields = readFields(frontmatter ?? "");

  const name = fields.name;
  if (!name) return "frontmatter is missing 'name'";
  if (!SKILL_NAME_PATTERN.test(name)) {
    return `name "${name}" must be lowercase letters, digits, and hyphens, starting with a letter`;
  }
  const description = fields.description;
  if (!description) return `skill "${name}" is missing a 'description'`;
  if (!(body ?? "").trim()) return `skill "${name}" has no instructions after the frontmatter`;

  return { name, description, body: (body ?? "").trim() };
}

/**
 * The top-level `key: value` fields, with the YAML shapes skills written for Claude Code use for a
 * long description: a quoted value ("…" or '…'), a folded (`>`) or literal (`|`) block on the
 * indented lines that follow, and a plain value continued on indented lines. Anything nested
 * deeper (a `metadata:` map) is skipped.
 */
function readFields(frontmatter: string): Record<string, string> {
  const lines = frontmatter.replace(/\r/g, "").split("\n");
  const fields: Record<string, string> = {};
  for (let at = 0; at < lines.length; at++) {
    const field = lines[at]!.match(/^([a-zA-Z_-]+):\s*(.*)$/);
    if (!field) continue;
    const key = field[1]!;
    let value = field[2]!.trim();
    const following: string[] = [];
    while (at + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[at + 1]!)) {
      following.push(lines[++at]!);
    }
    const block = value.match(/^([>|])[+-]?\d?$/);
    if (block) {
      const indent = Math.min(
        ...following.filter((line) => line.trim()).map((line) => line.match(/^\s*/)![0].length),
      );
      const text = following.map((line) => line.slice(Number.isFinite(indent) ? indent : 0));
      value = block[1] === "|" ? text.join("\n") : foldLines(text);
    } else if (following.some((line) => line.trim())) {
      value = [value, ...following.map((line) => line.trim())].filter(Boolean).join(" ");
    }
    fields[key] = unquote(value.trim());
  }
  return fields;
}

/** A folded block: lines joined by spaces, a blank line kept as a line break. */
function foldLines(lines: string[]): string {
  return lines
    .join("\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s*\n\s*/g, " ").trim())
    .join("\n");
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replace(/\\(["\\])/g, "$1")
      .replace(/\\n/g, "\n");
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}
