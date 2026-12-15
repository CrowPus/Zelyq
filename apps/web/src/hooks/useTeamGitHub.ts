import { useQuery } from "@tanstack/react-query";
import { api, type GitHubConnection } from "../lib/api";

/** The GitHub account a repository address belongs to, when it is on github.com. */
export function githubOwnerOf(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /^https:\/\/github\.com\/([^/\s]+)\/[^/\s]+?(?:\.git)?\/?$/i.exec(url.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

/**
 * The team's GitHub, as far as a screen needs it: whether the server offers it, what is
 * connected, and whether an address is one Zelyq can reach without a token.
 */
export function useTeamGitHub(teamId: string | null | undefined) {
  const query = useQuery({
    queryKey: ["team-github", teamId],
    queryFn: () => api.teamGitHub(teamId as string),
    enabled: Boolean(teamId),
    staleTime: 60_000,
  });
  // GitLab and Bitbucket, connected in Team settings → Integrations, reach their repositories too.
  const services = useQuery({
    queryKey: ["team-services", teamId],
    queryFn: () => api.teamServices(teamId as string),
    enabled: Boolean(teamId),
    staleTime: 60_000,
  });
  const otherHosts = new Set<string>(
    (services.data?.services ?? [])
      .filter((card) => (card.id === "gitlab" || card.id === "bitbucket") && card.connection)
      .map((card) => (card.id === "gitlab" ? "gitlab.com" : "bitbucket.org")),
  );
  const all: GitHubConnection[] = query.data?.connections ?? [];
  // One GitHub stopped accepting reaches nothing: listed apart, so pickers leave it out.
  const connections = all.filter((one) => !one.needsReconnect);
  const refused = all.filter((one) => one.needsReconnect);
  const oauth = query.data?.status.mode === "oauth";
  return {
    loading: query.isLoading,
    configured: query.data?.status.configured ?? false,
    /** GitHub can reach this server, so pushes arrive by themselves. */
    webhooks: query.data?.status.webhooks ?? false,
    connections,
    /** Connections GitHub stopped accepting: connected again in Team settings → Integrations. */
    refused,
    /** Zelyq adds a push trigger's webhook on GitHub itself. */
    hooks: query.data?.status.hooks ?? false,
    /**
     * True when the team's GitHub reaches this address: the account it is on (a GitHub App), or
     * any github.com repository once someone connected (their sign-in, which GitHub checks).
     */
    covers(url: string | null | undefined): boolean {
      // The host, without any user@ in front of it.
      const host = /^https:\/\/(?:[^@/\s]+@)?([^/\s]+)\//i
        .exec(url?.trim() ?? "")?.[1]
        ?.toLowerCase();
      if (host && otherHosts.has(host)) return true;
      const owner = githubOwnerOf(url);
      if (!owner) return false;
      // A refused sign-in still counts here, so the Git panel asks and can say why.
      if (oauth) return all.length > 0;
      return connections.some((one) => one.account.login.toLowerCase() === owner);
    },
  };
}
