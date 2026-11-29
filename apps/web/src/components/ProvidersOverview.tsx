import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Copy, Info } from "lucide-react";
import { useState } from "react";
import { api, type ConnectorSetup } from "../lib/api";
import { t } from "../lib/i18n";
import {
  CATEGORY_WORDS,
  INTEGRATIONS,
  type IntegrationInfo,
  USER_WORDS,
} from "../lib/integrations";
import { IntegrationLogo } from "./IntegrationLogo";
import { Badge, Button, Drawer, toast } from "./ui";

/**
 * Server admin → Integrations: every service a team or a person can connect on this server,
 * whether its Connect button is set up here, and Details — where Zelyq uses it, what a team
 * does, and how this server sets it up (callback address, variables). Never a secret.
 */

type Row = IntegrationInfo & {
  setup: ConnectorSetup | null;
  /** Connect button ready here; false: not set up (keys can still be pasted where allowed). */
  ready: boolean;
};

const BUILT_IN_SETUP: Record<string, { where: string; variables: string[] }> = {
  github: {
    where: t(
      "Set up below, in GitHub: create Zelyq’s GitHub App with one click, or reuse the GitHub sign-in app.",
    ),
    variables: [
      "ZELYQ_GITHUB_APP_ID",
      "ZELYQ_GITHUB_APP_SLUG",
      "ZELYQ_GITHUB_APP_PRIVATE_KEY",
      "ZELYQ_GITHUB_APP_CLIENT_ID",
      "ZELYQ_GITHUB_APP_CLIENT_SECRET",
      "ZELYQ_GITHUB_APP_WEBHOOK_SECRET",
    ],
  },
  figma: {
    where: t("Set up with Figma’s OAuth app (figma.com/developers/apps)."),
    variables: ["ZELYQ_FIGMA_CLIENT_ID", "ZELYQ_FIGMA_CLIENT_SECRET"],
  },
  supabase: {
    where: t(
      "Set up with a Supabase OAuth app (Supabase → Organization settings → OAuth apps); without it, teams paste an access token.",
    ),
    variables: ["ZELYQ_SUPABASE_OAUTH_CLIENT_ID", "ZELYQ_SUPABASE_OAUTH_CLIENT_SECRET"],
  },
};

export function ProvidersOverview() {
  const connectors = useQuery({ queryKey: ["admin-connectors"], queryFn: api.adminConnectors });
  const github = useQuery({ queryKey: ["github-status"], queryFn: api.githubStatus });
  const figma = useQuery({ queryKey: ["figma-config"], queryFn: api.figmaConfig });
  const supabase = useQuery({ queryKey: ["supabase-config"], queryFn: api.supabaseConfig });
  const [open, setOpen] = useState<string | null>(null);

  const rows: Row[] = INTEGRATIONS.map((info) => {
    const setup = connectors.data?.connectors.find((one) => one.id === info.id) ?? null;
    const ready =
      info.id === "github"
        ? Boolean(github.data?.status.configured)
        : info.id === "figma"
          ? Boolean(figma.data?.configured)
          : info.id === "supabase"
            ? Boolean(supabase.data?.oauthConfigured)
            : Boolean(setup?.configured);
    return { ...info, setup, ready };
  });
  const ready = rows.filter((row) => row.ready).length;
  const current = rows.find((row) => row.id === open) ?? null;

  return (
    <section className="mt-7" aria-label={t("Providers")}>
      <h2 className="text-sm font-medium text-fg">{t("Providers")}</h2>
      <p className="mt-0.5 max-w-2xl text-xs text-fg-secondary">
        {t(
          "Every service teams can connect on this server. Set one up and its Connect button appears in each team’s Integrations; without it, teams paste a key where the service allows one. {ready} of {total} have their Connect button here.",
          { ready, total: rows.length },
        )}
      </p>
      <ul className="mt-3 divide-y divide-border-default overflow-hidden rounded-lg border border-border-default bg-surface">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
            <IntegrationLogo info={row} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm text-fg">{row.name}</span>
              <span className="block truncate text-2xs text-fg-muted">
                {CATEGORY_WORDS[row.category]} ·{" "}
                {row.usedBy.map((who) => USER_WORDS[who]).join(", ")}
              </span>
            </span>
            {row.ready ? (
              <Badge tone="success">{t("Connect button ready")}</Badge>
            ) : row.setup && !row.setup.oauth ? (
              <Badge tone="neutral">{t("Teams paste a key")}</Badge>
            ) : (
              <Badge tone="warning">{t("Not set up")}</Badge>
            )}
            <Button
              size="sm"
              variant="ghost"
              icon={<Info size={13} />}
              onClick={() => setOpen(row.id)}
            >
              {t("Details")}
            </Button>
          </li>
        ))}
      </ul>

      <Drawer
        open={Boolean(current)}
        onOpenChange={(next) => !next && setOpen(null)}
        width="lg"
        title={
          current ? (
            <span className="flex items-center gap-3">
              <IntegrationLogo info={current} size="lg" />
              {current.name}
            </span>
          ) : (
            ""
          )
        }
      >
        {current && <ProviderDetail row={current} />}
      </Drawer>
    </section>
  );
}

