import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * One fingerprint for a skill's exact files: every path and every byte. The check a team skill
 * passes is recorded with it, and the agent uses a team skill only while its folder still has
 * that fingerprint, so a skill changed after it was checked is never used unchecked.
 */
export function skillFingerprint(files: Array<{ path: string; bytes: Uint8Array }>): string {
  const lines = files
    .map((file) => `${file.path}\t${createHash("sha256").update(file.bytes).digest("hex")}`)
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** The fingerprint of a skill folder on disk (links are not files and are left out). */
export async function skillFolderFingerprint(dir: string): Promise<string> {
  const files: Array<{ path: string; bytes: Uint8Array }> = [];
  async function walk(current: string, prefix: string) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full, relative);
      else if (entry.isFile()) files.push({ path: relative, bytes: await fs.readFile(full) });
    }
  }
  await walk(dir, "");
  return skillFingerprint(files);
}
