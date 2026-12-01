import type { AvailableProviders } from "@zelyq/core";

/**
 * Whether a team can talk to the agent at all: at least one AI provider has a key it may use
 * (its own, or the server's where that is allowed). Only a successful answer of "none" says no:
 * while the list loads, or if it could not load, sending is left to the server to judge.
 */
export function hasNoAiKey(query: {
  data?: AvailableProviders | undefined;
  isSuccess: boolean;
}): boolean {
  return query.isSuccess && !(query.data?.providers ?? []).some((provider) => provider.configured);
}
