import type { ConnectorService } from "./connectors/index.js";
import type { GitHubAppService } from "./github-app.js";

/**
 * Which connection reaches a repository: the team's GitHub for github.com,
 * its GitLab or Bitbucket connector for gitlab.com and bitbucket.org. Every
 * place that used to ask GitHub alone (the Git panel, the agents, pipeline
 * checkout, cloning) asks here. Tokens stay on the server: they go to git
 * through the one-shot credential helper, which also picks the username each
 * host wants.
 */

export type GitHost = "github" | "gitlab" | "bitbucket";

export function gitHostOf(url: string | null | undefined): GitHost | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host === "github.com") return "github";
  if (host === "gitlab.com") return "gitlab";
  if (host === "bitbucket.org") return "bitbucket";
  return null;
}

/** `owner/name` (GitLab: `group/sub/name`) of a repository's address. */
export function repoPathOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    return /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/.test(path) && !path.includes("..") ? path : null;
  } catch {
    return null;
  }
}

export class GitHosts {
  constructor(
    private readonly github: GitHubAppService | null,
    private readonly connectors: ConnectorService | null,
  ) {}

  /** The token for one repository, or null when the team's connections do not reach it. */
  async tokenFor(
    teamId: string,
    url: string | null | undefined,
    options: { minLifeMs?: number } = {},
  ): Promise<string | null> {
    const host = gitHostOf(url);
    if (host === "github") return (await this.github?.tokenFor(teamId, url, options)) ?? null;
    const repo = repoPathOf(url ?? "");
    if (host && repo && this.connectors)
      return this.connectors.gitToken(teamId, host, repo, options);
    return null;
  }

  /**
   * Why no token reached a repository when the reason is the team's GitHub sign-in that GitHub
   * stopped accepting; null otherwise.
   */
  async reconnectMessage(teamId: string, url: string | null | undefined): Promise<string | null> {
    if (gitHostOf(url) !== "github" || !this.github) return null;
    return this.github.reconnectMessage(teamId, url).catch(() => null);
  }

  /**
   * After a branch was pushed to GitLab or Bitbucket: open its merge or pull
   * request with the team's connection. Null for GitHub (GitService opens
   * those itself) or when the host is not connected.
   */
  async openRequest(
    teamId: string,
    url: string,
    input: { branch: string; base?: string; title: string; body?: string },
  ): Promise<{ url: string; existing: boolean } | null> {
    const host = gitHostOf(url);
    const repo = repoPathOf(url);
    if (!this.connectors || !repo || (host !== "gitlab" && host !== "bitbucket")) return null;
    if (!(await this.connectors.isConnected(teamId, host))) return null;
    const result = await this.connectors.run(
      teamId,
      host,
      host === "gitlab" ? "open_merge_request" : "open_pull_request",
      {
        repo,
        branch: input.branch,
        title: input.title,
        ...(input.base ? { base: input.base } : {}),
        ...(input.body ? { body: input.body } : {}),
      },
      { allowWrite: true },
    );
    const data = result.data as { url?: string; existing?: boolean };
    return data.url ? { url: data.url, existing: Boolean(data.existing) } : null;
  }
}