function ProviderDetail({ row }: { row: Row }) {
  const builtIn = BUILT_IN_SETUP[row.id];
  const variables = builtIn?.variables ?? row.setup?.variables ?? [];
  const copy = (text: string) =>
    void navigator.clipboard
      .writeText(text)
      .then(() => toast(t("Copied")))
      .catch(() => undefined);
  return (
    <div className="grid gap-6 px-5 py-4 text-sm">
      <section>
        <h3 className="font-medium text-fg">{t("Where Zelyq uses it")}</h3>
        <p className="mt-1 text-fg-secondary">{row.how}</p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {row.usedBy.map((who) => (
            <Badge key={who} tone="neutral">
              {USER_WORDS[who]}
            </Badge>
          ))}
        </div>
      </section>

      <section>
        <h3 className="font-medium text-fg">{t("What a team does")}</h3>
        <p className="mt-1 text-fg-secondary">
          {row.owner === "person"
            ? t("Each person connects their own account, in Team settings → Integrations.")
            : row.ready
              ? t(
                  "A team admin presses Connect in Team settings → Integrations and signs in on {name}.",
                  { name: row.name },
                )
              : row.setup && !row.setup.oauth
                ? t("A team admin pastes its key in Team settings → Integrations.")
                : t(
                    "Until it is set up here, a team admin pastes a key in Team settings → Integrations.",
                  )}
        </p>
      </section>

      <section>
        <h3 className="font-medium text-fg">{t("Setting it up on this server")}</h3>
        {builtIn ? (
          <p className="mt-1 text-fg-secondary">{builtIn.where}</p>
        ) : row.setup?.oauth ? (
          <>
            <p className="mt-1 text-fg-secondary">
              {t(
                "Register Zelyq’s app with {name}, then put its client ID and secret in the server’s environment and restart it.",
                { name: row.name },
              )}
            </p>
            {row.setup.callbackUrl && (
              <div className="mt-2">
                <p className="text-2xs text-fg-muted">{t("Callback address to register")}</p>
                <div className="mt-1 flex items-center gap-2">
                  <code className="min-w-0 flex-1 truncate rounded bg-surface-hover px-2 py-1 text-2xs">
                    {row.setup.callbackUrl}
                  </code>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Copy size={12} />}
                    onClick={() => copy(row.setup?.callbackUrl ?? "")}
                  >
                    {t("Copy")}
                  </Button>
                </div>
              </div>
            )}
            <a
              href={row.setup.registerUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-2 inline-flex items-center gap-1 text-xs text-fg-muted underline underline-offset-2 hover:text-fg"
            >
              {t("Register it on {name}", { name: row.name })}{" "}
              <ArrowUpRight size={11} aria-hidden />
            </a>
          </>
        ) : (
          <p className="mt-1 text-fg-secondary">
            {t("Nothing to set up on the server: teams paste its key.")}
          </p>
        )}
        {variables.length > 0 && (
          <div className="mt-3">
            <p className="text-2xs text-fg-muted">{t("Environment variables")}</p>
            <ul className="mt-1 flex flex-wrap gap-1.5">
              {variables.map((name) => (
                <li key={name}>
                  <code className="rounded bg-surface-hover px-1.5 py-0.5 text-2xs">{name}</code>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {(row.setup?.actions.length ?? 0) > 0 && (
        <section>
          <h3 className="font-medium text-fg">{t("What the agents can do with it")}</h3>
          <ul className="mt-2 divide-y divide-border-default rounded-md border border-border-default">
            {row.setup?.actions.map((action) => (
              <li key={action.name} className="flex items-start gap-3 px-3 py-2 text-xs">
                <code className="shrink-0 text-2xs text-fg-muted">{action.name}</code>
                <span className="min-w-0 flex-1 text-fg-secondary">{action.description}</span>
                <span className="flex shrink-0 gap-1">
                  {action.level === "write" && <Badge tone="warning">{t("Changes")}</Badge>}
                  {action.ops && <Badge tone="neutral">{t("Ops")}</Badge>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
