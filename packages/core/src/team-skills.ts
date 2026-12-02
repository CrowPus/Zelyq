import { z } from "zod";

/**
 * Team skills: skills a team installs for its own agent, from a GitHub repository (the same
 * folders Claude Code installs: a directory with a `SKILL.md`) or a folder uploaded from the
 * person's computer. They reach only that team's chats, take effect on the next message, and
 * are text the agent reads, never code it runs on the server.
 */

/** Skills one team may have installed at a time. */
export const MAX_TEAM_SKILLS = 30;

/** "owner/repo", a github.com address, or one pointing at a folder (`/tree/<branch>/<path>`). */
export const githubSkillSourceSchema = z.string().trim().min(3).max(400);

export const previewGithubSkillsSchema = z.object({ source: githubSkillSourceSchema }).strict();

export const installGithubSkillsSchema = z
  .object({
    source: githubSkillSourceSchema,
    /** The commit the person looked at, so what installs is what they were shown. */
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    /** The folders to install, as the preview listed them ("" is the repository's root). */
    paths: z.array(z.string().max(400)).min(1).max(MAX_TEAM_SKILLS),
  })
  .strict();
export type InstallGithubSkillsInput = z.infer<typeof installGithubSkillsSchema>;

/** Where an installed skill came from. */
export type TeamSkillSource =
  | { kind: "github"; repo: string; ref: string; path: string; commit: string }
  | { kind: "upload" };

export interface TeamSkillSummary {
  name: string;
  description: string;
  fileCount: number;
  source: TeamSkillSource;
  installedAt: string;
  installedBy: string | null;
}

/** One skill a repository offers, as the preview shows it before anything is installed. */
export interface GithubSkillCandidate {
  /** The folder inside the repository ("" is its root). */
  path: string;
  name: string;
  description: string;
  fileCount: number;
  /** A skill with this name is already installed for the team (installing replaces it). */
  installed: boolean;
}

export interface GithubSkillPreview {
  repo: string;
  ref: string;
  commit: string;
  skills: GithubSkillCandidate[];
  /** Folders with a SKILL.md that cannot be installed, and why. */
  skipped: Array<{ path: string; reason: string }>;
}
