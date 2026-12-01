import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ConnectedApp } from "@zelyq/core";
import { BadgeCheck, Plug } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { SCOPE_SHORT } from "../lib/oauth-words";
import { Badge, Button, Chip, confirmAction, EmptyState, RelativeTime, Spinner } from "./ui";

/**
 * Outside tools people let act on their Zelyq. On the account page: one's
 * own, on every team. On a team's page: everyone's for its admins, one's own
 * for everyone else. Disconnect ends the tool's tokens at once.
 */
export function ConnectedAppsPanel(
  props: { teamId: string; canManage: boolean } | { teamId?: undefined; canManage?: undefined },
) {
  const { teamId, canManage } = props;
  const queryClient = useQueryClient();
  const key = teamId ? ["connected-apps", teamId] : ["connected-apps", "mine"];
  const [error, setError] = useState<string | null>(null);
  const list = useQuery({
    queryKey: key,
    queryFn: () =>
      teamId ? api.oauthApps.connectedForTeam(teamId) : api.oauthApps.connectedForMe(),
  });
  const end = useMutation({
    mutationFn: (id: string) =>
      teamId ? api.oauthApps.disconnectForTeam(teamId, id) : api.oauthApps.disconnectMine(id),
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ["connected-apps"] });
    },
    onError: (caught) => setError((caught as Error).message),
  });

  const disconnect = async (connection: ConnectedApp) => {
    if (
      await confirmAction({
        title: t("Disconnect {app}?", { app: connection.app.name }),
        description: t(
          "It stops working with Zelyq at once. To use it again, connect it again from the app.",
        ),
        confirmLabel: t("Disconnect"),
        danger: true,
      })
    ) {
      end.mutate(connection.id);
    }
  };

  return (
    <section className="mt-8" aria-label={t("Connected apps")}>
      <h2 className="text-xs font-medium tracking-[0.06em] text-fg-muted uppercase">
        {t("Connected apps")}
      </h2>
      <p className="mt-1 text-xs text-fg-secondary">
        {teamId
          ? canManage
            ? t(
                "Outside apps the team’s members let work on this team. Each acts as the person who connected it, within what they allowed. You can disconnect any of them.",
              )
            : t(
                "Outside apps you let work on this team. Each acts as you, within what you allowed.",
              )
          : t(
              "Outside apps you let use your Zelyq. Each acts as you, on one team, within what you allowed.",
            )}
      </p>
      {error && <p className="mt-2 text-xs text-danger">{error}</p>}
      {list.isLoading ? (
        <div className="mt-4">
          <Spinner />
        </div>
      ) : (list.data?.connections ?? []).length === 0 ? (
        <div className="mt-3">
          <EmptyState
            compact
            icon={<Plug size={18} strokeWidth={1.75} />}
            title={t("No connected apps")}
            description={t("When an app asks to connect to Zelyq and you allow it, it shows here.")}
          />
        </div>
      ) : (
        <ul className="mt-2 overflow-hidden rounded-lg border border-border-default bg-surface">
          {(list.data?.connections ?? []).map((connection) => (
            <li
              key={connection.id}
              className="flex flex-wrap items-start gap-x-3 gap-y-2 border-b border-border-default px-4 py-3 last:border-b-0"
            >
              {connection.app.logoUrl ? (
                <img
                  src={connection.app.logoUrl}
                  alt=""
                  className="size-8 shrink-0 rounded-md border border-border-default object-cover"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span className="grid size-8 shrink-0 place-items-center rounded-md bg-accent-subtle text-sm font-semibold text-accent">
                  {connection.app.name.slice(0, 1).toUpperCase()}
                </span>
              )}
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-1.5 text-sm text-fg">
                  {connection.app.name}
                  {connection.app.verified && (
                    <BadgeCheck
                      size={13}
                      strokeWidth={2}
                      className="text-success"
                      aria-label={t("Verified")}
                    />
                  )}
                </p>
                <p className="mt-0.5 text-2xs text-fg-secondary">
                  {teamId
                    ? t("Connected by {person}", {
                        person: connection.user.name || connection.user.email,
                      })
                    : t("On the team {team}", { team: connection.teamName })}
                  {" · "}
                  {t("connected {when}", {
                    when: <RelativeTime value={connection.createdAt} />,
                  })}
                  {" · "}
                  {connection.lastUsedAt
                    ? t("last used {when}", {
                        when: <RelativeTime value={connection.lastUsedAt} />,
                      })
                    : t("not used yet")}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {connection.scopes.map((scope) => (
                    <Chip key={scope}>{SCOPE_SHORT[scope] ?? scope}</Chip>
                  ))}
                  {connection.scopes.length === 0 && (
                    <Badge tone="warning">{t("Nothing allowed any more")}</Badge>
                  )}
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                disabled={end.isPending}
                onClick={() => void disconnect(connection)}
              >
                {t("Disconnect")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
