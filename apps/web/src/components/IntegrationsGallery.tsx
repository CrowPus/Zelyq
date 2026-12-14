import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Check, KeyRound, Plug } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type ServiceCard } from "../lib/api";
import { t } from "../lib/i18n";
import {
  CATEGORY_WORDS,
  INTEGRATIONS,
  type IntegrationCategory,
  type IntegrationInfo,
  USER_WORDS,
} from "../lib/integrations";
import { FigmaIntegration } from "./FigmaIntegration";
import { GitHubIntegration } from "./GitHubIntegration";
import { IntegrationLogo } from "./IntegrationLogo";
import { ServiceReturnNotice, ServiceRow, WORDS } from "./ServiceIntegrations";
import { SupabaseIntegration } from "./SupabaseIntegration";
import { Badge, Drawer, Pressable, SearchField } from "./ui";

/**
 * Team settings → Integrations, laid out like a marketplace: every service with its logo, what
 * it is for and whether it is connected; a card opens its panel (connect, disconnect, what the
 * agents can do with it). The address keeps the open one (?service=stripe) so coming back
 * from a service's Connect page lands on it again.
 */

type Entry = IntegrationInfo & { connected: string | null; card: ServiceCard | null };

const BUILT_IN = new Set(["github", "supabase", "figma"]);

