import { AGENT_CAN_DO, type AiSection, roleAtLeast } from "@zelyq/core";
import { Bot, KeyRound } from "lucide-react";
import { Link } from "react-router-dom";
import { useActiveTeam } from "../hooks/useActiveTeam";
import { t } from "../lib/i18n";
import { useTeamPaths } from "../lib/routes";

/** What the team cannot do yet, in the words of each part of Zelyq. */
function needWords(section: AiSection, provider?: string): string {
  if (section === "talk") {
    return t("Talking with Ops uses Gemini, and your team has no Gemini key yet.");
  }
  if (provider) {
    switch (section) {
      case "build":
        return t("Your team has no {provider} key to build apps yet.", { provider });
      case "images":
        return t("Your team has no {provider} key to make images yet.", { provider });
      case "video":
        return t("Your team has no {provider} key to make videos yet.", { provider });
      case "ops":
        return t("Your team has no {provider} key for Ops yet.", { provider });
      case "voice":
        return t("Your team has no {provider} key for voice input yet.", { provider });
    }
  }
  switch (section) {
    case "build":
      return t("Your team has no AI key to build apps yet.");
    case "images":
      return t("Your team has no AI key to make images yet.");
    case "video":
      return t("Your team has no AI key to make videos yet.");
    case "ops":
      return t("Your team has no AI key for Ops yet.");
    default:
      return t("Your team has no AI key for voice input yet.");
  }
}

/**
 * Said wherever AI is needed and the team has no key for it: what is missing, where a team admin
 * adds the team's own key, and, where an outside agent can do the same work through Zelyq's agent
 * gateway on its own subscription, that way too. The same notice on every page, so the way out
 * is always the same.
 */
export function NoAiKeyNotice({
  section = "build",
  provider,
  className = "",
}: {
  section?: AiSection;
  /** The provider's name ("Gemini") when one particular key is missing. */
  provider?: string;
  className?: string;
}) {
  const p = useTeamPaths();
  const { team } = useActiveTeam();
  const canManage = team ? roleAtLeast(team.role, "admin") : false;
  return (
    <div
      role="alert"
      className={`rounded-lg border border-warning/25 bg-warning-subtle px-3 py-2.5 text-xs text-fg ${className}`}
    >
      <p className="flex flex-wrap items-start gap-x-2 gap-y-1">
        <KeyRound size={14} className="mt-px shrink-0 text-warning" aria-hidden />
        <span className="min-w-0 flex-1">
          {needWords(section, provider)}{" "}
          {canManage
            ? t("Add the team’s own key in AI keys.")
            : t("Ask a team admin to add the team’s own key in Team settings → AI keys.")}
        </span>
        {canManage && (
          <Link
            to={p.settings("ai-keys")}
            className="shrink-0 font-medium text-primary underline-offset-2 hover:underline"
          >
            {t("Add a key")}
          </Link>
        )}
      </p>
      {AGENT_CAN_DO[section] && (
        <p className="mt-1.5 flex flex-wrap items-start gap-x-2 gap-y-1 text-fg-secondary">
          <Bot size={14} className="mt-px shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            {t(
              "Or connect your own agent (Claude Code, Cursor, Gemini CLI…): it does this work through Zelyq on its own subscription.",
            )}
          </span>
          <Link
            to={p.agents}
            className="shrink-0 font-medium text-primary underline-offset-2 hover:underline"
          >
            {t("Connect an agent")}
          </Link>
        </p>
      )}
    </div>
  );
}
