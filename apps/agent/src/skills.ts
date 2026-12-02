import fs from "node:fs/promises";
import path from "node:path";
import { parseSkillFile } from "@zelyq/core";
import { skillFolderFingerprint } from "@zelyq/core/node";
import {
  defineTool,
  type ToolContext,
  type ToolResult,
  truncate,
  type ZelyqTool,
} from "@zelyq/tools";
import { z } from "zod";
import { condense, findSection, headings } from "./sections.js";

export interface Skill {
  name: string;
  description: string;
  /** SKILL.md's own body — kept short by convention, pointing deeper by relative path. */
  body: string;
  /** Absolute. Internal only — never shown to the model, only used to resolve a requested path safely. */
  dir: string;
  /** Where this came from, for the boot log and /health — never shown to the model. */
  source: "built-in" | "operator" | "uploaded" | "team";
}

export interface SkillLoadResult {
  skills: Skill[];
  skipped: Array<{ file: string; reason: string }>;
}

interface SkillLogger {
  info(message: string): void;
  warn(message: string): void;
}

const SKILL_FILE = "SKILL.md";

/**
 * A skill is a directory. `SKILL.md` is the short entry point — the one thing
 * always loaded when the skill is used — and everything else underneath it
 * (a `references/` doc, a `recipes/` example, a `templates/` starting file,
 * a `scripts/` source file) loads only when the agent actually asks for
 * that one path. This is the whole point: a skill can carry real depth
 * without paying for any of it until a task genuinely needs it.
 *
 * The loader itself does not know or care what any of those subdirectory
 * names mean — `references/`, `recipes/`, `templates/`, `scripts/` are an
 * authoring convention for organizing a skill, not something enforced
 * here. Every file under a skill's directory besides `SKILL.md` is reached
 * the same one way, through `use_skill`'s `path`.
 *
 * A skill is still text, not code — reading `templates/foo/App.tsx` gets
 * the agent the file's content, which it then places with its own
 * `write_file`, the same as anything else it writes. Reading
 * `scripts/optimize-glb` gets the agent that script's source, which it can
 * adapt into a real command run through `run_command` inside the project's
 * own sandbox. Nothing here executes a file from outside the project on
 * the agent's behalf — that would be a real, new, separate trust boundary
 * (a project's container cannot even see this directory, for one), not an
 * extension of what a skill already safely is.
 *
 * Three sources, in the order later wins: `builtInDir` (the repo's own
 * `skills/`), `uploadedDir` (written by an instance admin through the
 * Settings page), and `operatorDir` (`ZELYQ_SKILLS_DIR`, the most manual,
 * most explicit override). All three are read once at boot, never re-scanned
 * while running — an upload takes effect on the next restart, the same as a
 * plugin already does. A skill being text rather than code is why *loading*
 * one can reach the UI at all, not a reason to also let it take effect
 * without a restart an admin can see coming.
 */
export async function loadSkills(
  builtInDir: string | undefined,
  uploadedDir: string | undefined,
  operatorDir: string | undefined,
  log: SkillLogger = console,
): Promise<SkillLoadResult> {
  const byName = new Map<string, Skill>();
  const skipped: Array<{ file: string; reason: string }> = [];

  const load = async (dir: string | undefined, source: Skill["source"]) => {
    if (!dir) return;
    let entries: string[];
    try {
      entries = (await fs.readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      log.warn(`skills directory "${dir}" could not be read: ${(error as Error).message}`);
      return;
    }

    for (const entry of entries) {
      const skillDir = path.join(dir, entry);
      const skillFile = path.join(skillDir, SKILL_FILE);
      let raw: string;
      try {
        raw = await fs.readFile(skillFile, "utf8");
      } catch {
        const reason = `has no ${SKILL_FILE} — every skill is a directory containing one`;
        skipped.push({ file: entry, reason });
        log.warn(`skill directory "${entry}" ${reason} — skipped`);
        continue;
      }

      const parsed = parseSkillFile(raw);
      if (typeof parsed === "string") {
        skipped.push({ file: `${entry}/${SKILL_FILE}`, reason: parsed });
        log.warn(`skill "${entry}": ${parsed} — skipped`);
        continue;
      }

      const replacing = byName.has(parsed.name);
      byName.set(parsed.name, { ...parsed, dir: skillDir, source });
      log.info(
        replacing
          ? `skill "${parsed.name}" loaded from ${entry}/ (${source}), replacing the earlier one`
          : `skill "${parsed.name}" loaded from ${entry}/ (${source})`,
      );
    }
  };

  // Later wins on a name collision — see the doc comment above. Built-in
  // first (the default set), then uploaded (chosen through the Settings
  // page), then the operator's own directory last, still the most explicit,
  // most manual override available.
  await load(builtInDir, "built-in");
  await load(uploadedDir, "uploaded");
  await load(operatorDir, "operator");

  return { skills: [...byName.values()], skipped };
}

/** Every file under a skill's directory besides `SKILL.md` itself, as
 * relative paths — what `use_skill` tells the model exists without it
 * having to guess a filename. Exported for Engineer Mode's system-prompt
 * addendum (see `prompt.ts`): baking a skill's body directly into the
 * system prompt bypasses the live `use_skill` call that would normally
 * produce this listing, so the addendum has to compute and include it the
 * same way, or the model has no way to know a skill's deeper files exist. */
export async function listResources(dir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(current: string, prefix: string) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(current, entry.name), relative);
      } else if (relative !== SKILL_FILE) {
        results.push(relative);
      }
    }
  }
  await walk(dir, "");
  return results;
}

