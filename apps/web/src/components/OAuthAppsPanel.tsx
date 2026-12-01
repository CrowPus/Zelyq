import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  OAUTH_APP_EVENT_TYPES,
  OAUTH_APP_SCOPES,
  type OAuthAppEvent,
  type OAuthAppScope,
  type OAuthAppSecrets,
  type OAuthAppSummary,
} from "@zelyq/core";
import { BadgeCheck, BookOpen, ChevronDown, ChevronRight, Code2, KeyRound } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { EVENT_WORDS, SCOPE_WORDS } from "../lib/oauth-words";
import {
  Badge,
  Button,
  Checkbox,
  CopyButton,
  confirmAction,
  Dialog,
  EmptyState,
  Field,
  Input,
  RelativeTime,
  SegmentedControl,
  Spinner,
  Switch,
  Textarea,
} from "./ui";

/** The form, for a new app and for changing one. */
interface Draft {
  name: string;
  description: string;
  website: string;
  logoUrl: string;
  redirectUris: string;
  scopes: OAuthAppScope[];
  kind: "server" | "native";
  eventsUrl: string;
  events: OAuthAppEvent[];
}

const EMPTY: Draft = {
  name: "",
  description: "",
  website: "https://",
  logoUrl: "",
  redirectUris: "",
  scopes: ["apps:read"],
  kind: "server",
  eventsUrl: "",
  events: [],
};

function draftOf(app: OAuthAppSummary): Draft {
  return {
    name: app.name,
    description: app.description,
    website: app.website,
    logoUrl: app.logoUrl ?? "",
    redirectUris: app.redirectUris.join("\n"),
    scopes: app.scopes.filter((scope) => scope !== "profile"),
    kind: app.confidential ? "server" : "native",
    eventsUrl: app.eventsUrl ?? "",
    events: app.events,
  };
}

function toggle<T>(list: T[], item: T, on: boolean): T[] {
  return on ? [...new Set([...list, item])] : list.filter((one) => one !== item);
}

/**
 * Outside tools this team makes, which people connect to their Zelyq with
 * OAuth (docs/oauth-apps.md). Each gets a client ID and, for a server app, a
 * secret shown once. Private to the team until its website is proven; then
 * it may be made public.
 */
