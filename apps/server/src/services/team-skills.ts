import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  type GithubSkillCandidate,
  type GithubSkillPreview,
  type InstallGithubSkillsInput,
  MAX_TEAM_SKILLS,
  parseSkillFile,
  type RefusedSkill,
  type SkillChecker,
  type SkillCheckerKey,
  type SkillCheckerState,
  skillCheckerSchema,
  type TeamSkillSource,
  type TeamSkillSummary,
  ZelyqError,
} from "@zelyq/core";
import { skillFingerprint } from "@zelyq/core/node";
import type { SkillReview, SkillReviewer } from "./skill-review.js";
import {
  checkSkillFiles as checkAny,
  type SkillFileBytes,
  TEAM_SKILL_LIMITS,
  writeSkillFiles,
} from "./skill-uploads.js";
import { readTarGzStream, TarTooLarge } from "./tar-reader.js";

const checkSkillFiles = (files: SkillFileBytes[]) => checkAny(files, TEAM_SKILL_LIMITS);

/** Whether a file is text the agent can read (a font or an image is not, so it is left out). */
function isText(bytes: Buffer): boolean {
  return !bytes.subarray(0, 8000).includes(0) && !bytes.toString("utf8").includes("\uFFFD");
}

/** A repository download larger than this is refused: a skill is text, not a monorepo. */
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/** One file larger than this is never part of a skill. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** What one repository may hand over after skipping large files. */
const MAX_KEPT_BYTES = 64 * 1024 * 1024;
/** A repository that unpacks past this is refused (anthropics/skills unpacks to ~13MB). */
const MAX_UNPACKED_BYTES = 96 * 1024 * 1024;
/** Repository reads at once on this server, all teams together. */
const MAX_READS_AT_ONCE = 3;
/** A read kept for the install that follows its preview, when it is this small. */
const MAX_CACHED_BYTES = 32 * 1024 * 1024;
/** Hidden folders a skill repository keeps its skills in (Claude Code's own layout). */
const SKILL_DOT_FOLDERS = new Set([".claude", ".agents"]);
const SKIPPED_FOLDERS = new Set(["node_modules", ".git"]);

export interface GithubRepoRef {
  owner: string;
  repo: string;
  /** A branch, tag or commit; null means the repository's default branch. */
  ref: string | null;
  /** A folder inside the repository, without slashes at either end; "" for all of it. */
  path: string;
}

const NAME_PART = /^[A-Za-z0-9_.-]+$/;

/**
 * What a person pastes, read as a GitHub repository: `owner/repo`, its github.com address (with
 * or without https://, or the git@ form), or an address of a folder or a SKILL.md inside it
 * (`/tree/<branch>/<folder>`, `/blob/<branch>/<folder>/SKILL.md`). A branch whose name has a
 * slash is read as its first part; the person can still name the commit instead.
 */
export function parseGithubSource(input: string): GithubRepoRef {
  let text = input.trim();
  const plain = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (plain && !text.toLowerCase().startsWith("github.com/")) {
    return repoRef(plain[1]!, plain[2]!, null, "");
  }
  text = text.replace(/^git@github\.com:/i, "https://github.com/");
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw notARepo();
  }
  if (!["github.com", "www.github.com"].includes(url.hostname.toLowerCase())) throw notARepo();
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts.length < 2) throw notARepo();
  const [owner, rawRepo, kind, ref, ...rest] = parts;
  const repo = rawRepo!.replace(/\.git$/i, "");
  if (parts.length === 2) return repoRef(owner!, repo, null, "");
  if ((kind !== "tree" && kind !== "blob") || !ref) throw notARepo();
  const folder = kind === "blob" && rest.at(-1) === "SKILL.md" ? rest.slice(0, -1) : rest;
  if (kind === "blob" && folder.length === rest.length) throw notARepo();
  return repoRef(owner!, repo, ref, folder.join("/"));
}