/**
 * A skill's file list as the model sees it. A skill with a large library (a logo skill carries
 * 1,400 SVGs) would swamp the conversation listed in full, so past `max` files a folder with many
 * files is shown as one line with its count and an example; its files stay readable by path.
 */
export function describeResources(resources: string[], max = 60): string[] {
  if (resources.length <= max) return resources;
  const byFolder = new Map<string, string[]>();
  for (const file of resources) {
    const folder = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), file]);
  }
  const lines: string[] = [];
  for (const [folder, files] of [...byFolder.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (files.length <= 8 || !folder) lines.push(...files);
    else lines.push(`${folder}/ (${files.length} files, e.g. ${files[0]})`);
  }
  return lines;
}

/** Where a skill's files go inside an app, so its scripts can run in the app's sandbox. */
export const APP_SKILLS_DIR = ".zelyq/skills";

/**
 * Built once at boot from whatever loaded, and pushed onto `ALL_TOOLS` the
 * same way a plugin tool is — see `apps/agent/src/index.ts`. Absent
 * entirely when no skills loaded, so a Zelyq checkout with an empty
 * `skills/` directory never advertises a tool with nothing behind it.
 */
export function buildUseSkillTool(
  skills: Skill[],
  /** For a chat whose team installed skills: the server-wide tool, for every other name. */
  fallback?: { tool: ZelyqTool; names: string[] },
): ZelyqTool {
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  return defineTool({
    name: "use_skill",
    description:
      "Load a skill named in the <skills> list in your system prompt. Called with just a name, " +
      "this returns the skill's instructions, with its longest sections folded to their headings, " +
      "plus a list of every deeper file it has — a reference doc, a worked recipe, a starting " +
      "template, a script's source. Read a folded section with `section` (its heading) when the " +
      "task needs it, and a file with `path`. When the skill says to run one of its scripts, " +
      "call it once with `copy_to_app: true` and run the script with run_command. Skip this tool " +
      "entirely when no task matches a skill's description.",
    schema: z.object({
      name: z.string().describe("A skill name from the <skills> list"),
      path: z
        .string()
        .optional()
        .describe("A path from a previous call's file list, to read that specific file"),
      section: z
        .string()
        .optional()
        .describe("A heading in the skill, to read that section in full"),
      copy_to_app: z
        .boolean()
        .optional()
        .describe(
          `Copy the skill's whole folder into this app at ${APP_SKILLS_DIR}/<name>/ so its scripts and data can be used with run_command. Never committed or deployed.`,
        ),
    }),
    async run(context, input): Promise<ToolResult> {
      const skill = byName.get(input.name);
      if (!skill && fallback?.names.includes(input.name)) return fallback.tool.run(context, input);
      if (!skill) {
        const known =
          [...new Set([...byName.keys(), ...(fallback?.names ?? [])])].join(", ") || "none loaded";
        return { output: `No skill named "${input.name}". Available: ${known}`, isError: true };
      }

      if (input.section && !input.path) {
        const found = findSection(skill.body, input.section);
        return found
          ? { output: truncate(found, 20_000) }
          : {
              output: `No section "${input.section}" in ${skill.name}. Its headings:\n${headings(skill.body).join("\n")}`,
              isError: true,
            };
      }

      if (input.copy_to_app) return copyToApp(context, skill);

      if (!input.path) {
        const resources = await listResources(skill.dir);
        const list = resources.length
          ? `\n\nOther files this skill has, readable with path:\n${describeResources(resources)
              .map((r) => `- ${r}`)
              .join("\n")}`
          : "";
        const scripts = resources.some((r) => /\.(py|js|mjs|cjs|ts|sh)$/.test(r))
          ? `\n\nThis skill has scripts. To run one, call use_skill with copy_to_app: true once; its files are then in ${APP_SKILLS_DIR}/${skill.name}/ and run with run_command (for example python3 ${APP_SKILLS_DIR}/${skill.name}/scripts/<script>), from the app's folder.`
          : "";
        return { output: `${truncate(condense(skill.body), 20_000)}${list}${scripts}` };
      }

      // Resolved and checked before ever touching the filesystem — a
      // "../../etc/passwd" must never escape the skill's own directory,
      // the same discipline every other file-reading tool already holds.
      const resolved = path.resolve(skill.dir, input.path);
      const withinSkill = resolved === skill.dir || resolved.startsWith(skill.dir + path.sep);
      if (!withinSkill) {
        return { output: `"${input.path}" is outside this skill's own directory.`, isError: true };
      }

      let raw: string;
      try {
        raw = await fs.readFile(resolved, "utf8");
      } catch (error) {
        return {
          output: `Could not read "${input.path}": ${(error as Error).message}`,
          isError: true,
        };
      }
      // A binary file (an image, a real .glb) decodes as garbage rather than
      // throwing — the replacement character is the tell, and handing that
      // to the model as "content" would be worse than saying so plainly.
      if (raw.includes("�")) {
        return {
          output: `"${input.path}" doesn't look like a text file — skills only serve text content today.`,
          isError: true,
        };
      }

      return { output: truncate(raw, 20_000) };
    },
  });
}

