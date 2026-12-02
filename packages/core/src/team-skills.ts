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

/** The guard's verdict: whether the skill is about building software and free of harm. */
export interface TeamSkillReview {
  allowed: boolean;
  /** One plain sentence: what it is for, or why it was refused. */
  reason: string;
  at: string;
  /** The AI that checked it ("openai · gpt-6"), when it got that far. */
  by?: string;
}

/**
 * The AI a team chose to check skills with. There is no default: until a team's admin picks one,
 * nothing is installed, so a check never runs on an AI or a key nobody assigned to it.
 */
export const skillCheckerSchema = z
  .object({ provider: z.string().min(1).max(40), model: z.string().min(1).max(120) })
  .strict();
export type SkillChecker = z.infer<typeof skillCheckerSchema>;

/** Whose key a provider would use for this team. */
export type SkillCheckerKey = "team" | "server" | "none";

export interface SkillCheckerState {
  checker: SkillChecker | null;
  /** For each provider: the team's own key, the server's (the team may use it), or none. */
  keys: Record<string, SkillCheckerKey>;
}

export interface TeamSkillSummary {
  name: string;
  description: string;
  fileCount: number;
  /** Bytes on disk, counted in the team's plan storage. */
  bytes: number;
  source: TeamSkillSource;
  installedAt: string;
  installedBy: string | null;
  /** Null: installed before skills were checked; the agent does not use it until checked. */
  review: TeamSkillReview | null;
}

/** A chosen skill the check turned down: not installed. */
export interface RefusedSkill {
  path: string;
  name: string;
  reason: string;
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
