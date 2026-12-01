import { KeyRound } from "lucide-react";
import { Link } from "react-router-dom";
import { t } from "../lib/i18n";
import { useTeamPaths } from "../lib/routes";

/** Said instead of sending: the team has no AI key yet, and where to add one. */
export function NoAiKeyNotice({ className = "" }: { className?: string }) {
  const p = useTeamPaths();
  return (
    <div
      role="alert"
      className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-warning/25 bg-warning-subtle px-3 py-2 text-xs text-fg ${className}`}
    >
      <KeyRound size={14} className="shrink-0 text-warning" aria-hidden />
      <span className="min-w-0 flex-1">
        {t("Add an AI key to send: the agent needs at least one (Claude, Gemini, OpenAI…).")}
      </span>
      <Link
        to={p.settings("ai-keys")}
        className="shrink-0 font-medium text-primary underline-offset-2 hover:underline"
      >
        {t("Add an AI key")}
      </Link>
    </div>
  );
}
