import fs from "node:fs/promises";
import path from "node:path";
import { type ParsedSkillFile, parseSkillFile, ZelyqError } from "@zelyq/core";

const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 50;

/**
 * A team's skills. Their size counts against the team's plan storage; these caps only keep one
 * install a sensible size for the server to read (a logo-design skill: 1,462 files, ~11MB).
 */
export const TEAM_SKILL_LIMITS = { files: 5000, bytes: 64 * 1024 * 1024, description: 2000 };

export interface SkillFileBytes {
  /** Relative to the skill's own root. */
  path: string;
  bytes: Buffer;
}

/**
 * The rules every skill meets before it is written, however it arrived (uploaded, or from a
 * GitHub repository): safe relative paths, at most 50 files and 2MB, and a SKILL.md at its root
 * that parses (a team's skills may be larger: `TEAM_SKILL_LIMITS`). Returns the parsed SKILL.md;
 * throws a plain reason otherwise.
 */
export function checkSkillFiles(
  files: SkillFileBytes[],
  limits: { files: number; bytes: number; description?: number } = {
    files: MAX_FILES,
    bytes: MAX_TOTAL_BYTES,
  },
): ParsedSkillFile {
  if (files.length === 0) throw ZelyqError.badRequest("No files were uploaded.");
  if (files.length > limits.files) {
    throw ZelyqError.badRequest(`A skill can have at most ${limits.files} files.`);
  }
  let totalBytes = 0;
  for (const file of files) {
    const segments = file.path.split("/");
    const safe =
      file.path.length > 0 &&
      !file.path.startsWith("/") &&
      !file.path.includes("\\") &&
      segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
    if (!safe) {
      throw ZelyqError.badRequest(`"${file.path}" is not a valid path within a skill.`);
    }
    totalBytes += file.bytes.length;
    if (totalBytes > limits.bytes) {
      throw ZelyqError.badRequest(
        `This skill is over the ${limits.bytes / 1024 / 1024}MB limit — skills are meant to ` +
          "carry instructions and small reference material, not large files.",
      );
    }
  }
  const skillFile = files.find((file) => file.path === "SKILL.md");
  if (!skillFile) {
    throw ZelyqError.badRequest("The upload needs a SKILL.md file at its own root.");
  }
  const parsed = parseSkillFile(skillFile.bytes.toString("utf8"));
  if (typeof parsed === "string") {
    throw ZelyqError.badRequest(`SKILL.md: ${parsed}`);
  }
  // The description is in every chat's instructions, so it stays a description.
  if (limits.description && parsed.description.length > limits.description) {
    throw ZelyqError.badRequest(
      `SKILL.md: the description is over ${limits.description} characters. Keep it to when to use the skill; the rest belongs in the body.`,
    );
  }
  return parsed;
}

/**
 * Writes a checked skill's files to `dest`, replacing whatever was there. Written beside it first
 * and swapped in, so a write that fails halfway leaves the version that was there.
 */
export async function writeSkillFiles(dest: string, files: SkillFileBytes[]): Promise<void> {
  const parent = path.dirname(dest);
  await fs.mkdir(parent, { recursive: true });
  const fresh = await fs.mkdtemp(path.join(parent, ".writing-"));
  try {
    for (const file of files) {
      const target = path.join(fresh, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.bytes);
    }
    const old = `${fresh}-old`;
    const had = await fs.rename(dest, old).then(
      () => true,
      () => false,
    );
    await fs.rename(fresh, dest);
    if (had) await fs.rm(old, { recursive: true, force: true });
  } catch (error) {
    await fs.rm(fresh, { recursive: true, force: true });
    throw error;
  }
}

export interface UploadedSkillFile {
  /** Relative to the skill's own root — "SKILL.md", "references/detail.md". */
  path: string;
  /** Base64. */
  data: string;
}

export interface SkillUploadResult {
  name: string;
  description: string;
  fileCount: number;
}

/**
 * Where a skill uploaded through Settings actually lands. Text only, same
 * 2MB-scale ceiling class a prompt attachment uses, because that is what a
 * skill is supposed to be: instructions and small reference material, not a
 * general file-storage backdoor wearing a skill's name.
 *
 * The one thing this deliberately does *not* do is take effect live. It
 * writes the files and returns — the agent picks them up as a third
 * `loadSkills` source on its own next boot, the same "boot-time only,
 * never re-scanned while running" rule a plugin already follows. See
 * `apps/agent/src/skills.ts` for why that stays true even though a skill is
 * text, not code.
 */
export class SkillUploadService {
  constructor(private readonly baseDir: string) {}

  async store(files: UploadedSkillFile[]): Promise<SkillUploadResult> {
    const decoded: SkillFileBytes[] = files.map((file) => {
      let bytes: Buffer;
      try {
        bytes = Buffer.from(file.data, "base64");
      } catch {
        throw ZelyqError.badRequest(`"${file.path}" was not valid base64.`);
      }
      return { path: file.path, bytes };
    });
    const parsed = checkSkillFiles(decoded);

    // A second upload of the same name replaces the first cleanly, rather
    // than leaving an orphaned file from a since-removed version behind.
    await writeSkillFiles(path.join(this.baseDir, parsed.name), decoded);

    return { name: parsed.name, description: parsed.description, fileCount: decoded.length };
  }
}