function repoRef(owner: string, repo: string, ref: string | null, folder: string): GithubRepoRef {
  const dots = (part: string) => part === "." || part === "..";
  if (!NAME_PART.test(owner) || !NAME_PART.test(repo) || dots(owner) || dots(repo)) {
    throw notARepo();
  }
  const segments = folder.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) throw notARepo();
  if (ref !== null && (ref.length > 200 || /[\s~^:?*[\\]|\.\./.test(ref))) throw notARepo();
  return { owner, repo, ref, path: segments.join("/") };
}

function notARepo(): ZelyqError {
  return ZelyqError.badRequest(
    "That is not a GitHub repository address. Use owner/repo, or the repository's github.com address.",
  );
}

/** One skill folder found in a repository: its files, relative to the folder. */
interface FoundSkill {
  path: string;
  files: SkillFileBytes[];
}

interface Downloaded {
  repo: string;
  ref: string;
  commit: string;
  found: FoundSkill[];
}

export interface TeamSkillsDeps {
  /** The token for one repository from the team's connections, or null (public repositories). */
  githubToken?: (teamId: string, repoUrl: string) => Promise<string | null>;
  fetch?: typeof fetch;
  /** GitHub's API address; a test points it at its own server. */
  githubApi?: string;
  /** The guard each skill passes before it is installed. */
  reviewer: Pick<SkillReviewer, "review">;
  /** Where each team's choice of AI for checking skills is kept. */
  checkerStore?: {
    get(key: string): Promise<string | null | undefined>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  };
  /** Whose key a provider would use for this team: its own, the server's, or none. */
  keyFor?: (teamId: string, provider: string) => Promise<SkillCheckerKey>;
  /** The providers this server knows. */
  providers?: () => Promise<string[]>;
  /** The team's plan storage: refuses what does not fit; told when the skills changed. */
  storage?: {
    check(teamId: string, addingMb: number): Promise<void>;
    changed(teamId: string): void;
  };
}

/**
 * Where a skill came from and the guard's verdict, beside it. The agent reads `review` and uses
 * the skill only when it is allowed and `fingerprint` still matches the folder.
 */
interface Meta {
  source: TeamSkillSource;
  installedAt: string;
  installedBy: string | null;
  review?: SkillReview & { fingerprint: string };
}

/**
 * The skills a team installed for its agent. Each team has its own folder: `skills/<name>/` holds
 * what the agent reads, `meta/<name>.json` where it came from. The agent is handed the team's
 * `skills/` folder with every chat, so an install, an update or a removal counts from the next
 * message, and never reaches another team.
 */
export class TeamSkillService {
  private readonly fetch: typeof fetch;
  private readonly api: string;
  /** The last few repository downloads, so installing right after a preview does not fetch again. */
  private readonly recent = new Map<string, { at: number; value: Downloaded }>();
  /** Teams reading a repository right now (one at a time each). */
  private readonly reading = new Set<string>();

  constructor(
    private readonly root: string,
    private readonly deps: TeamSkillsDeps,
  ) {
    this.fetch = deps.fetch ?? fetch;
    this.api = (deps.githubApi ?? "https://api.github.com").replace(/\/+$/, "");
  }