/**
 * The skills a team installed, for one chat: read from the team's folder when the chat starts
 * (so an install counts from the next message), merged over the server's own skills — a team's
 * skill of the same name wins for that team — with a `use_skill` that reads both.
 */
export async function teamSkillOptions(
  dir: string,
  global: {
    skills: Array<{ name: string; description: string; body: string; resources?: string[] }>;
    tool: ZelyqTool | undefined;
  },
): Promise<{
  skills: Array<{
    name: string;
    description: string;
    body: string;
    resources: string[];
    installed?: boolean;
  }>;
  tool: ZelyqTool;
} | null> {
  const quiet = { info() {}, warn() {} };
  const { skills: loaded } = await loadSkills(undefined, dir, undefined, quiet);
  // The guard: only a skill the check allowed, and only while its files are the ones checked.
  const team: Skill[] = [];
  for (const skill of loaded) {
    if (await passedCheck(dir, skill)) team.push(skill);
  }
  if (team.length === 0) return null;
  const teamNames = new Set(team.map((skill) => skill.name));
  const kept = global.skills
    .filter((skill) => !teamNames.has(skill.name))
    .map((skill) => ({ ...skill, resources: skill.resources ?? [] }));
  const installed = await Promise.all(
    team.map(async (skill) => ({
      name: skill.name,
      description: skill.description,
      body: skill.body,
      resources: describeResources(await listResources(skill.dir)),
      installed: true,
    })),
  );
  const tool = buildUseSkillTool(
    team.map((skill) => ({ ...skill, source: "team" as const })),
    global.tool ? { tool: global.tool, names: kept.map((skill) => skill.name) } : undefined,
  );
  return { skills: [...kept, ...installed], tool };
}

/** Every file of a skill, written into the app at `.zelyq/skills/<name>/` in one go. */
async function copyToApp(context: ToolContext, skill: Skill): Promise<ToolResult> {
  const target = `${APP_SKILLS_DIR}/${skill.name}`;
  // Cleared first. The runtime refuses a folder that leads outside the app (a planted link), and
  // that refusal ends the copy: nothing is written anywhere.
  try {
    await context.runtime.deleteFile(context.projectId, target);
  } catch (error) {
    return {
      output: `${target} could not be prepared, so nothing was copied: ${(error as Error).message}`,
      isError: true,
    };
  }
  const resources = await listResources(skill.dir);
  const copy = async (relative: string) => {
    const full = path.join(skill.dir, relative);
    const stat = await fs.lstat(full).catch(() => null);
    // Only plain files that are really inside the skill: never a link out of it.
    if (!stat?.isFile()) return 0;
    // One file at a time through the runtime's own write, which refuses any path, or link, that
    // leads outside the app.
    await context.runtime.writeFile(
      context.projectId,
      `${target}/${relative}`,
      (await fs.readFile(full)).toString("base64"),
      "base64",
    );
    return 1;
  };
  const queue = ["SKILL.md", ...resources];
  let copied = 0;
  try {
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          const added = await copy(next);
          copied += added;
        }
      }),
    );
  } catch (error) {
    await context.runtime.deleteFile(context.projectId, target).catch(() => undefined);
    return {
      output: `Copying the ${skill.name} skill into the app stopped: ${(error as Error).message}`,
      isError: true,
    };
  }
  context.log(`Copied the ${skill.name} skill into ${target}/`);
  return {
    output:
      `Copied ${copied} files to ${target}/ in this app. Run its scripts with run_command from the ` +
      `app's folder, through their interpreter (e.g. python3 ${target}/scripts/<script>.py, ` +
      `sh ${target}/scripts/<script>.sh). The folder stays with this app and is never committed or ` +
      "deployed; write what you make for the person into the app itself, not into that folder.",
  };
}

/**
 * Whether a team skill passed the check Zelyq runs before installing one: its record says it was
 * allowed, and the folder still has the fingerprint that was checked. Anything else (no record,
 * refused, changed since, unreadable) is not used.
 */
async function passedCheck(dir: string, skill: Skill): Promise<boolean> {
  try {
    const meta = JSON.parse(
      await fs.readFile(path.join(dir, "..", "meta", `${path.basename(skill.dir)}.json`), "utf8"),
    ) as { review?: { allowed?: unknown; fingerprint?: unknown } };
    if (meta.review?.allowed !== true || typeof meta.review.fingerprint !== "string") return false;
    return (await skillFolderFingerprint(skill.dir)) === meta.review.fingerprint;
  } catch {
    return false;
  }
}