export function IntegrationsGallery({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  const services = useQuery({
    queryKey: ["team-services", teamId],
    queryFn: () => api.teamServices(teamId),
  });
  const github = useQuery({
    queryKey: ["team-github", teamId],
    queryFn: () => api.teamGitHub(teamId),
  });
  const supabase = useQuery({
    queryKey: ["supabase-connections", teamId],
    queryFn: () => api.listSupabaseConnections(teamId),
    enabled: canManage,
  });
  const figma = useQuery({ queryKey: ["figma-connection"], queryFn: api.figmaConnection });

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<IntegrationCategory | "all">("all");
  // The open one: from the address (back from a Connect page), else none.
  const [open, setOpen] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("service") ?? (params.get("github") ? "github" : null);
  });

  const entries: Entry[] = useMemo(() => {
    const cards = services.data?.services ?? [];
    return INTEGRATIONS.flatMap((info) => {
      const card = cards.find((one) => one.id === info.id) ?? null;
      if (!card && !BUILT_IN.has(info.id)) return [];
      const connected =
        info.id === "github"
          ? (github.data?.connections ?? [])
              .filter((c) => !c.needsReconnect)
              .map((c) => c.account.login)
              .join(", ") || null
          : info.id === "supabase"
            ? supabase.data?.connections.length
              ? t("The team’s account")
              : null
            : info.id === "figma"
              ? figma.data?.connection
                ? t("Your account")
                : null
              : (card?.connection?.account ?? null);
      return [{ ...info, connected, card }];
    });
  }, [services.data, github.data, supabase.data, figma.data]);

  const words = query.trim().toLowerCase();
  const shown = entries.filter(
    (entry) =>
      (category === "all" || entry.category === category) &&
      (!words ||
        entry.name.toLowerCase().includes(words) ||
        CATEGORY_WORDS[entry.category].toLowerCase().includes(words) ||
        (WORDS[entry.id]?.blurb ?? entry.how).toLowerCase().includes(words)),
  );
  const connected = shown.filter((entry) => entry.connected);
  const categories = [...new Set(entries.map((entry) => entry.category))];
  const current = entries.find((entry) => entry.id === open) ?? null;

  // Keep the open one in the address, so a reload brings you back to it; what a Connect page
  // said on the way back (result, github) is shown once, then leaves the address.
  const first = useRef(true);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (open) url.searchParams.set("service", open);
    else url.searchParams.delete("service");
    if (!first.current) {
      url.searchParams.delete("result");
      url.searchParams.delete("github");
    }
    first.current = false;
    window.history.replaceState(window.history.state, "", url);
  }, [open]);

  return (
    <section className="mt-2" id="integrations" aria-label={t("Integrations")}>
      <header>
        <h2 className="text-xl font-semibold tracking-tight text-fg">{t("Integrations")}</h2>
        <p className="mt-1 max-w-2xl text-sm text-fg-secondary">
          {t(
            "Connect the services your team already uses. The build agent and Ops work with them through Zelyq; keys and tokens never leave it.",
          )}
        </p>
      </header>
      <ServiceReturnNotice />

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <SearchField
          value={query}
          onValueChange={setQuery}
          placeholder={t("Search integrations…")}
          aria-label={t("Search integrations")}
          className="w-full sm:w-72"
        />
        <fieldset className="m-0 flex flex-wrap gap-1.5 border-0 p-0">
          <legend className="sr-only">{t("Category")}</legend>
          {(["all", ...categories] as const).map((one) => (
            <Pressable
              key={one}
              type="button"
              aria-pressed={category === one}
              onClick={() => setCategory(one)}
              className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                category === one
                  ? "border-accent bg-accent/10 text-fg"
                  : "border-border-default text-fg-secondary hover:bg-surface-hover"
              }`}
            >
              {one === "all" ? t("All") : CATEGORY_WORDS[one]}
            </Pressable>
          ))}
        </fieldset>
      </div>

      {connected.length > 0 && (
        <Group title={t("Connected")} count={connected.length}>
          {connected.map((entry) => (
            <IntegrationCard key={entry.id} entry={entry} onOpen={() => setOpen(entry.id)} />
          ))}
        </Group>
      )}
      <Group title={t("All integrations")} count={shown.length}>
        {shown.map((entry) => (
          <IntegrationCard key={entry.id} entry={entry} onOpen={() => setOpen(entry.id)} />
        ))}
        {shown.length === 0 && (
          <p className="col-span-full py-8 text-center text-sm text-fg-muted">
            {t("No integration matches that.")}
          </p>
        )}
      </Group>

      <Drawer
        open={Boolean(current)}
        onOpenChange={(next) => !next && setOpen(null)}
        width="lg"
        title={
          current ? (
            <span className="flex items-center gap-3">
              <IntegrationLogo info={current} size="lg" />
              <span className="min-w-0">
                <span className="block">{current.name}</span>
                <span className="mt-0.5 block text-xs font-normal text-fg-muted">
                  {CATEGORY_WORDS[current.category]}
                </span>
              </span>
            </span>
          ) : (
            ""
          )
        }
      >
        {current && <IntegrationDetail entry={current} teamId={teamId} canManage={canManage} />}
      </Drawer>
    </section>
  );
}

function Group({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <section className="mt-7" aria-label={title}>
      <h3 className="text-2xs font-medium tracking-[0.08em] text-fg-muted uppercase">
        {title} · {count}
      </h3>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{children}</div>
    </section>
  );
}

function IntegrationCard({ entry, onOpen }: { entry: Entry; onOpen: () => void }) {
  return (
    <Pressable
      type="button"
      onClick={onOpen}
      className="group flex min-h-40 flex-col rounded-lg border border-border-default bg-surface p-4 text-left transition-colors hover:border-border-strong hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent"
    >
      <div className="flex items-start justify-between gap-2">
        <IntegrationLogo info={entry} />
        {entry.connected ? (
          <Badge tone="success">
            <Check size={11} strokeWidth={2.5} aria-hidden /> {t("Connected")}
          </Badge>
        ) : null}
      </div>
      <p className="mt-3 text-sm font-medium text-fg">{entry.name}</p>
      <p className="mt-1 line-clamp-2 text-xs text-fg-secondary">
        {WORDS[entry.id]?.blurb ?? entry.how}
      </p>
      <div className="mt-auto flex items-center justify-between gap-2 pt-3 text-2xs text-fg-muted">
        <span className="rounded border border-border-default px-1.5 py-0.5 tracking-[0.06em] uppercase">
          {CATEGORY_WORDS[entry.category]}
        </span>
        <span className="truncate">
          {entry.connected
            ? entry.connected
            : entry.owner === "person"
              ? t("Your own account")
              : entry.card && !entry.card.oauth
                ? t("Paste a key")
                : t("Connect")}
        </span>
      </div>
    </Pressable>
  );
}

function IntegrationDetail({
  entry,
  teamId,
  canManage,
}: {
  entry: Entry;
  teamId: string;
  canManage: boolean;
}) {
  const actions = entry.card?.actions ?? [];
  return (
    <div className="grid gap-6 px-5 py-4">
      <section>
        <h3 className="text-sm font-medium text-fg">{t("How Zelyq uses it")}</h3>
        <p className="mt-1 text-sm text-fg-secondary">{entry.how}</p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {entry.usedBy.map((who) => (
            <Badge key={who} tone="neutral">
              {USER_WORDS[who]}
            </Badge>
          ))}
          <Badge tone="neutral">
            {entry.owner === "person" ? t("Each person’s own") : t("Shared by the team")}
          </Badge>
        </div>
      </section>

      <section>
        <h3 className="text-sm font-medium text-fg">{t("Connection")}</h3>
        <div className="mt-2">
          {entry.id === "github" ? (
            <GitHubIntegration teamId={teamId} canManage={canManage} />
          ) : entry.id === "figma" ? (
            <FigmaIntegration />
          ) : entry.id === "supabase" ? (
            canManage ? (
              <SupabaseIntegration teamId={teamId} />
            ) : (
              <p className="text-xs text-fg-muted">
                {t("Supabase: a team admin connects the team’s own Supabase account here.")}
              </p>
            )
          ) : entry.card ? (
            <ServiceRow teamId={teamId} card={entry.card} canManage={canManage} bare />
          ) : null}
        </div>
        {entry.card && !entry.card.connection && (
          <p className="mt-3 flex items-center gap-1.5 text-2xs text-fg-muted">
            {entry.card.oauth ? (
              <>
                <Plug size={11} aria-hidden />{" "}
                {t("Connect signs in on {name} and comes back here.", { name: entry.name })}
              </>
            ) : (
              <>
                <KeyRound size={11} aria-hidden />{" "}
                {t("This server has no Connect button for it yet: paste a key.")}
              </>
            )}
          </p>
        )}
      </section>

      {actions.length > 0 && (
        <section>
          <h3 className="text-sm font-medium text-fg">{t("What the agents can do")}</h3>
          <p className="mt-0.5 text-xs text-fg-muted">
            {t(
              "Anything that changes something is done only when you ask, or as a step in a plan you approve.",
            )}
          </p>
          <ul className="mt-2 divide-y divide-border-default rounded-md border border-border-default">
            {actions.map((action) => (
              <li key={action.name} className="flex items-start gap-3 px-3 py-2 text-xs">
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

      {entry.card?.manageUrl && entry.card.connection?.how === "oauth" && (
        <a
          href={entry.card.manageUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-xs text-fg-muted underline underline-offset-2 hover:text-fg"
        >
          {t("Manage on {name}", { name: entry.name })} <ArrowUpRight size={11} aria-hidden />
        </a>
      )}
    </div>
  );
}
