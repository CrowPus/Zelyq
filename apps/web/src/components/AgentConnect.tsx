import { ArrowRight, X } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { AGENT_BRANDS } from "../lib/agent-brands";
import { t } from "../lib/i18n";
import { BrandIcon } from "./BrandIcon";
import { IconButton, Pressable } from "./ui";

/**
 * "Bring your AI agent to Zelyq": Claude Code, Codex, Cursor, Gemini CLI or VS Code connects to
 * Zelyq's MCP gateway (Agents) and works on the team's apps with only the access it is given.
 * Shown as a pill on the welcome page and, once, as a card at the foot of the sidebar.
 */

const AGENTS = AGENT_BRANDS;

/** The agents' logos, overlapping a little, each on its own disc. */
export function AgentLogos({ size = 22 }: { size?: number }) {
  return (
    <span
      className="inline-flex items-center"
      role="img"
      aria-label={AGENTS.map((a) => a.name).join(", ")}
    >
      {AGENTS.map((agent, index) => (
        <span
          key={agent.brand}
          title={agent.name}
          className="inline-flex items-center justify-center rounded-full border border-border-default bg-surface text-fg shadow-sm"
          style={{
            width: size,
            height: size,
            marginLeft: index === 0 ? 0 : -size / 4,
          }}
        >
          <BrandIcon brand={agent.brand} size={Math.round(size * 0.58)} />
        </span>
      ))}
    </span>
  );
}

/** The welcome page's pill: a short line and the logos, opening Agents. */
export function AgentPill({ to }: { to: string }) {
  return (
    <Link
      to={to}
      className="group inline-flex items-center gap-3 rounded-full border border-border-default bg-surface py-1.5 pr-2 pl-4 text-sm text-fg shadow-sm transition-colors hover:border-border-strong"
    >
      {t("Bring your AI agent to Zelyq")}
      <AgentLogos />
      <ArrowRight
        size={14}
        className="text-fg-muted transition-transform group-hover:translate-x-0.5"
        aria-hidden
      />
    </Link>
  );
}

const HIDDEN_KEY = "zelyq.agent-card.hidden";

/** The sidebar's card (like a tool's "give your AI agent context" note), until dismissed. */
export function AgentConnectCard({ to }: { to: string }) {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(HIDDEN_KEY) === "1";
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  const hide = () => {
    setHidden(true);
    try {
      localStorage.setItem(HIDDEN_KEY, "1");
    } catch {
      // Without storage it comes back next visit.
    }
  };
  return (
    <aside
      aria-label={t("Bring your AI agent to Zelyq")}
      className="relative mx-2 mb-2 rounded-lg border border-border-default bg-surface-subtle p-3"
    >
      <IconButton
        size="sm"
        label={t("Not now")}
        tooltip={false}
        onClick={hide}
        className="absolute top-1.5 right-1.5"
      >
        <X size={13} />
      </IconButton>
      <AgentLogos size={24} />
      <p className="mt-2 text-sm font-medium text-fg">{t("Give your AI agent Zelyq")}</p>
      <p className="mt-1 text-xs text-fg-secondary">
        {t(
          "Let Claude Code, Codex, Cursor or Gemini CLI build, ship and run your apps through Zelyq, with only the access you give it.",
        )}
      </p>
      <p className="mt-2 flex gap-3 text-xs">
        <Link to={to} className="font-medium text-accent hover:underline">
          {t("Connect your agent")}
        </Link>
        <Pressable onClick={hide} className="text-fg-muted hover:text-fg">
          {t("Not now")}
        </Pressable>
      </p>
    </aside>
  );
}
