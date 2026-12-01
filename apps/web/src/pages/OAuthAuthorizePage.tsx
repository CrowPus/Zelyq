import { useMutation, useQuery } from "@tanstack/react-query";
import { OAUTH_APP_WRITE_SCOPES, type OAuthConsentView } from "@zelyq/core";
import { BadgeCheck, CircleAlert, ExternalLink, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AppSkeleton } from "../components/AppSkeleton";
import { AuthCard, AuthError } from "../components/AuthCard";
import { Badge, Button, Field, NativeSelect } from "../components/ui";
import { useSession } from "../hooks/useSession";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { SCOPE_WORDS } from "../lib/oauth-words";

/** Inside another site's frame a hidden "Allow" could be clicked: the page refuses to show. */
function framed(): boolean {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

/**
 * Where an outside tool sends a person to ask for their Zelyq: what the tool
 * is, what it may do, on which team. Allow sends them back with a one-time
 * code; Deny sends them back with a no. A tool or return address Zelyq does
 * not know never gets the person sent back: the problem is shown here.
 */
export function OAuthAuthorizePage() {
  const { user } = useSession();
  const search = window.location.search;
  const query = useMemo(() => Object.fromEntries(new URLSearchParams(search)), [search]);
  const [teamId, setTeamId] = useState("");
  const [leaving, setLeaving] = useState(false);
  const isFramed = framed();

  const consent = useQuery({
    queryKey: ["oauth-consent", search],
    queryFn: () => api.oauthApps.consent(search),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    enabled: !isFramed,
  });
  const answer = consent.data;
  const view: OAuthConsentView | null = answer && "view" in answer ? answer.view : null;

  // The request itself was wrong in a way the tool should hear (a scope it may not have).
  useEffect(() => {
    if (answer && "redirect" in answer) {
      setLeaving(true);
      window.location.assign(answer.redirect);
    }
  }, [answer]);
  useEffect(() => {
    if (view && !teamId) {
      setTeamId(view.teams.find((team) => team.alreadyAllowed)?.id ?? view.teams[0]?.id ?? "");
    }
  }, [view, teamId]);

  const decide = useMutation({
    mutationFn: (allow: boolean) => api.oauthApps.decide({ ...query, teamId, allow }),
    onSuccess: ({ redirect }) => {
      setLeaving(true);
      window.location.assign(redirect);
    },
  });

  if (isFramed) {
    return (
      <AuthCard title={t("Open this page on its own")}>
        <AuthError>
          {t("For your safety, Zelyq does not ask for your permission inside another website.")}
        </AuthError>
      </AuthCard>
    );
  }
  if (consent.isLoading || leaving) return <AppSkeleton variant="card" />;
  if (consent.error || !view) {
    return (
      <AuthCard
        title={t("This app cannot connect")}
        subtitle={t("Tell the app’s makers what this page says.")}
      >
        <AuthError>
          {(consent.error as Error | null)?.message ?? t("Something went wrong. Try again.")}
        </AuthError>
        <p className="mt-4 text-center text-xs">
          <Link to="/" className="text-info underline underline-offset-2 hover:no-underline">
            {t("Go to Zelyq")}
          </Link>
        </p>
      </AuthCard>
    );
  }

  const chosen = view.teams.find((team) => team.id === teamId);
  const changes = view.scopes.some((scope) => OAUTH_APP_WRITE_SCOPES.includes(scope));
  const viewerOnly = chosen?.role === "viewer" && changes;

  return (
    <AuthCard
      title={t("Connect {app} to Zelyq?", { app: view.app.name })}
      subtitle={t("Signed in as {email}", { email: user?.email ?? "" })}
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3 rounded-lg border border-border-default bg-surface p-3">
          {view.app.logoUrl ? (
            <img
              src={view.app.logoUrl}
              alt=""
              className="size-10 shrink-0 rounded-md border border-border-default object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            <span className="grid size-10 shrink-0 place-items-center rounded-md bg-accent-subtle text-base font-semibold text-accent">
              {view.app.name.slice(0, 1).toUpperCase()}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-fg">
              {view.app.name}
              {view.app.verified ? (
                <Badge tone="success">
                  <BadgeCheck size={11} strokeWidth={2} />
                  {t("Verified")}
                </Badge>
              ) : (
                <Badge tone="warning">{t("Not verified")}</Badge>
              )}
            </p>
            {view.app.description && (
              <p className="mt-0.5 text-xs text-fg-secondary">{view.app.description}</p>
            )}
            <a
              href={view.app.website}
              target="_blank"
              rel="noreferrer noopener"
              className="mt-1 inline-flex items-center gap-1 text-2xs text-info underline-offset-2 hover:underline"
            >
              {view.app.verifiedHost ?? new URL(view.app.website).host}
              <ExternalLink size={10} strokeWidth={2} />
            </a>
            <p className="mt-0.5 text-2xs text-fg-muted">
              {t("Made by the team {team}", { team: view.app.ownerTeam })}
            </p>
          </div>
        </div>

        {!view.app.verified && (
          <p className="flex items-start gap-2 rounded-md border border-warning/25 bg-warning-subtle px-2.5 py-2 text-xs text-fg">
            <ShieldAlert size={14} strokeWidth={1.75} className="mt-px shrink-0 text-warning" />
            {t(
              "Zelyq has not checked who makes this app. Connect it only if you trust the people who sent you here.",
            )}
          </p>
        )}

        <Field
          label={t("Team")}
          help={t("The app works only on this team, as you, with your role in it.")}
        >
          <NativeSelect value={teamId} onChange={(event) => setTeamId(event.target.value)}>
            {view.teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </NativeSelect>
        </Field>

        <section aria-label={t("What the app may do")}>
          <h2 className="text-xs font-medium text-fg">{t("It will be able to:")}</h2>
          <ul className="mt-2 flex flex-col gap-1.5">
            {view.scopes.map((scope) => (
              <li key={scope} className="flex items-start gap-2 text-xs text-fg-secondary">
                <span
                  aria-hidden
                  className={`mt-1 size-1.5 shrink-0 rounded-full ${OAUTH_APP_WRITE_SCOPES.includes(scope) ? "bg-warning" : "bg-success"}`}
                />
                <span>
                  {SCOPE_WORDS[scope]}
                  {OAUTH_APP_WRITE_SCOPES.includes(scope) && (
                    <span className="ml-1 text-fg-muted">{t("(changes things)")}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>

        {viewerOnly && (
          <AuthError>
            {t(
              "Your role in this team only lets you look, and this app asks to change things. Choose another team, or ask an admin for the editor role.",
            )}
          </AuthError>
        )}
        {decide.error && <AuthError>{(decide.error as Error).message}</AuthError>}

        <p className="text-2xs text-fg-muted">
          {t(
            "You will be sent back to {host}. You can disconnect the app at any time in Account → Connected apps.",
            { host: view.redirectHost },
          )}
        </p>
        <div className="flex gap-2">
          <Button
            className="flex-1"
            disabled={decide.isPending}
            onClick={() => decide.mutate(false)}
          >
            {t("Deny")}
          </Button>
          <Button
            className="flex-1"
            variant="primary"
            disabled={decide.isPending || !teamId || viewerOnly}
            onClick={() => decide.mutate(true)}
          >
            {decide.isPending ? t("Connecting…") : t("Allow")}
          </Button>
        </div>
        {chosen?.alreadyAllowed && (
          <p className="flex items-center gap-1.5 text-2xs text-fg-muted">
            <CircleAlert size={12} strokeWidth={1.75} />
            {t("You already allowed this app on this team.")}
          </p>
        )}
      </div>
    </AuthCard>
  );
}
