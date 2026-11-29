import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, KeyRound, Plug, Unplug } from "lucide-react";
import { useState } from "react";
import { api, type ServiceCard } from "../lib/api";
import { t } from "../lib/i18n";
import { Badge, Button, Input, PasswordInput, Spinner } from "./ui";

/**
 * Team settings → Integrations: Linear, Jira, Sentry, Cloudflare and the rest
 * of the connector framework. One card each: Connect when this server has the
 * service's app, otherwise (or as well) a pasted key. Connected once for the
 * team; the build agent uses it in the team's apps, and Ops once it is given
 * the service in Ops → Access. Tokens never reach the browser.
 */
/** The cards' words, here so they are translated; the server's English is the fallback. */
export const WORDS: Record<string, { blurb: string; key: string }> = {
  gitlab: {
    blurb: t(
      "A git host like GitHub: Zelyq pushes and opens merge requests; the agents read CI pipelines and issues.",
    ),
    key: t(
      "A personal access token with api and write_repository (GitLab → Preferences → Access tokens), glpat-…",
    ),
  },
  bitbucket: {
    blurb: t(
      "A git host like GitHub: Zelyq pushes and opens pull requests; the agents read Pipelines and build statuses.",
    ),
    key: t(
      "A workspace or repository access token (Bitbucket → workspace or repository settings → Access tokens)",
    ),
  },
  vercel: {
    blurb: t(
      "For apps that deploy on Vercel: the agents see deployments and build logs, and redeploy.",
    ),
    key: t(
      "An access token (Vercel → Account Settings → Tokens), and the team’s id if it is a team’s",
    ),
  },
  netlify: {
    blurb: t(
      "For apps that deploy on Netlify: the agents see deploys and why one failed, and rebuild.",
    ),
    key: t(
      "A personal access token (Netlify → User settings → Applications → Personal access tokens)",
    ),
  },
  stripe: {
    blurb: t(
      "The build agent sets up products, prices, payment links and webhooks; Ops sees how payments are going.",
    ),
    key: t(
      "A restricted key (Stripe → Developers → API keys → Create restricted key), test mode to start with",
    ),
  },
  resend: {
    blurb: t(
      "The app sends email: the agents set up its domain and its own sending key; Ops sees what was delivered.",
    ),
    key: t("A full-access API key (Resend → API Keys → Create API key, Full access)"),
  },
  slack: {
    blurb: t(
      "Ops’ alerts and “the agent is done” reach each person’s direct messages; the agents post in the team’s channels when asked.",
    ),
    key: t("A bot token (api.slack.com/apps → your app → OAuth & Permissions), xoxb-…"),
  },
  telegram: {
    blurb: t(
      "Each person links their own chat in Ops → Alerts; Ops’ alerts and “the agent is done” arrive there.",
    ),
    key: t("The bot’s token (Telegram → @BotFather → /newbot; it reads 123456:ABC…)"),
  },
  discord: {
    blurb: t("Ops’ team alerts arrive in one channel; the agents post there when you ask."),
    key: t(
      "The channel’s webhook address (Discord → Server settings → Integrations → Webhooks → Copy Webhook URL)",
    ),
  },
  linear: {
    blurb: t("The agents read issues, open new ones, comment and move them along."),
    key: t("A personal API key (Linear → Settings → Security & access → Personal API keys)"),
  },
  jira: {
    blurb: t(
      "The agents find and read issues, open new ones, comment and move them through the workflow.",
    ),
    key: t(
      "An Atlassian API token (id.atlassian.com → Security → API tokens), with your site and email",
    ),
  },
  sentry: {
    blurb: t(
      "Ops and the build agent see the live app’s errors, with stack traces, and mark them resolved.",
    ),
    key: t(
      "An organization auth token (Sentry → Settings → Auth Tokens), with the organization’s slug",
    ),
  },
  cloudflare: {
    blurb: t("Ops puts apps on your domains (DNS records) and empties the cache after a deploy."),
    key: t(
      "An API token (Cloudflare → My Profile → API Tokens) with Zone Read, DNS Edit and Cache Purge",
    ),
  },
};

const FIELDS: Record<string, string> = {
  site: t("Jira site"),
  email: t("Your Atlassian email"),
  org: t("Organization slug"),
  team: t("Team id (team_…), for a team’s projects"),
};

/** Back from a service's Connect page: said once, at the top. */
export function ServiceReturnNotice() {
  const result = new URLSearchParams(window.location.search);
  const back = result.get("service");
  const outcome = result.get("result");
  if (!back || !outcome || outcome === "confirm") return null;
  return (
    <p
      className={`mt-4 rounded-md border px-2.5 py-2 text-xs ${outcome === "connected" ? "border-border-default bg-surface-subtle text-fg-secondary" : "border-danger/40 text-danger"}`}
      role="status"
    >
      {outcome === "connected"
        ? t("Connected. The agents can use it now.")
        : outcome === "expired"
          ? t("That connection took too long or was started elsewhere. Press Connect again.")
          : t("The service did not connect. Press Connect again, or paste a key.")}
    </p>
  );
}