export function OAuthAppsPanel({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<OAuthAppSummary | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [formError, setFormError] = useState<string | null>(null);
  const [shown, setShown] = useState<{ app: string; secrets: OAuthAppSecrets } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const apps = useQuery({
    queryKey: ["oauth-apps", teamId],
    queryFn: () => api.oauthApps.list(teamId),
    enabled: canManage,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["oauth-apps", teamId] });

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: draft.name.trim(),
        description: draft.description.trim(),
        website: draft.website.trim(),
        logoUrl: draft.logoUrl.trim() || null,
        redirectUris: draft.redirectUris
          .split(/\s+/)
          .map((line) => line.trim())
          .filter(Boolean),
        scopes: draft.scopes,
        eventsUrl: draft.eventsUrl.trim() || null,
        events: draft.events,
      };
      return editing === "new"
        ? api.oauthApps.create(teamId, { ...body, confidential: draft.kind === "server" })
        : api.oauthApps.update(teamId, (editing as OAuthAppSummary).id, body);
    },
    onSuccess: (result) => {
      void refresh();
      setEditing(null);
      setOpen(result.app.id);
      if (result.secrets.clientSecret || result.secrets.eventsSecret) {
        setShown({ app: result.app.name, secrets: result.secrets });
      }
    },
    onError: (caught) => setFormError((caught as Error).message),
  });

  if (!canManage) {
    return (
      <section className="mt-8" aria-label={t("Your apps (OAuth)")}>
        <h2 className="text-xs font-medium tracking-[0.06em] text-fg-muted uppercase">
          {t("Your apps (OAuth)")}
        </h2>
        <p className="mt-1 text-xs text-fg-secondary">
          {t("Only the team’s admins can register apps that connect to Zelyq.")}
        </p>
      </section>
    );
  }

  const start = (app: OAuthAppSummary | "new") => {
    setEditing(app);
    setDraft(app === "new" ? EMPTY : draftOf(app));
    setFormError(null);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    save.mutate();
  };

  return (
    <section className="mt-8" aria-label={t("Your apps (OAuth)")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-xs font-medium tracking-[0.06em] text-fg-muted uppercase">
            {t("Your apps (OAuth)")}
          </h2>
          <p className="mt-1 text-xs text-fg-secondary">
            {t(
              "Make your own tool work with Zelyq. People press Connect in your tool, say yes on Zelyq’s page, and your tool can use Zelyq’s API as them, on the team they choose, within what they allowed.",
            )}
          </p>
          <Link
            to="/docs/api"
            className="mt-1 inline-flex items-center gap-1 text-xs text-info underline-offset-2 hover:underline"
          >
            <BookOpen size={12} strokeWidth={1.75} />
            {t("Read the developer guide")}
          </Link>
        </div>
        <Button size="sm" variant="primary" onClick={() => start("new")}>
          {t("Register an app")}
        </Button>
      </div>

      {apps.isLoading ? (
        <div className="mt-4">
          <Spinner />
        </div>
      ) : (apps.data?.apps ?? []).length === 0 ? (
        <div className="mt-3">
          <EmptyState
            compact
            icon={<Code2 size={18} strokeWidth={1.75} />}
            title={t("No apps yet")}
            description={t(
              "Register one to get a client ID and secret for your tool’s “Connect with Zelyq” button.",
            )}
          />
        </div>
      ) : (
        <ul className="mt-3 flex flex-col gap-2">
          {(apps.data?.apps ?? []).map((app) => (
            <AppCard
              key={app.id}
              teamId={teamId}
              app={app}
              open={open === app.id}
              onToggle={() => setOpen(open === app.id ? null : app.id)}
              onEdit={() => start(app)}
              onSecrets={(secrets) => setShown({ app: app.name, secrets })}
              onChanged={() => void refresh()}
            />
          ))}
        </ul>
      )}

      <Dialog
        open={editing !== null}
        onOpenChange={(next) => !next && setEditing(null)}
        title={editing === "new" ? t("Register an app") : t("Change the app")}
        size="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)}>
              {t("Cancel")}
            </Button>
            <Button variant="primary" type="submit" form="oauth-app-form" disabled={save.isPending}>
              {save.isPending ? t("Saving…") : editing === "new" ? t("Register") : t("Save")}
            </Button>
          </>
        }
      >
        <form id="oauth-app-form" className="flex flex-col gap-4" onSubmit={submit}>
          <div className="grid gap-4 md:grid-cols-2">
            <Field label={t("Name")} required>
              <Input
                value={draft.name}
                maxLength={60}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </Field>
            <Field
              label={t("Website")}
              required
              help={t("Proving you own it lets the app be public.")}
            >
              <Input
                value={draft.website}
                onChange={(event) => setDraft({ ...draft, website: event.target.value })}
              />
            </Field>
          </div>
          <Field label={t("Description")} optional>
            <Textarea
              rows={2}
              maxLength={300}
              value={draft.description}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            />
          </Field>
          <Field label={t("Logo address")} optional help={t("An https image, square.")}>
            <Input
              value={draft.logoUrl}
              placeholder="https://"
              onChange={(event) => setDraft({ ...draft, logoUrl: event.target.value })}
            />
          </Field>
          <Field
            label={t("Return addresses")}
            required
            help={t(
              "Where Zelyq sends people back, one per line, matched exactly: https, http://localhost for a desktop tool, or com.example.app:/callback for a phone app.",
            )}
          >
            <Textarea
              rows={3}
              value={draft.redirectUris}
              placeholder="https://your.app/callback"
              onChange={(event) => setDraft({ ...draft, redirectUris: event.target.value })}
            />
          </Field>
          {editing === "new" && (
            <div className="flex flex-col gap-1.5">
              <SegmentedControl
                label={t("Kind")}
                value={draft.kind}
                onValueChange={(kind) => setDraft({ ...draft, kind })}
                options={[
                  { value: "server", label: t("Server app") },
                  { value: "native", label: t("Phone or desktop app") },
                ]}
              />
              <p className="text-2xs text-fg-muted">
                {draft.kind === "server"
                  ? t("Gets a client secret, kept on your server.")
                  : t("Cannot keep a secret, so it gets none and must use PKCE.")}
              </p>
            </div>
          )}
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-xs font-medium text-fg">{t("What it may ask for")}</legend>
            <p className="flex items-center gap-2 text-xs text-fg-muted">
              <Checkbox checked onCheckedChange={() => undefined} disabled />
              {SCOPE_WORDS.profile} {t("(always)")}
            </p>
            {OAUTH_APP_SCOPES.filter((scope) => scope !== "profile").map((scope) => (
              <label key={scope} className="flex items-center gap-2 text-xs text-fg">
                <Checkbox
                  checked={draft.scopes.includes(scope)}
                  onCheckedChange={(on) =>
                    setDraft({ ...draft, scopes: toggle(draft.scopes, scope, on) })
                  }
                />
                <span>
                  {SCOPE_WORDS[scope]} <code className="text-2xs text-fg-muted">{scope}</code>
                </span>
              </label>
            ))}
          </fieldset>
          <Field
            label={t("Events address")}
            optional
            help={t("Zelyq sends what happens here, signed, so your tool need not keep asking.")}
          >
            <Input
              value={draft.eventsUrl}
              placeholder="https://your.app/zelyq-events"
              onChange={(event) => setDraft({ ...draft, eventsUrl: event.target.value })}
            />
          </Field>
          {draft.eventsUrl.trim() && (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-xs font-medium text-fg">{t("Events to send")}</legend>
              {OAUTH_APP_EVENT_TYPES.map((type) => (
                <label key={type} className="flex items-center gap-2 text-xs text-fg">
                  <Checkbox
                    checked={draft.events.includes(type)}
                    onCheckedChange={(on) =>
                      setDraft({ ...draft, events: toggle(draft.events, type, on) })
                    }
                  />
                  <span>
                    {EVENT_WORDS[type]} <code className="text-2xs text-fg-muted">{type}</code>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {formError && <p className="text-xs text-danger">{formError}</p>}
        </form>
      </Dialog>

      <Dialog
        open={shown !== null}
        onOpenChange={(next) => !next && setShown(null)}
        title={t("Copy it now")}
        description={t(
          "Zelyq keeps only a fingerprint: this is the only time {app}’s secret is shown. Keep it on your server, never in a web page or a phone app.",
          { app: shown?.app ?? "" },
        )}
        footer={
          <Button variant="primary" onClick={() => setShown(null)}>
            {t("I have copied it")}
          </Button>
        }
      >
        <div className="flex flex-col gap-3">
          {shown?.secrets.clientSecret && (
            <SecretRow label={t("Client secret")} value={shown.secrets.clientSecret} />
          )}
          {shown?.secrets.eventsSecret && (
            <SecretRow label={t("Events secret")} value={shown.secrets.eventsSecret} />
          )}
        </div>
      </Dialog>
    </section>
  );
}

function SecretRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs font-medium text-fg">{label}</p>
      <div className="mt-1 flex items-center gap-2 rounded-md border border-border-default bg-canvas px-2.5 py-1.5">
        <code className="min-w-0 flex-1 truncate text-xs text-fg">{value}</code>
        <CopyButton value={value} label={t("Copy")} />
      </div>
    </div>
  );
}

function AppCard({
  teamId,
  app,
  open,
  onToggle,
  onEdit,
  onSecrets,
  onChanged,
}: {
  teamId: string;
  app: OAuthAppSummary;
  open: boolean;
  onToggle(): void;
  onEdit(): void;
  onSecrets(secrets: OAuthAppSecrets): void;
  onChanged(): void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fail = (caught: unknown) => {
    setNotice(null);
    setError((caught as Error).message);
  };
  const done = (message?: string) => {
    setError(null);
    setNotice(message ?? null);
    onChanged();
  };
  const deliveries = useQuery({
    queryKey: ["oauth-app-deliveries", app.id],
    queryFn: () => api.oauthApps.deliveries(teamId, app.id),
    enabled: open && Boolean(app.eventsUrl),
  });
  const verify = useMutation({
    mutationFn: () => api.oauthApps.verify(teamId, app.id),
    onSuccess: () => done(t("The website is proven. You can make the app public now.")),
    onError: fail,
  });
  const visibility = useMutation({
    mutationFn: (value: "private" | "public") => api.oauthApps.setVisibility(teamId, app.id, value),
    onSuccess: () => done(),
    onError: fail,
  });
  const secret = useMutation({
    mutationFn: () => api.oauthApps.newSecret(teamId, app.id),
    onSuccess: (result) => {
      done();
      onSecrets(result.secrets);
    },
    onError: fail,
  });
  const eventsSecret = useMutation({
    mutationFn: () => api.oauthApps.newEventsSecret(teamId, app.id),
    onSuccess: (result) => {
      done();
      onSecrets(result.secrets);
    },
    onError: fail,
  });
  const test = useMutation({
    mutationFn: () => api.oauthApps.sendTest(teamId, app.id),
    onSuccess: () => {
      done(t("A test event was sent. Its result is in the list below."));
      void deliveries.refetch();
    },
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: () => api.oauthApps.remove(teamId, app.id),
    onSuccess: () => done(),
    onError: fail,
  });
  const proven = app.verifiedHost !== null && app.verifiedHost === new URL(app.website).hostname;

  return (
    <li className="overflow-hidden rounded-lg border border-border-default bg-surface">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={open}
          aria-label={open ? t("Hide details") : t("Show details")}
          onClick={onToggle}
        >
          {open ? (
            <ChevronDown size={14} strokeWidth={1.75} />
          ) : (
            <ChevronRight size={14} strokeWidth={1.75} />
          )}
        </Button>
        {app.logoUrl ? (
          <img
            src={app.logoUrl}
            alt=""
            className="size-8 shrink-0 rounded-md border border-border-default object-cover"
            referrerPolicy="no-referrer"
          />
        ) : (
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-accent-subtle text-sm font-semibold text-accent">
            {app.name.slice(0, 1).toUpperCase()}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-1.5 text-sm text-fg">
            {app.name}
            {app.visibility === "public" ? (
              <Badge tone="success">{t("Public")}</Badge>
            ) : (
              <Badge tone="neutral">{t("Private")}</Badge>
            )}
            {proven && (
              <Badge tone="info">
                <BadgeCheck size={11} strokeWidth={2} />
                {t("Verified")}
              </Badge>
            )}
          </p>
          <p className="mt-0.5 text-2xs text-fg-secondary">
            {t("{count} connected", { count: app.connections })}
            {" · "}
            {app.confidential ? t("Server app") : t("Phone or desktop app")}
          </p>
        </div>
        <span className="flex shrink-0 gap-1.5">
          <Button size="sm" onClick={onEdit}>
            {t("Change")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={remove.isPending}
            onClick={async () => {
              if (
                await confirmAction({
                  title: t("Delete {app}?", { app: app.name }),
                  description: t(
                    "Everyone who connected it is disconnected at once, and its client ID stops working.",
                  ),
                  confirmLabel: t("Delete app"),
                  danger: true,
                  typeToConfirm: app.name,
                })
              )
                remove.mutate();
            }}
          >
            {t("Delete")}
          </Button>
        </span>
      </div>

      {open && (
        <div className="flex flex-col gap-5 border-t border-border-default px-4 py-4">
          {error && <p className="text-xs text-danger">{error}</p>}
          {notice && <p className="text-xs text-success">{notice}</p>}

          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <p className="text-xs font-medium text-fg">{t("Client ID")}</p>
              <div className="mt-1 flex items-center gap-2 rounded-md border border-border-default bg-canvas px-2.5 py-1.5">
                <code className="min-w-0 flex-1 truncate text-xs text-fg">{app.clientId}</code>
                <CopyButton value={app.clientId} label={t("Copy")} />
              </div>
            </div>
            <div>
              <p className="text-xs font-medium text-fg">{t("Client secret")}</p>
              <div className="mt-1 flex items-center gap-2">
                {app.confidential ? (
                  <>
                    <code className="min-w-0 flex-1 truncate rounded-md border border-border-default bg-canvas px-2.5 py-1.5 text-xs text-fg-muted">
                      {`zlq_secret_…${app.secretHint ?? ""}`}
                    </code>
                    <Button
                      size="sm"
                      disabled={secret.isPending}
                      onClick={async () => {
                        if (
                          await confirmAction({
                            title: t("Make a new secret?"),
                            description: t(
                              "The current one stops working at once. Put the new one on your server straight away.",
                            ),
                            confirmLabel: t("New secret"),
                            danger: true,
                          })
                        )
                          secret.mutate();
                      }}
                    >
                      <KeyRound size={12} strokeWidth={1.75} />
                      {t("New secret")}
                    </Button>
                  </>
                ) : (
                  <span className="text-xs text-fg-muted">
                    {t("None: this app signs in with PKCE.")}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div>
            <p className="text-xs font-medium text-fg">{t("Return addresses")}</p>
            <ul className="mt-1 flex flex-col gap-0.5">
              {app.redirectUris.map((uri) => (
                <li key={uri}>
                  <code className="text-xs text-fg-secondary">{uri}</code>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs font-medium text-fg">{t("May ask for")}</p>
            <p className="mt-1 text-xs text-fg-secondary">
              <code>{app.scopes.join(" ")}</code>
            </p>
          </div>

          <div className="rounded-md border border-border-default bg-canvas p-3">
            <p className="text-xs font-medium text-fg">{t("Public or private")}</p>
            <p className="mt-1 text-xs text-fg-secondary">
              {app.visibility === "public"
                ? t("Anyone with a Zelyq account here can connect it to their own team.")
                : t(
                    "Only this team’s members can connect it, and only to this team. To let anyone connect it, prove you own {host}.",
                    { host: new URL(app.website).hostname },
                  )}
            </p>
            {!proven && (
              <div className="mt-3 flex flex-col gap-2">
                <p className="text-xs text-fg">
                  {t("Add this TXT record at your DNS provider, then check it:")}
                </p>
                <div className="grid gap-2 md:grid-cols-[auto_1fr] md:items-center">
                  <span className="text-2xs text-fg-muted">{t("Name")}</span>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate text-xs text-fg">
                      {app.verifyHost}
                    </code>
                    <CopyButton value={app.verifyHost} label={t("Copy")} />
                  </div>
                  <span className="text-2xs text-fg-muted">{t("Value")}</span>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate text-xs text-fg">
                      {app.verifyRecord}
                    </code>
                    <CopyButton value={app.verifyRecord} label={t("Copy")} />
                  </div>
                </div>
                <div>
                  <Button size="sm" disabled={verify.isPending} onClick={() => verify.mutate()}>
                    {verify.isPending ? t("Checking…") : t("Check the record")}
                  </Button>
                </div>
              </div>
            )}
            <div className="mt-3 flex items-center gap-2">
              <Switch
                checked={app.visibility === "public"}
                disabled={!proven || visibility.isPending}
                label={t("Public")}
                onCheckedChange={async (on) => {
                  if (
                    !on &&
                    !(await confirmAction({
                      title: t("Make {app} private?", { app: app.name }),
                      description: t("Everyone on other teams who connected it is disconnected."),
                      confirmLabel: t("Make private"),
                      danger: true,
                    }))
                  )
                    return;
                  visibility.mutate(on ? "public" : "private");
                }}
              />
              <span className="text-xs text-fg">{t("Public")}</span>
              {proven && app.verifiedAt && (
                <span className="text-2xs text-fg-muted">
                  {t("Website proven {when}", { when: <RelativeTime value={app.verifiedAt} /> })}
                </span>
              )}
            </div>
          </div>

          <div>
            <p className="text-xs font-medium text-fg">{t("Events")}</p>
            {app.eventsUrl ? (
              <>
                <p className="mt-1 text-xs text-fg-secondary">
                  {t("Sent to {address}:", { address: <code>{app.eventsUrl}</code> })}{" "}
                  {app.events.length
                    ? app.events.map((type) => EVENT_WORDS[type]).join(", ")
                    : t("none chosen yet")}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button size="sm" disabled={test.isPending} onClick={() => test.mutate()}>
                    {t("Send a test event")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={eventsSecret.isPending}
                    onClick={async () => {
                      if (
                        await confirmAction({
                          title: t("Make a new events secret?"),
                          description: t(
                            "Events are signed with the new one at once. Update your tool’s check straight away.",
                          ),
                          confirmLabel: t("New secret"),
                          danger: true,
                        })
                      )
                        eventsSecret.mutate();
                    }}
                  >
                    {t("New events secret")}
                  </Button>
                </div>
                {(deliveries.data?.deliveries ?? []).length > 0 && (
                  <ul className="mt-3 overflow-hidden rounded-md border border-border-default">
                    {(deliveries.data?.deliveries ?? []).slice(0, 10).map((delivery) => (
                      <li
                        key={delivery.id}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-default px-3 py-1.5 text-2xs last:border-b-0"
                      >
                        <Badge
                          tone={
                            delivery.status === "delivered"
                              ? "success"
                              : delivery.status === "failed"
                                ? "danger"
                                : "warning"
                          }
                        >
                          {delivery.status === "delivered"
                            ? t("Delivered")
                            : delivery.status === "failed"
                              ? t("Gave up")
                              : t("Trying again")}
                        </Badge>
                        <code className="text-fg">{delivery.type}</code>
                        <RelativeTime value={delivery.createdAt} className="text-fg-muted" />
                        {delivery.lastError && (
                          <span className="min-w-0 flex-1 truncate text-danger">
                            {delivery.lastError}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <p className="mt-1 text-xs text-fg-secondary">
                {t("No events address. Add one with Change to be told when things happen.")}
              </p>
            )}
          </div>

          <p className="text-2xs text-fg-muted">
            {t("Registered {when}", { when: <RelativeTime value={app.createdAt} /> })}
          </p>
        </div>
      )}
    </li>
  );
}