  /** The AI this team chose for checking skills, or null (then nothing is installed). */
  async checker(teamId: string): Promise<SkillChecker | null> {
    const raw = await this.deps.checkerStore?.get(checkerKey(teamId));
    if (!raw) return null;
    try {
      const parsed = skillCheckerSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** The choice, and whose key each provider would use, for the Skills page. */
  async checkerState(teamId: string): Promise<SkillCheckerState> {
    const keys: Record<string, SkillCheckerKey> = {};
    for (const provider of (await this.deps.providers?.()) ?? []) {
      keys[provider] = (await this.deps.keyFor?.(teamId, provider)) ?? "none";
    }
    return { checker: await this.checker(teamId), keys };
  }

  /** Sets the AI for checking skills: only a provider this team has a key for. */
  async setChecker(teamId: string, choice: SkillChecker): Promise<SkillCheckerState> {
    this.skillsDir(teamId);
    const key = (await this.deps.keyFor?.(teamId, choice.provider)) ?? "none";
    if (key === "none") {
      throw ZelyqError.badRequest(
        `This team has no key for ${choice.provider}. Add one in Team settings → AI keys, or choose another.`,
      );
    }
    await this.deps.checkerStore?.set(checkerKey(teamId), JSON.stringify(choice));
    return this.checkerState(teamId);
  }

  /** The folder the agent reads for this team. */
  skillsDir(teamId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(teamId)) throw ZelyqError.badRequest("Not a team.");
    return path.join(this.root, teamId, "skills");
  }

  private metaFile(teamId: string, name: string): string {
    return path.join(this.root, teamId, "meta", `${name}.json`);
  }

  async list(teamId: string): Promise<TeamSkillSummary[]> {
    const dir = this.skillsDir(teamId);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const skills: TeamSkillSummary[] = [];
    for (const entry of entries.filter((e) => e.isDirectory()).sort(byName)) {
      const raw = await fs.readFile(path.join(dir, entry.name, "SKILL.md"), "utf8").catch(() => "");
      const parsed = parseSkillFile(raw);
      if (typeof parsed === "string") continue;
      const meta = await this.readMeta(teamId, entry.name);
      const folder = path.join(dir, entry.name);
      skills.push({
        name: parsed.name,
        description: parsed.description,
        fileCount: await countFiles(folder),
        bytes: await folderBytes(folder),
        source: meta?.source ?? { kind: "upload" },
        installedAt: meta?.installedAt ?? new Date(0).toISOString(),
        installedBy: meta?.installedBy ?? null,
        review: meta?.review
          ? {
              allowed: meta.review.allowed,
              reason: meta.review.reason,
              at: meta.review.at,
              ...(meta.review.by ? { by: meta.review.by } : {}),
            }
          : null,
      });
    }
    return skills;
  }

  /**
   * What the agent needs for a chat: the team's folder and a fingerprint that changes whenever a
   * skill is installed, updated or removed (so an open chat picks the change up). Null: none.
   */
  async forSession(teamId: string): Promise<{ dir: string; digest: string } | null> {
    const skills = await this.list(teamId).catch(() => []);
    if (skills.length === 0) return null;
    const digest = createHash("sha256")
      .update(JSON.stringify(skills.map((s) => [s.name, s.installedAt, s.source, s.review])))
      .digest("hex")
      .slice(0, 16);
    return { dir: this.skillsDir(teamId), digest };
  }

  /** The skills a repository offers, before anything is installed. */
  async preview(teamId: string, source: string): Promise<GithubSkillPreview> {
    const ref = parseGithubSource(source);
    const downloaded = await this.download(teamId, ref, null);
    const installed = new Set((await this.list(teamId)).map((skill) => skill.name));
    const skills: GithubSkillCandidate[] = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    for (const found of downloaded.found) {
      try {
        const parsed = checkSkillFiles(found.files);
        skills.push({
          path: found.path,
          name: parsed.name,
          description: parsed.description,
          fileCount: found.files.length,
          installed: installed.has(parsed.name),
        });
      } catch (error) {
        skipped.push({ path: found.path || "/", reason: (error as Error).message });
      }
    }
    if (skills.length === 0 && skipped.length === 0) {
      throw ZelyqError.badRequest(
        ref.path
          ? `There is no SKILL.md in ${ref.path} in ${downloaded.repo}.`
          : `${downloaded.repo} has no SKILL.md, so it has no skills to install.`,
      );
    }
    return {
      repo: downloaded.repo,
      ref: downloaded.ref,
      commit: downloaded.commit,
      skills,
      skipped,
    };
  }

  /**
   * Installs the chosen folders of a repository, at the commit the person was shown. Each is
   * checked first; one the check turns down is not installed and comes back with the reason.
   */
  async installFromGithub(
    teamId: string,
    userId: string | null,
    input: InstallGithubSkillsInput,
  ): Promise<{ skills: TeamSkillSummary[]; refused: RefusedSkill[] }> {
    const ref = parseGithubSource(input.source);
    const downloaded = await this.download(teamId, ref, input.commit);
    const chosen = [...new Set(input.paths)].map((wanted) => {
      const found = downloaded.found.find((skill) => skill.path === wanted);
      if (!found) {
        throw ZelyqError.badRequest(
          `There is no skill in "${wanted || "/"}" in ${downloaded.repo}.`,
        );
      }
      return { found, parsed: checkSkillFiles(found.files) };
    });
    const names = chosen.map((skill) => skill.parsed.name);
    if (new Set(names).size !== names.length) {
      throw ZelyqError.badRequest("Two of the chosen folders hold skills with the same name.");
    }
    await this.checkRoom(
      teamId,
      chosen.map(({ found, parsed }) => ({ name: parsed.name, files: found.files })),
    );
    // Checked three at a time: a repository's twenty skills should not take minutes.
    const reviews: SkillReview[] = new Array(chosen.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(3, chosen.length) }, async () => {
        for (let at = next++; at < chosen.length; at = next++) {
          reviews[at] = await this.deps.reviewer.review(teamId, chosen[at]!.found.files);
        }
      }),
    );
    const installed: string[] = [];
    const refused: RefusedSkill[] = [];
    for (const [at, { found, parsed }] of chosen.entries()) {
      const review = reviews[at]!;
      if (!review.allowed) {
        refused.push({ path: found.path, name: parsed.name, reason: review.reason });
        continue;
      }
      await this.write(teamId, parsed.name, found.files, {
        source: {
          kind: "github",
          repo: downloaded.repo,
          ref: downloaded.ref,
          path: found.path,
          commit: downloaded.commit,
        },
        installedAt: new Date().toISOString(),
        installedBy: userId,
        review: { ...review, fingerprint: skillFingerprint(found.files) },
      });
      installed.push(parsed.name);
    }
    if (installed.length) this.deps.storage?.changed(teamId);
    const all = await this.list(teamId);
    return { skills: all.filter((skill) => installed.includes(skill.name)), refused };
  }

  /** A skill folder uploaded from the person's computer; checked like any other. */
  async upload(
    teamId: string,
    userId: string | null,
    files: SkillFileBytes[],
  ): Promise<TeamSkillSummary> {
    const parsed = checkSkillFiles(files);
    await this.checkRoom(teamId, [{ name: parsed.name, files }]);
    const review = await this.deps.reviewer.review(teamId, files);
    if (!review.allowed) {
      throw ZelyqError.badRequest(`${parsed.name} was not installed: ${review.reason}`);
    }
    await this.write(teamId, parsed.name, files, {
      source: { kind: "upload" },
      installedAt: new Date().toISOString(),
      installedBy: userId,
      review: { ...review, fingerprint: skillFingerprint(files) },
    });
    this.deps.storage?.changed(teamId);
    return (await this.list(teamId)).find((skill) => skill.name === parsed.name)!;
  }

  /**
   * Checks an installed skill again (one installed before skills were checked, or one the check
   * could not reach). Returns it with the new verdict; the agent follows that verdict.
   */
  async recheck(teamId: string, name: string): Promise<TeamSkillSummary> {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw ZelyqError.notFound("Skill", name);
    const meta = await this.readMeta(teamId, name);
    const dir = path.join(this.skillsDir(teamId), name);
    const files = await readFolder(dir).catch(() => null);
    if (!files?.length) throw ZelyqError.notFound("Skill", name);
    const review = await this.deps.reviewer.review(teamId, files);
    const metaFile = this.metaFile(teamId, name);
    await fs.mkdir(path.dirname(metaFile), { recursive: true });
    await fs.writeFile(
      metaFile,
      `${JSON.stringify(
        {
          source: meta?.source ?? { kind: "upload" },
          installedAt: meta?.installedAt ?? new Date().toISOString(),
          installedBy: meta?.installedBy ?? null,
          review: { ...review, fingerprint: skillFingerprint(files) },
        } satisfies Meta,
        null,
        2,
      )}\n`,
    );
    return (await this.list(teamId)).find((skill) => skill.name === name)!;
  }

  /**
   * Fetches a GitHub skill again from its branch. Returns the skill and whether anything changed
   * (the branch may still be at the commit it was installed from).
   */
  async update(
    teamId: string,
    userId: string | null,
    name: string,
  ): Promise<{ skill: TeamSkillSummary; changed: boolean }> {
    const meta = await this.readMeta(teamId, name);
    const current = (await this.list(teamId)).find((skill) => skill.name === name);
    if (!current) throw ZelyqError.notFound("Skill", name);
    if (meta?.source.kind !== "github") {
      throw ZelyqError.badRequest(
        "This skill was uploaded, not installed from GitHub. Upload the new version instead.",
      );
    }
    const source = meta.source;
    const [owner, repo] = source.repo.split("/");
    const downloaded = await this.download(
      teamId,
      { owner: owner!, repo: repo!, ref: source.ref, path: source.path },
      null,
      true,
    );
    if (downloaded.commit === source.commit) return { skill: current, changed: false };
    const found = downloaded.found.find((skill) => skill.path === source.path);
    if (!found) {
      throw ZelyqError.badRequest(
        `${source.repo} no longer has a skill in "${source.path || "/"}" on ${source.ref}.`,
      );
    }
    const parsed = checkSkillFiles(found.files);
    if (parsed.name !== name) {
      throw ZelyqError.badRequest(
        `That folder now holds a skill named "${parsed.name}". Remove "${name}" and install it again.`,
      );
    }
    await this.checkRoom(teamId, [{ name, files: found.files }]);
    const review = await this.deps.reviewer.review(teamId, found.files);
    if (!review.allowed) {
      throw ZelyqError.badRequest(
        `The new version of ${name} was not installed, so the one installed stays: ${review.reason}`,
      );
    }
    await this.write(teamId, name, found.files, {
      source: { ...source, commit: downloaded.commit },
      installedAt: new Date().toISOString(),
      installedBy: userId,
      review: { ...review, fingerprint: skillFingerprint(found.files) },
    });
    this.deps.storage?.changed(teamId);
    const skill = (await this.list(teamId)).find((entry) => entry.name === name)!;
    return { skill, changed: true };
  }

  async remove(teamId: string, name: string): Promise<void> {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw ZelyqError.notFound("Skill", name);
    const dir = path.join(this.skillsDir(teamId), name);
    const exists = await fs.stat(dir).then(
      () => true,
      () => false,
    );
    if (!exists) throw ZelyqError.notFound("Skill", name);
    // The record first: a skill without one is never used, even half removed.
    await fs.rm(this.metaFile(teamId, name), { force: true });
    await fs.rm(dir, { recursive: true, force: true });
    this.deps.storage?.changed(teamId);
  }

  /** Everything a team removes when it goes away. */
  async removeTeam(teamId: string): Promise<void> {
    await fs.rm(path.join(this.root, teamId), { recursive: true, force: true });
    await this.deps.checkerStore?.remove(checkerKey(teamId)).catch(() => undefined);
  }

  private async checkRoom(
    teamId: string,
    incoming: Array<{ name: string; files: SkillFileBytes[] }>,
  ): Promise<void> {
    const names = incoming.map((skill) => skill.name);
    const existing = new Set((await this.list(teamId)).map((skill) => skill.name));
    const added = names.filter((name) => !existing.has(name)).length;
    if (existing.size + added > MAX_TEAM_SKILLS) {
      throw ZelyqError.badRequest(
        `A team can have at most ${MAX_TEAM_SKILLS} skills. Remove some before installing more.`,
      );
    }
    // The plan's storage: what comes, less what it replaces.
    let adding = 0;
    for (const skill of incoming) {
      adding += skill.files.reduce((sum, file) => sum + file.bytes.length, 0);
      if (existing.has(skill.name)) {
        adding -= await folderBytes(path.join(this.skillsDir(teamId), skill.name));
      }
    }
    if (adding > 0) await this.deps.storage?.check(teamId, adding / (1024 * 1024));
  }

  private async write(
    teamId: string,
    name: string,
    files: SkillFileBytes[],
    meta: Meta,
  ): Promise<void> {
    await writeSkillFiles(path.join(this.skillsDir(teamId), name), files);
    const metaFile = this.metaFile(teamId, name);
    await fs.mkdir(path.dirname(metaFile), { recursive: true });
    await fs.writeFile(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
  }

  private async readMeta(teamId: string, name: string): Promise<Meta | null> {
    try {
      return JSON.parse(await fs.readFile(this.metaFile(teamId, name), "utf8")) as Meta;
    } catch {
      return null;
    }
  }

  // --- GitHub ---------------------------------------------------------------

  private async github(teamId: string, ref: GithubRepoRef, url: string, accept: string) {
    const token = await this.deps
      .githubToken?.(teamId, `https://github.com/${ref.owner}/${ref.repo}`)
      .catch(() => null);
    const response = await this.fetch(url, {
      headers: {
        accept,
        "user-agent": "zelyq-skills",
        "x-github-api-version": "2022-11-28",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      redirect: "follow",
      signal: AbortSignal.timeout(60_000),
    }).catch(() => {
      throw ZelyqError.badRequest("GitHub could not be reached. Try again in a moment.");
    });
    if (response.status === 404) {
      throw ZelyqError.badRequest(
        `${ref.owner}/${ref.repo}${ref.ref ? ` at ${ref.ref}` : ""} was not found. If it is private, connect the team's GitHub to it in Settings → Integrations.`,
      );
    }
    if (response.status === 403 || response.status === 429) {
      throw ZelyqError.badRequest(
        "GitHub is limiting requests right now. Try again in a few minutes, or connect the team's GitHub in Settings → Integrations.",
      );
    }
    if (!response.ok) {
      throw ZelyqError.badRequest(`GitHub answered ${response.status}. Try again in a moment.`);
    }
    return response;
  }

  /**
   * The repository's skill folders at a commit (the given one, or the branch's newest). Each is
   * a folder with a SKILL.md; a skill nested in another is its own, not part of the outer one.
   */
  private async download(
    teamId: string,
    ref: GithubRepoRef,
    commit: string | null,
    fresh = false,
  ): Promise<Downloaded> {
    if (this.reading.has(teamId)) {
      throw ZelyqError.badRequest(
        "This team is already reading a repository. Try again when it is done.",
      );
    }
    if (this.reading.size >= MAX_READS_AT_ONCE) {
      throw ZelyqError.badRequest("Zelyq is reading other repositories. Try again in a moment.");
    }
    this.reading.add(teamId);
    try {
      return await this.readRepository(teamId, ref, commit, fresh);
    } finally {
      this.reading.delete(teamId);
    }
  }

  private async readRepository(
    teamId: string,
    ref: GithubRepoRef,
    commit: string | null,
    fresh: boolean,
  ): Promise<Downloaded> {
    const base = `${this.api}/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
    let branch = ref.ref;
    if (!branch) {
      const about = (await (
        await this.github(teamId, ref, base, "application/vnd.github+json")
      ).json()) as { default_branch?: string };
      branch = about.default_branch ?? "main";
    }
    const sha =
      commit ??
      (
        await (
          await this.github(
            teamId,
            ref,
            `${base}/commits/${encodeURIComponent(branch)}`,
            "application/vnd.github.sha",
          )
        ).text()
      ).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw ZelyqError.badRequest("GitHub did not name a commit.");

    const key = `${teamId}:${ref.owner}/${ref.repo}@${sha}:${ref.path}`.toLowerCase();
    const cached = this.recent.get(key);
    if (cached && !fresh && Date.now() - cached.at < 10 * 60_000) {
      return { ...cached.value, ref: branch };
    }

    const files = await this.readArchive(teamId, ref, `${base}/tarball/${sha}`);

    const roots = files
      .filter((file) => file.path === "SKILL.md" || file.path.endsWith("/SKILL.md"))
      .map((file) => file.path.slice(0, -"SKILL.md".length).replace(/\/$/, ""))
      .sort((a, b) => a.localeCompare(b));
    const within = (file: string, dir: string) => !dir || file.startsWith(`${dir}/`);
    const found: FoundSkill[] = roots.map((dir) => ({
      path: dir,
      files: files
        .filter((file) => within(file.path, dir))
        // A file belongs to the deepest skill folder it sits in.
        .filter((file) => {
          const owner = roots.filter((root) => within(file.path, root)).at(-1);
          return owner === dir;
        })
        .map((file) => ({
          path: dir ? file.path.slice(dir.length + 1) : file.path,
          bytes: file.bytes,
        })),
    }));

    const value: Downloaded = { repo: `${ref.owner}/${ref.repo}`, ref: branch, commit: sha, found };
    const size = files.reduce((total, file) => total + file.bytes.length, 0);
    if (size <= MAX_CACHED_BYTES) {
      this.recent.set(key, { at: Date.now(), value });
      while (this.recent.size > 2) this.recent.delete(this.recent.keys().next().value as string);
    }
    return value;
  }

  /** The files a skill could use, under the requested folder, read as the download arrives. */
  private async readArchive(
    teamId: string,
    ref: GithubRepoRef,
    url: string,
  ): Promise<SkillFileBytes[]> {
    const response = await this.github(teamId, ref, url, "application/vnd.github+json");
    if (Number(response.headers.get("content-length") ?? 0) > MAX_DOWNLOAD_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw tooLarge();
    }
    if (!response.body) return [];
    const prefix = ref.path ? `${ref.path}/` : "";
    let kept = 0;
    let read: Array<{ path: string; bytes: Buffer }>;
    try {
      read = await readTarGzStream(
        response.body as unknown as AsyncIterable<Uint8Array>,
        (name, size) => {
          const inner = name.split("/").slice(1).join("/");
          if (!inner || !inner.startsWith(prefix) || size > MAX_FILE_BYTES) return false;
          // Only what sits below the requested folder is judged: a folder pasted by address
          // may itself be hidden (.claude/skills/…).
          const below = inner.slice(prefix.length).split("/");
          const skipped = (segment: string) =>
            SKIPPED_FOLDERS.has(segment) ||
            (segment.startsWith(".") && !SKILL_DOT_FOLDERS.has(segment));
          if (below.some(skipped)) return false;
          kept += size;
          if (kept > MAX_KEPT_BYTES) {
            throw ZelyqError.badRequest(
              "This repository is too large to read whole. Paste the address of the skill's own folder instead.",
            );
          }
          return true;
        },
        { maxDownloadBytes: MAX_DOWNLOAD_BYTES, maxUnpackedBytes: MAX_UNPACKED_BYTES },
      );
    } catch (error) {
      if (error instanceof ZelyqError) throw error;
      if (error instanceof TarTooLarge) throw tooLarge();
      throw ZelyqError.badRequest("The repository's download could not be read. Try again.");
    }
    return (
      read
        .map((file) => ({ path: file.path.split("/").slice(1).join("/"), bytes: file.bytes }))
        // The agent reads a skill's files as text; fonts and pictures would only take room.
        .filter((file) => file.path.endsWith("SKILL.md") || isText(file.bytes))
    );
  }
}

function tooLarge(): ZelyqError {
  return ZelyqError.badRequest(
    "This repository is too large to download. Paste the address of the skill's own folder instead.",
  );
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name);
}

async function countFiles(dir: string): Promise<number> {
  let count = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    count += entry.isDirectory() ? await countFiles(path.join(dir, entry.name)) : 1;
  }
  return count;
}

async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? await folderBytes(full) : (await fs.stat(full)).size;
  }
  return total;
}

/** Every plain file of a skill folder, relative to it. */
async function readFolder(dir: string): Promise<SkillFileBytes[]> {
  const files: SkillFileBytes[] = [];
  async function walk(current: string, prefix: string) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full, relative);
      else if (entry.isFile()) files.push({ path: relative, bytes: await fs.readFile(full) });
    }
  }
  await walk(dir, "");
  return files;
}

function checkerKey(teamId: string): string {
  return `team:${teamId}:skillChecker`;
}