export function ServiceIntegrations({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  const services = useQuery({
    queryKey: ["team-services", teamId],
    queryFn: () => api.teamServices(teamId),
  });
  const result = new URLSearchParams(window.location.search);
  const back = result.get("service");
  const outcome = result.get("result");

  if (services.isLoading) return null;
  return (
    <>
      {back && outcome && outcome !== "confirm" && (
        <p
          className={`mt-6 rounded-md border px-2.5 py-2 text-xs ${outcome === "connected" ? "border-border-default bg-surface-subtle text-fg-secondary" : "border-danger/40 text-danger"}`}
          role="status"
        >
          {outcome === "connected"
            ? t("Connected. The agents can use it now.")
            : outcome === "expired"
              ? t("That connection took too long or was started elsewhere. Press Connect again.")
              : t("The service did not connect. Press Connect again, or paste a key.")}
        </p>
      )}
      {(services.data?.services ?? []).map((card) => (
        <ServiceRow key={card.id} teamId={teamId} card={card} canManage={canManage} />
      ))}
    </>
  );
}

export function ServiceRow({
  teamId,
  card,
  canManage,
  bare = false,
}: {
  teamId: string;
  card: ServiceCard;
  canManage: boolean;
  /** Only the controls (inside the integration's detail panel, which names it). */
  bare?: boolean;
}) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const [key, setKey] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const done = (data: { services: ServiceCard[] }) => {
    qc.setQueryData(["team-services", teamId], data);
    setError(null);
    setPasting(false);
    setKey("");
  };
  const connect = useMutation({
    mutationFn: () => api.connectService(teamId, card.id),
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: (caught) => setError((caught as Error).message),
  });
  const save = useMutation({
    mutationFn: () => api.connectServiceKey(teamId, card.id, key, fields),
    onSuccess: done,
    onError: (caught) => setError((caught as Error).message),
  });
  const answer = useMutation({
    mutationFn: (accept: boolean) => api.confirmService(teamId, card.id, accept),
    onSuccess: done,
    onError: (caught) => setError((caught as Error).message),
  });
  const disconnect = useMutation({
    mutationFn: () => api.disconnectService(teamId, card.id),
    onSuccess: done,
    onError: (caught) => setError((caught as Error).message),
  });
  const connection = card.connection;
  const busy = connect.isPending || save.isPending || disconnect.isPending;

  return (
    <section className={bare ? "" : "mt-7"} aria-label={card.name}>
      {!bare && (
        <>
          <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
            <Plug size={14} strokeWidth={1.75} className="text-fg-muted" aria-hidden />
            {card.name}
          </h3>
          <p className="mt-0.5 text-xs text-fg-secondary">{WORDS[card.id]?.blurb ?? card.blurb}</p>
        </>
      )}

      {card.waitingToConfirm && canManage ? (
        <div className="mt-3 grid gap-2 rounded-md border border-border-default bg-surface-subtle p-2.5">
          <p className="text-xs text-fg-secondary">
            {t(
              "{name} reached {account}. Is this the team’s account? Only say yes if you just connected it.",
              {
                name: card.name,
                account: <strong className="font-medium text-fg">{card.waitingToConfirm}</strong>,
              },
            )}
          </p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => answer.mutate(true)} disabled={answer.isPending}>
              {answer.isPending ? <Spinner /> : null}
              {t("Yes, connect it")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => answer.mutate(false)}
              disabled={answer.isPending}
            >
              {t("No")}
            </Button>
          </div>
        </div>
      ) : connection ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Badge tone="success">{t("Connected")}</Badge>
          <span className="min-w-0 truncate text-2xs text-fg-muted">{connection.account}</span>
          {card.manageUrl && connection.how === "oauth" && (
            <a
              href={card.manageUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-2xs text-fg-muted underline underline-offset-2 hover:text-fg"
            >
              {t("Manage on {name}", { name: card.name })} <ExternalLink size={10} aria-hidden />
            </a>
          )}
          {canManage && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => disconnect.mutate()}
              disabled={busy}
            >
              {disconnect.isPending ? <Spinner /> : <Unplug size={12} strokeWidth={2} />}
              {t("Disconnect")}
            </Button>
          )}
        </div>
      ) : !canManage ? (
        <p className="mt-2 text-xs text-fg-muted">
          {t("Not connected. A team admin connects it here.")}
        </p>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {card.oauth && (
            <Button size="sm" onClick={() => connect.mutate()} disabled={busy}>
              {connect.isPending ? <Spinner /> : <Plug size={12} strokeWidth={2} />}
              {t("Connect {name}", { name: card.name })}
            </Button>
          )}
          {!pasting && (
            <Button
              size="sm"
              variant={card.oauth ? "ghost" : "secondary"}
              onClick={() => setPasting(true)}
              disabled={busy}
            >
              <KeyRound size={12} strokeWidth={2} />
              {t("Paste a key")}
            </Button>
          )}
        </div>
      )}

      {pasting && !connection && canManage && (
        <form
          className="mt-3 grid max-w-md gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <p className="text-2xs text-fg-muted">{WORDS[card.id]?.key ?? card.key.label}</p>
          {card.key.fields.map((field) => (
            <Input
              key={field.name}
              aria-label={FIELDS[field.name] ?? field.label}
              placeholder={field.placeholder ?? FIELDS[field.name] ?? field.label}
              value={fields[field.name] ?? ""}
              onChange={(event) => setFields({ ...fields, [field.name]: event.target.value })}
            />
          ))}
          <PasswordInput
            aria-label={t("Key")}
            placeholder={t("Key")}
            value={key}
            onChange={(event) => setKey(event.target.value)}
            autoComplete="off"
          />
          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={busy || !key.trim()}>
              {save.isPending ? <Spinner /> : null}
              {t("Connect")}
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setPasting(false)}>
              {t("Cancel")}
            </Button>
          </div>
        </form>
      )}

      {error && <p className="mt-2 text-2xs text-danger">{error}</p>}
    </section>
  );
}
