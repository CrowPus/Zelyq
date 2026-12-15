import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  APPLE_CATEGORIES,
  LISTING_LIMITS,
  roleAtLeast,
  type ShotSpec,
  STORE_IDS,
  STORE_NAMES,
  type StoreId,
  type StoreKit,
  type StoreKitPatch,
  type StoreListing,
  type StorePageView,
  type StoreReadiness,
  shotSpecsFor,
} from "@zelyq/core";
import {
  Bot,
  CheckCircle2,
  Circle,
  Download,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  User,
  Wrench,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useActiveTeam } from "../../hooks/useActiveTeam";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";
import { useTeamPaths } from "../../lib/routes";
import {
  Badge,
  Button,
  buttonClass,
  Card,
  Dialog,
  ErrorState,
  Field,
  IconButton,
  InlineAlert,
  Input,
  RelativeTime,
  SegmentedControl,
  Select,
  Skeleton,
  Switch,
  Textarea,
  toast,
} from "../ui";

/**
 * The Store page: a mobile app on the App Store and Google Play. People see
 * where each store has it, what is left and who does it, write or correct the
 * listing, look at the screenshots, and give the one approval that lets Ops
 * send anything to a store. The keys only a person can give go in here too.
 */
export function StorePanel({ projectId, teamId }: { projectId: string; teamId: string }) {
  const { team } = useActiveTeam();
  const canEdit = team ? roleAtLeast(team.role, "editor") : false;
  const isAdmin = team ? roleAtLeast(team.role, "admin") : false;
  const queryClient = useQueryClient();
  const [withStatus, setWithStatus] = useState(false);
  const page = useQuery({
    queryKey: ["store", projectId, withStatus],
    queryFn: () => api.store.get(projectId, withStatus),
  });
  const keep = (view: StorePageView) => {
    queryClient.setQueryData(["store", projectId, false], view);
    queryClient.setQueryData(["store", projectId, true], (old: StorePageView | undefined) =>
      old ? { ...view, status: old.status } : view,
    );
  };

  if (page.isLoading) {
    return (
      <div className="grid gap-4">
        <Skeleton className="h-8 w-1/3" />
        <Skeleton className="h-40" />
        <Skeleton className="h-64" />
      </div>
    );
  }
  if (page.isError || !page.data) {
    return (
      <ErrorState
        title={t("The store page could not be opened")}
        error={page.error}
        onRetry={() => page.refetch()}
      />
    );
  }
  const view = page.data;
  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">{t("App Store and Google Play")}</h1>
          <p className="mt-1 max-w-2xl text-sm text-fg-secondary">
            {t(
              "Ops writes the listing, draws the screenshots, builds, uploads and submits. Nothing goes to a store before you approve it here, and sending for review is asked on its own.",
            )}
          </p>
        </div>
        <AskOps teamId={teamId} app={view.app} canEdit={canEdit} />
      </header>
      <StatusCards
        view={view}
        loading={page.isFetching && withStatus}
        onCheck={() => (withStatus ? page.refetch() : setWithStatus(true))}
        projectId={projectId}
      />
      <Readiness readiness={view.readiness} />
      {isAdmin && <Keys projectId={projectId} view={view} onSaved={keep} />}
      <Approval projectId={projectId} view={view} canEdit={canEdit} onSaved={keep} />
      <DemoAccount
        projectId={projectId}
        view={view}
        canEdit={canEdit}
        isAdmin={isAdmin}
        onSaved={keep}
      />
      <Screenshots projectId={projectId} kit={view.kit} canEdit={canEdit} onSaved={keep} />
      <AppleApp projectId={projectId} kit={view.kit} canEdit={canEdit} onSaved={keep} />
      <Details projectId={projectId} kit={view.kit} canEdit={canEdit} onSaved={keep} />
      <Listing projectId={projectId} kit={view.kit} canEdit={canEdit} onSaved={keep} />
    </div>
  );
}

// ------------------------------------------------------------------ Ops

function AskOps({ teamId, app, canEdit }: { teamId: string; app: string; canEdit: boolean }) {
  const navigate = useNavigate();
  const p = useTeamPaths();
  const ask = useMutation({
    mutationFn: () =>
      api.ops.talk(teamId, {
        text: t("Put {app} on the App Store and Google Play.", { app }),
      }),
    onSuccess: () => navigate(p.ops),
    onError: (error) => toast.error((error as Error).message),
  });
  if (!canEdit) return null;
  return (
    <Button
      variant="primary"
      icon={<Bot size={14} />}
      loading={ask.isPending}
      onClick={() => ask.mutate()}
    >
      {t("Ask Ops to do it")}
    </Button>
  );
}

// ------------------------------------------------------------------ where it stands

function StatusCards({
  view,
  loading,
  onCheck,
  projectId,
}: {
  view: StorePageView;
  loading: boolean;
  onCheck: () => void;
  projectId: string;
}) {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {STORE_IDS.map((store) => {
        const status = view.status.find((row) => row.store === store);
        const build = view.kit.builds[store];
        return (
          <Card
            key={store}
            title={STORE_NAMES[store]}
            actions={
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw size={13} />}
                loading={loading}
                onClick={onCheck}
              >
                {status ? t("Check again") : t("Ask the store")}
              </Button>
            }
          >
            <div className="grid gap-2 text-sm">
              {status ? (
                <>
                  <div className="flex items-center gap-2">
                    <Badge tone={toneOf(status.raw, status.error)}>
                      {status.error ? t("Could not ask") : status.state}
                    </Badge>
                    {status.version && (
                      <span className="text-fg-secondary">
                        {t("Version {version}", { version: status.version })}
                      </span>
                    )}
                  </div>
                  {status.error && <p className="text-xs text-danger">{status.error}</p>}
                  {status.testing && (
                    <p className="text-xs text-fg-secondary">
                      {t("Testing: build {build}, {state}", {
                        build: status.testing.build ?? "?",
                        state: status.testing.state,
                      })}
                    </p>
                  )}
                  {status.todo.length > 0 && (
                    <ul className="grid gap-1 text-xs">
                      {status.todo.map((line) => (
                        <li key={line} className="flex gap-1.5">
                          <User size={12} className="mt-0.5 shrink-0 text-warning" />
                          <span>{line}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <p className="text-xs text-fg-secondary">
                  {t("Not asked yet: the stores are asked when you press the button.")}
                </p>
              )}
              {build && (
                <p className="text-xs text-fg-muted">
                  {t("Last built: {version} ({build})", {
                    version: build.version,
                    build: String(build.build),
                  })}{" "}
                  <RelativeTime value={build.at} />
                </p>
              )}
              {store === "googleplay" && build?.runId && (
                <a
                  href={api.store.androidBundleUrl(projectId)}
                  className={buttonClass("secondary", "sm")}
                >
                  <Download size={13} /> {t("Download the .aab (for the first upload by hand)")}
                </a>
              )}
            </div>
          </Card>
        );
      })}
    </div>
  );
}

function toneOf(raw: string | null, error: string | null) {
  if (error) return "danger" as const;
  if (!raw) return "neutral" as const;
  if (/REJECTED|INVALID|halted/i.test(raw)) return "danger" as const;
  if (/READY_FOR_SALE|READY_FOR_DISTRIBUTION|completed/i.test(raw)) return "success" as const;
  if (/REVIEW|PENDING|inProgress|PROCESSING/i.test(raw)) return "info" as const;
  return "neutral" as const;
}

// ------------------------------------------------------------------ readiness

const WHO = {
  ops: { icon: Wrench, label: () => t("Ops") },
  person: { icon: User, label: () => t("You") },
  agent: { icon: Bot, label: () => t("The app’s agent") },
} as const;

function Readiness({ readiness }: { readiness: StoreReadiness[] }) {
  return (
    <Card
      title={t("Ready for the stores?")}
      description={t("What each store needs, and who does each part.")}
    >
      <div className="grid gap-4 md:grid-cols-2">
        {readiness.map((store) => (
          <div key={store.store} className="grid content-start gap-2">
            <div className="flex items-center gap-2 text-sm font-medium">
              {STORE_NAMES[store.store]}
              <Badge tone={store.ready ? "success" : "warning"}>
                {store.ready ? t("Ready") : t("Not yet")}
              </Badge>
            </div>
            <ul className="grid gap-1.5">
              {store.checks.map((check) => {
                const who = WHO[check.who];
                return (
                  <li key={check.id} className="grid grid-cols-[16px_1fr] gap-2 text-sm">
                    {check.ok ? (
                      <CheckCircle2 size={15} className="mt-0.5 text-success" />
                    ) : (
                      <Circle size={15} className="mt-0.5 text-fg-muted" />
                    )}
                    <span>
                      <span className={check.ok ? "text-fg-secondary" : ""}>{check.words}</span>
                      {!check.ok && check.fix && (
                        <span className="mt-0.5 flex items-start gap-1 text-xs text-fg-secondary">
                          <who.icon size={12} className="mt-0.5 shrink-0" />
                          <span>
                            <strong className="font-medium">{who.label()}:</strong> {check.fix}
                          </span>
                        </span>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ keys

function Keys({
  projectId,
  view,
  onSaved,
}: {
  projectId: string;
  view: StorePageView;
  onSaved: (view: StorePageView) => void;
}) {
  const [keyId, setKeyId] = useState(view.kit.app.appleKeyId ?? "");
  const [issuerId, setIssuerId] = useState(view.kit.app.appleIssuerId ?? "");
  const [privateKey, setPrivateKey] = useState("");
  const [playJson, setPlayJson] = useState("");
  const [fingerprints, setFingerprints] = useState<{ sha1: string; sha256: string } | null>(null);
  const has = (id: string) =>
    view.readiness.some((store) => store.checks.some((check) => check.id === id && check.ok));

  const apple = useMutation({
    mutationFn: () => api.store.appleKey(projectId, { keyId, issuerId, privateKey }),
    onSuccess: (next) => {
      setPrivateKey("");
      onSaved(next);
      toast.success(t("Apple accepted the key. It is kept in the team’s Vault."));
    },
    onError: (error) => toast.error((error as Error).message),
  });
  const play = useMutation({
    mutationFn: () => api.store.playAccount(projectId, playJson),
    onSuccess: (next) => {
      setPlayJson("");
      onSaved(next);
      toast.success(t("Google accepted the service account. It is kept in the team’s Vault."));
    },
    onError: (error) => toast.error((error as Error).message),
  });
  const upload = useMutation({
    mutationFn: () => api.store.uploadKey(projectId),
    onSuccess: (made) => {
      setFingerprints(made);
      toast.success(t("The Android upload key is made and kept in the team’s Vault."));
    },
    onError: (error) => toast.error((error as Error).message),
  });

  const readFile = (file: File | undefined, into: (text: string) => void) => {
    if (file) void file.text().then(into);
  };

  return (
    <Card
      title={t("Store keys")}
      description={t(
        "Only a person can make these, in Apple’s and Google’s own consoles. Each is checked with the store before it is kept, and kept only in the team’s Vault: Ops sees their names, never the values.",
      )}
    >
      <div className="grid gap-6 md:grid-cols-2">
        <div className="grid content-start gap-3">
          <h4 className="flex items-center gap-2 text-sm font-medium">
            <KeyRound size={14} /> {t("App Store Connect API key")}
            {has("apple-key") && <Badge tone="success">{t("Added")}</Badge>}
          </h4>
          <p className="text-xs text-fg-secondary">
            {t(
              "App Store Connect → Users and Access → Integrations → App Store Connect API: generate a key with the Admin role and download the .p8 file.",
            )}
          </p>
          <Field label={t("Key id")}>
            <Input
              value={keyId}
              onChange={(e) => setKeyId(e.target.value.trim())}
              placeholder="ABC123DEF4"
            />
          </Field>
          <Field label={t("Issuer id")}>
            <Input value={issuerId} onChange={(e) => setIssuerId(e.target.value.trim())} />
          </Field>
          <Field label={t("The .p8 file")}>
            <Input
              type="file"
              accept=".p8"
              onChange={(e) => readFile(e.target.files?.[0], setPrivateKey)}
            />
          </Field>
          <Button
            variant="primary"
            disabled={!keyId || !issuerId || !privateKey}
            loading={apple.isPending}
            onClick={() => apple.mutate()}
          >
            {t("Check and keep")}
          </Button>
        </div>
        <div className="grid content-start gap-3">
          <h4 className="flex items-center gap-2 text-sm font-medium">
            <KeyRound size={14} /> {t("Google Play service account")}
            {has("play-account") && <Badge tone="success">{t("Added")}</Badge>}
          </h4>
          <p className="text-xs text-fg-secondary">
            {t(
              "Google Cloud: create a service account and a JSON key, turn on the Google Play Android Developer API; then Play Console → Users and permissions → invite its email with release rights.",
            )}
          </p>
          <Field label={t("The JSON key file")}>
            <Input
              type="file"
              accept=".json,application/json"
              onChange={(e) => readFile(e.target.files?.[0], setPlayJson)}
            />
          </Field>
          <Button
            variant="primary"
            disabled={!playJson}
            loading={play.isPending}
            onClick={() => play.mutate()}
          >
            {t("Check and keep")}
          </Button>
          <h4 className="mt-3 flex items-center gap-2 text-sm font-medium">
            <ShieldCheck size={14} /> {t("Android upload key")}
            {has("upload-key") && <Badge tone="success">{t("Added")}</Badge>}
          </h4>
          <p className="text-xs text-fg-secondary">
            {t(
              "Signs every Android build. Zelyq makes it once and keeps it in Vault; Google Play then knows the app by it. Google keeps the key that signs the app for people (Play App Signing).",
            )}
          </p>
          {!has("upload-key") && (
            <Button loading={upload.isPending} onClick={() => upload.mutate()}>
              {t("Make an upload key")}
            </Button>
          )}
          {fingerprints && (
            <InlineAlert tone="success" title={t("Upload key made")}>
              <span className="block break-all font-mono text-xs">
                SHA-256 {fingerprints.sha256}
              </span>
            </InlineAlert>
          )}
        </div>
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ approval

function Approval({
  projectId,
  view,
  canEdit,
  onSaved,
}: {
  projectId: string;
  view: StorePageView;
  canEdit: boolean;
  onSaved: (view: StorePageView) => void;
}) {
  const approve = useMutation({
    mutationFn: () => api.store.approve(projectId, [...STORE_IDS]),
    onSuccess: (next) => {
      onSaved(next);
      toast.success(t("Approved. Ops may now send this listing and these screenshots."));
    },
    onError: (error) => toast.error((error as Error).message),
  });
  const withdraw = useMutation({
    mutationFn: () => api.store.unapprove(projectId),
    onSuccess: onSaved,
  });
  const problems = view.problems;
  return (
    <Card
      title={t("Approve what goes to the stores")}
      description={t(
        "You approve the listing, the screenshots and the details exactly as they are now. Any change afterwards asks for a new approval.",
      )}
    >
      <div className="grid gap-3">
        {view.approvedNow && view.kit.approved ? (
          <InlineAlert
            tone="success"
            title={t("Approved")}
            action={
              canEdit ? (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={withdraw.isPending}
                  onClick={() => withdraw.mutate()}
                >
                  {t("Withdraw")}
                </Button>
              ) : undefined
            }
          >
            <RelativeTime value={view.kit.approved.at} />
          </InlineAlert>
        ) : problems.length > 0 ? (
          <InlineAlert
            tone="warning"
            title={t("{count} things to finish first", { count: problems.length })}
          >
            <ul className="mt-1 grid gap-0.5 text-xs">
              {problems.slice(0, 12).map((problem) => (
                <li key={`${problem.store}-${problem.where}-${problem.message}`}>
                  <span className="text-fg-secondary">
                    {problem.store === "both" ? t("Both") : STORE_NAMES[problem.store]} ·{" "}
                    {problem.where}:
                  </span>{" "}
                  {problem.message}
                </li>
              ))}
              {problems.length > 12 && (
                <li>{t("…and {count} more", { count: problems.length - 12 })}</li>
              )}
            </ul>
          </InlineAlert>
        ) : (
          <InlineAlert tone="info" title={t("Ready for your approval")}>
            {t("Look at the screenshots and the listing below, then approve.")}
          </InlineAlert>
        )}
        {canEdit && !view.approvedNow && (
          <div>
            <Button
              variant="primary"
              icon={<CheckCircle2 size={14} />}
              disabled={problems.length > 0}
              loading={approve.isPending}
              onClick={() => approve.mutate()}
            >
              {t("Approve for the stores")}
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ screenshots

function Screenshots({
  projectId,
  kit,
  canEdit,
  onSaved,
}: {
  projectId: string;
  kit: StoreKit;
  canEdit: boolean;
  onSaved: (view: StorePageView) => void;
}) {
  const locales = localesOf(kit);
  const [locale, setLocale] = useState(locales[0] ?? "en-US");
  const [adding, setAdding] = useState<ShotSpec | null>(null);
  // Every set the stores need for this app, drawn or not: each takes the person's own too.
  const sets = STORE_IDS.flatMap((store) => shotSpecsFor(store, kit.app.tablet));
  const remove = useMutation({
    mutationFn: (shot: { set: string; file: string }) =>
      api.store.removeShot(projectId, shot.set, locale, shot.file),
    onSuccess: (next) => {
      onSaved(next);
      toast.success(t("Removed"));
    },
    onError: (error) => toast.error((error as Error).message),
  });
  const who = useMutation({
    mutationFn: (shotsBy: "ops" | "person") => api.store.patch(projectId, { shotsBy }),
    onSuccess: (next) => onSaved(next),
    onError: (error) => toast.error((error as Error).message),
  });
  const opsDraws = kit.shotsBy === "ops";
  return (
    <Card
      title={t("Screenshots")}
      description={
        opsDraws
          ? t(
              "Ops draws them from the app’s own screens, at each store’s exact sizes. Or add your own: a set with yours is used as it is, and Ops never draws in it.",
            )
          : t("You bring your own: add them to each set below. Ops does not draw any for this app.")
      }
      actions={
        locales.length > 1 ? (
          <SegmentedControl
            size="sm"
            label={t("Language")}
            value={locale}
            onValueChange={setLocale}
            options={locales.map((value) => ({ value, label: value }))}
          />
        ) : undefined
      }
    >
      <div className="mb-5">
        <SegmentedControl
          label={t("Who makes the screenshots")}
          value={kit.shotsBy}
          onValueChange={(value) => canEdit && who.mutate(value as "ops" | "person")}
          options={[
            { value: "ops", label: t("Ops draws them") },
            { value: "person", label: t("I bring my own") },
          ]}
        />
      </div>
      {opsDraws && kit.shotProblems.length > 0 && (
        <div className="mb-4">
          <InlineAlert
            tone="warning"
            title={t("These screenshots are not ready: {count} thing(s) looked wrong", {
              count: kit.shotProblems.length,
            })}
          >
            <ul className="list-disc space-y-1 pl-4 text-xs">
              {kit.shotProblems.slice(0, 8).map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          </InlineAlert>
        </div>
      )}
      <div className="grid gap-6">
        {sets.map((spec) => {
          const shots = kit.shots[spec.id]?.[locale] ?? [];
          return (
            <div key={spec.id} className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-medium">
                  {spec.label}{" "}
                  <span className="text-xs font-normal text-fg-muted">
                    {spec.width}×{spec.height} ·{" "}
                    {t("{count} of {max}", { count: shots.length, max: spec.max })}
                  </span>
                </div>
                {canEdit && (
                  <Button
                    size="sm"
                    icon={<Upload size={14} />}
                    disabled={shots.filter((shot) => shot.own).length >= spec.max}
                    onClick={() => setAdding(spec)}
                  >
                    {t("Add your own")}
                  </Button>
                )}
              </div>
              {shots.length === 0 ? (
                <p className="text-xs text-fg-muted">
                  {opsDraws
                    ? t("None yet. Ask Ops to draw them, or add your own.")
                    : t("None yet: add yours.")}
                </p>
              ) : (
                <div className="flex gap-3 overflow-x-auto pb-2">
                  {shots.map((shot) => (
                    <div key={shot.file} className="relative shrink-0">
                      <a
                        href={api.store.shotUrl(projectId, spec.id, locale, shot.file)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <img
                          src={`${api.store.shotUrl(projectId, spec.id, locale, shot.file)}?v=${shot.sha256.slice(0, 8)}`}
                          alt={shot.own ? t("Your screenshot") : shot.screenId}
                          loading="lazy"
                          className={`rounded-md border border-border-default ${spec.kind === "feature" ? "h-32" : "h-72"}`}
                        />
                      </a>
                      {shot.own && (
                        <span className="absolute top-1.5 left-1.5">
                          <Badge tone="info">{t("Yours")}</Badge>
                        </span>
                      )}
                      {canEdit && (
                        <span className="absolute top-1 right-1">
                          <IconButton
                            size="sm"
                            variant="secondary"
                            label={t("Remove this screenshot")}
                            onClick={() => remove.mutate({ set: spec.id, file: shot.file })}
                          >
                            <Trash2 size={14} />
                          </IconButton>
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {adding && (
        <AddScreenshot
          projectId={projectId}
          spec={adding}
          locale={locale}
          onClose={() => setAdding(null)}
          onSaved={onSaved}
        />
      )}
    </Card>
  );
}

/**
 * A screenshot a person adds: their own finished image at the store's size, or a plain screen of
 * the app that Zelyq puts in the same design as the drawn ones.
 */
function AddScreenshot({
  projectId,
  spec,
  locale,
  onClose,
  onSaved,
}: {
  projectId: string;
  spec: ShotSpec;
  locale: string;
  onClose: () => void;
  onSaved: (view: StorePageView) => void;
}) {
  const framable = spec.kind === "screens";
  // Their image as they made it, unless they ask Zelyq to frame a plain screen.
  const [mode, setMode] = useState<"exact" | "design">("exact");
  const [image, setImage] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [title, setTitle] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const add = useMutation({
    mutationFn: () =>
      api.store.addShot(projectId, spec.id, locale, {
        image: image ?? "",
        mode,
        ...(mode === "design" ? { title, ...(subtitle ? { subtitle } : {}) } : {}),
      }),
    onSuccess: (next) => {
      onSaved(next);
      toast.success(t("Added to {set}", { set: spec.label }));
      onClose();
    },
    onError: (error) => toast.error((error as Error).message),
  });
  const read = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 15 * 1024 * 1024) {
      toast.error(t("{name} is larger than 15 MB.", { name: file.name }));
      return;
    }
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => setImage(String(reader.result));
    reader.readAsDataURL(file);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("Add a screenshot to {set}", { set: spec.label })}
      description={t(
        "For {locale}. This set becomes yours: what Ops drew in it is replaced, and Ops never draws in it again.",
        { locale },
      )}
      footer={
        <Button
          variant="primary"
          disabled={!image || (mode === "design" && !title.trim())}
          loading={add.isPending}
          onClick={() => add.mutate()}
        >
          {t("Add")}
        </Button>
      }
    >
      <div className="grid gap-4">
        {framable && (
          <SegmentedControl
            label={t("What it is")}
            value={mode}
            onValueChange={(value) => setMode(value as "exact" | "design")}
            options={[
              { value: "exact", label: t("My finished image") },
              { value: "design", label: t("Put it in the design") },
            ]}
          />
        )}
        <p className="text-xs text-fg-secondary">
          {mode === "design"
            ? t(
                "A plain screenshot of the app, from a phone or the preview. Zelyq puts it in the device frame with your caption, in the same style as the others.",
              )
            : t("Exactly {width}×{height}, or the same shape (it is resized). PNG or JPEG.", {
                width: spec.width,
                height: spec.height,
              })}
        </p>
        <Field label={t("Image")} help={fileName || undefined}>
          <Input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => read(e.target.files?.[0])}
          />
        </Field>
        {mode === "design" && (
          <>
            <Field
              label={t("Caption")}
              help={t("2 to 5 words. Put *stars* around the word to highlight.")}
            >
              <Input
                value={title}
                maxLength={60}
                placeholder={t("Track every *workout*")}
                onChange={(e) => setTitle(e.target.value)}
              />
            </Field>
            <Field label={t("Second line (optional)")}>
              <Input
                value={subtitle}
                maxLength={120}
                placeholder={t("Sets, reps and rest, at a glance")}
                onChange={(e) => setSubtitle(e.target.value)}
              />
            </Field>
          </>
        )}
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------------ demo account

/**
 * The account App Review signs in with, which the screenshots use too: its email here, its
 * password straight into Vault, and how the app's sign-in screen looks.
 */
function DemoAccount({
  projectId,
  view,
  canEdit,
  isAdmin,
  onSaved,
}: {
  projectId: string;
  view: StorePageView;
  canEdit: boolean;
  isAdmin: boolean;
  onSaved: (view: StorePageView) => void;
}) {
  const kit = view.kit;
  const [user, setUser] = useState(kit.review.demoUser ?? "");
  const [password, setPassword] = useState("");
  const [signsIn, setSignsIn] = useState(kit.signIn !== null);
  const [form, setForm] = useState({
    path: kit.signIn?.path ?? "/",
    userField: kit.signIn?.userField ?? "",
    passwordField: kit.signIn?.passwordField ?? "",
    submit: kit.signIn?.submit ?? "",
    done: kit.signIn?.done ?? "",
  });
  useEffect(() => setUser(kit.review.demoUser ?? ""), [kit.review.demoUser]);
  useEffect(() => setSignsIn(kit.signIn !== null), [kit.signIn]);
  const passwordSet = view.readiness.some((store) =>
    store.checks.some((check) => check.id === "demo-password" && check.ok),
  );

  const save = useMutation({
    mutationFn: () =>
      api.store.patch(projectId, {
        review: { demoUser: user.trim() },
        signIn: signsIn
          ? (Object.fromEntries(
              Object.entries(form).filter(([, value]) => value.trim() !== ""),
            ) as StoreKitPatch["signIn"])
          : null,
      }),
    onSuccess: (next) => {
      onSaved(next);
      toast.success(t("Saved"));
    },
    onError: (error) => toast.error((error as Error).message),
  });
  const keepPassword = useMutation({
    mutationFn: () => api.store.demoPassword(projectId, password),
    onSuccess: (next) => {
      setPassword("");
      onSaved(next);
      toast.success(t("The password is kept in the team’s Vault."));
    },
    onError: (error) => toast.error((error as Error).message),
  });
  const field = (key: keyof typeof form, label: string, placeholder: string) => (
    <Field key={key} label={label}>
      <Input
        value={form[key]}
        disabled={!canEdit || !signsIn}
        placeholder={placeholder}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      />
    </Field>
  );

  return (
    <Card
      title={t("Demo account")}
      description={t(
        "App Review signs in with it, and so do the screenshots, to show the app’s real screens. Use an account made for this, with sample content. Never send its password in a message: it goes straight into the team’s Vault from here.",
      )}
      footer={
        canEdit ? (
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            {t("Save")}
          </Button>
        ) : undefined
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        <Field label={t("Demo account email")}>
          <Input
            value={user}
            disabled={!canEdit}
            placeholder="demo@example.com"
            onChange={(e) => setUser(e.target.value)}
          />
        </Field>
        <Field
          label={t("Its password")}
          help={
            isAdmin
              ? passwordSet
                ? t("Kept in Vault. Type a new one to replace it.")
                : t("Not in Vault yet.")
              : t("An admin sets it.")
          }
        >
          <div className="flex gap-2">
            <Input
              type="password"
              autoComplete="new-password"
              value={password}
              disabled={!isAdmin}
              onChange={(e) => setPassword(e.target.value)}
            />
            <Button
              disabled={!isAdmin || !password}
              loading={keepPassword.isPending}
              onClick={() => keepPassword.mutate()}
            >
              {t("Keep in Vault")}
            </Button>
          </div>
        </Field>
      </div>
      {kit.shotsBy === "ops" && (
        <>
          <div className="mt-5 flex items-center gap-3">
            <Switch
              checked={signsIn}
              disabled={!canEdit}
              onCheckedChange={setSignsIn}
              label={t("The screenshots sign in first")}
            />
            <span className="text-sm">
              {t("The screenshots sign in first (the app asks to sign in)")}
            </span>
          </div>
          {signsIn && (
            <>
              <p className="mt-3 mb-3 text-xs text-fg-secondary">
                {t(
                  "Write what the sign-in screen shows. Leave a box empty and Zelyq finds the email and password boxes itself and presses Enter.",
                )}
              </p>
              <div className="grid gap-4 md:grid-cols-2">
                {field("path", t("Sign-in page"), "/")}
                {field("userField", t("Email box (its label or placeholder)"), "name@example.com")}
                {field(
                  "passwordField",
                  t("Password box (its label or placeholder)"),
                  t("Your password"),
                )}
                {field("submit", t("Sign-in button"), t("Sign in"))}
                {field("done", t("Words shown once signed in (optional)"), "")}
              </div>
            </>
          )}
        </>
      )}
    </Card>
  );
}

function localesOf(kit: StoreKit): string[] {
  return [
    kit.app.primaryLocale,
    ...kit.app.locales.filter((locale) => locale !== kit.app.primaryLocale),
  ];
}

// ------------------------------------------------------------------ App Store Connect app

/** The app a person made in App Store Connect: Zelyq sends to it, and never makes another. */
/** A language's name in the reader's own language, or its code when the browser cannot say. */
function languageLabel(locale: string): string {
  try {
    return new Intl.DisplayNames(undefined, { type: "language" }).of(locale) ?? locale;
  } catch {
    return locale;
  }
}

function AppleApp({
  projectId,
  kit,
  canEdit,
  onSaved,
}: {
  projectId: string;
  kit: StoreKit;
  canEdit: boolean;
  onSaved: (view: StorePageView) => void;
}) {
  const [look, setLook] = useState(false);
  const found = useQuery({
    queryKey: ["store-apple-apps", projectId, kit.app.bundleId],
    queryFn: () => api.store.appleApps(projectId),
    enabled: look,
    retry: false,
  });
  const pick = useMutation({
    mutationFn: (bundleId: string) =>
      api.store.patch(projectId, { app: { bundleId } as StoreKitPatch["app"] }),
    onSuccess: (next) => {
      onSaved(next);
      toast.success(t("Saved"));
    },
    onError: (error) => toast.error((error as Error).message),
  });
  const using = found.data?.using ?? null;
  return (
    <Card
      title={t("Your app in App Store Connect")}
      description={t(
        "Zelyq sends the listing to the app you made there, found by its bundle id. It never makes another app and keeps the name you gave it.",
      )}
      footer={
        <Button
          variant="secondary"
          loading={found.isFetching}
          onClick={() => (look ? void found.refetch() : setLook(true))}
        >
          {t("Look it up")}
        </Button>
      }
    >
      {found.error ? (
        <p className="text-sm text-danger">{(found.error as Error).message}</p>
      ) : !found.data ? (
        <p className="text-sm text-fg-secondary">
          {t("Bundle id")}: {kit.app.bundleId || t("Not set")}
        </p>
      ) : using ? (
        <div className="grid gap-1">
          <p className="text-sm">
            {t("Zelyq uses")} <strong>{using.name}</strong> ({using.bundleId})
          </p>
          {using.primaryLocale && (
            <p className="text-sm text-fg-secondary">
              {t("Its primary language: {language}", {
                language: `${languageLabel(using.primaryLocale)} (${using.primaryLocale})`,
              })}
            </p>
          )}
          {using.primaryLocale && using.primaryLocale !== kit.app.primaryLocale && (
            <p className="text-sm text-fg-secondary">
              {t(
                "This page’s main listing ({locale}) goes into that language, so it shows first in App Store Connect.",
                { locale: kit.app.primaryLocale },
              )}
            </p>
          )}
        </div>
      ) : (
        <div className="grid gap-3">
          <p className="text-sm">
            {t("No app in App Store Connect has this bundle id. Pick the app you made:")}
          </p>
          <Select
            value=""
            disabled={!canEdit || pick.isPending || found.data.apps.length === 0}
            onValueChange={(value) => value && pick.mutate(value)}
            options={[
              { value: "", label: t("Choose an app") },
              ...found.data.apps.map((app) => ({
                value: app.bundleId,
                label: `${app.name} (${app.bundleId})`,
              })),
            ]}
          />
        </div>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ details

type AppForm = Record<string, string>;

const APP_FIELDS: { key: string; label: () => string; help?: () => string; store?: StoreId }[] = [
  {
    key: "bundleId",
    label: () => t("Bundle id"),
    help: () => t("Reverse domain, such as com.acme.shop"),
    store: "appstore",
  },
  {
    key: "package",
    label: () => t("Android package name"),
    help: () => t("Usually the same as the bundle id"),
    store: "googleplay",
  },
  {
    key: "appleTeamId",
    label: () => t("Apple team id"),
    help: () => t("developer.apple.com → Membership details"),
    store: "appstore",
  },
  { key: "version", label: () => t("Version"), help: () => t("What people see, such as 1.2.0") },
  { key: "privacyPolicyUrl", label: () => t("Privacy policy address") },
  { key: "supportUrl", label: () => t("Support address"), store: "appstore" },
  { key: "marketingUrl", label: () => t("Marketing address") },
  { key: "contactEmail", label: () => t("Contact email") },
  {
    key: "copyright",
    label: () => t("Copyright"),
    help: () => t("Such as 2026 Acme Ltd"),
    store: "appstore",
  },
];

function Details({
  projectId,
  kit,
  canEdit,
  onSaved,
}: {
  projectId: string;
  kit: StoreKit;
  canEdit: boolean;
  onSaved: (view: StorePageView) => void;
}) {
  const initial = useMemo<AppForm>(() => {
    const app = kit.app as Record<string, unknown>;
    return Object.fromEntries(
      [...APP_FIELDS.map((field) => field.key), "appleCategory"].map((key) => [
        key,
        String(app[key] ?? ""),
      ]),
    );
  }, [kit.app]);
  const [form, setForm] = useState<AppForm>(initial);
  const [tablet, setTablet] = useState(kit.app.tablet);
  const [review, setReview] = useState<Record<string, string>>(
    kit.review as Record<string, string>,
  );
  useEffect(() => setForm(initial), [initial]);
  useEffect(() => setTablet(kit.app.tablet), [kit.app.tablet]);
  useEffect(() => setReview(kit.review as Record<string, string>), [kit.review]);

  const save = useMutation({
    mutationFn: () =>
      api.store.patch(projectId, {
        app: { ...form, tablet } as StoreKitPatch["app"],
        review: review as StoreKitPatch["review"],
      }),
    onSuccess: (next) => {
      onSaved(next);
      toast.success(t("Saved"));
    },
    onError: (error) => toast.error((error as Error).message),
  });

  return (
    <Card
      title={t("App details")}
      description={t("Ops fills these in; correct anything here.")}
      footer={
        canEdit ? (
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            {t("Save")}
          </Button>
        ) : undefined
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        {APP_FIELDS.map((field) => (
          <Field
            key={field.key}
            label={field.store ? `${field.label()} · ${STORE_NAMES[field.store]}` : field.label()}
            help={field.help?.()}
          >
            <Input
              value={form[field.key] ?? ""}
              disabled={!canEdit}
              onChange={(e) => setForm({ ...form, [field.key]: e.target.value })}
            />
          </Field>
        ))}
        <Field label={`${t("Category")} · ${STORE_NAMES.appstore}`}>
          <Select
            value={form.appleCategory ?? ""}
            disabled={!canEdit}
            onValueChange={(value) => setForm({ ...form, appleCategory: value })}
            options={[
              { value: "", label: t("Not chosen") },
              ...APPLE_CATEGORIES.map((value) => ({ value, label: words(value) })),
            ]}
          />
        </Field>
        <div className="flex items-center gap-3 self-end pb-1.5">
          <Switch
            checked={tablet}
            disabled={!canEdit}
            onCheckedChange={setTablet}
            label={t("Runs on iPad too")}
          />
          <span className="text-sm">
            {t("Runs on iPad too (Apple then needs iPad screenshots)")}
          </span>
        </div>
      </div>
      <h4 className="mt-6 mb-2 text-sm font-medium">{t("For App Review")}</h4>
      <div className="grid gap-4 md:grid-cols-2">
        {(
          [
            ["firstName", t("First name")],
            ["lastName", t("Last name")],
            ["phone", t("Phone")],
            ["email", t("Email")],
          ] as const
        ).map(([key, label]) => (
          <Field key={key} label={label}>
            <Input
              value={review[key] ?? ""}
              disabled={!canEdit}
              onChange={(e) => setReview({ ...review, [key]: e.target.value })}
            />
          </Field>
        ))}
        <Field label={t("Notes for the reviewer")} className="md:col-span-2">
          <Textarea
            rows={3}
            value={review.notes ?? ""}
            disabled={!canEdit}
            onChange={(e) => setReview({ ...review, notes: e.target.value })}
          />
        </Field>
      </div>
    </Card>
  );
}

function words(category: string): string {
  return category
    .toLowerCase()
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

// ------------------------------------------------------------------ listing

type ListingKey = keyof StoreListing;

const LISTING_FIELDS: { key: ListingKey; store: StoreId; label: () => string; long?: boolean }[] = [
  { key: "name", store: "appstore", label: () => t("Name") },
  { key: "subtitle", store: "appstore", label: () => t("Subtitle") },
  { key: "promotionalText", store: "appstore", label: () => t("Promotional text"), long: true },
  { key: "description", store: "appstore", label: () => t("Description"), long: true },
  { key: "keywords", store: "appstore", label: () => t("Keywords (commas, no spaces)") },
  { key: "whatsNew", store: "appstore", label: () => t("What’s new"), long: true },
  { key: "title", store: "googleplay", label: () => t("Title") },
  { key: "shortDescription", store: "googleplay", label: () => t("Short description") },
  { key: "fullDescription", store: "googleplay", label: () => t("Full description"), long: true },
  { key: "releaseNotes", store: "googleplay", label: () => t("Release notes"), long: true },
];

function limitOf(store: StoreId, key: ListingKey): number {
  return (LISTING_LIMITS[store] as Record<string, number>)[key] ?? 4000;
}

function Listing({
  projectId,
  kit,
  canEdit,
  onSaved,
}: {
  projectId: string;
  kit: StoreKit;
  canEdit: boolean;
  onSaved: (view: StorePageView) => void;
}) {
  const locales = localesOf(kit);
  const [locale, setLocale] = useState(locales[0] ?? "en-US");
  const [store, setStore] = useState<StoreId>("appstore");
  const saved = kit.listings[locale] ?? {};
  const [draft, setDraft] = useState<Record<string, string>>(saved as Record<string, string>);
  useEffect(
    () => setDraft((kit.listings[locale] ?? {}) as Record<string, string>),
    [kit.listings, locale],
  );
  const save = useMutation({
    mutationFn: () => api.store.patch(projectId, { listings: { [locale]: draft } }),
    onSuccess: (next) => {
      onSaved(next);
      toast.success(t("Saved"));
    },
    onError: (error) => toast.error((error as Error).message),
  });
  return (
    <Card
      title={t("Store listing")}
      description={t("The words people read in each store.")}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            size="sm"
            label={t("Store")}
            value={store}
            onValueChange={(value) => setStore(value as StoreId)}
            options={STORE_IDS.map((value) => ({ value, label: STORE_NAMES[value] }))}
          />
          {locales.length > 1 && (
            <SegmentedControl
              size="sm"
              label={t("Language")}
              value={locale}
              onValueChange={setLocale}
              options={locales.map((value) => ({ value, label: value }))}
            />
          )}
        </div>
      }
      footer={
        canEdit ? (
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            {t("Save")}
          </Button>
        ) : undefined
      }
    >
      <div className="grid gap-4">
        {LISTING_FIELDS.filter((field) => field.store === store).map((field) => {
          const value = draft[field.key] ?? "";
          const limit = limitOf(store, field.key);
          const count = [...value].length;
          const help = `${count} / ${limit}`;
          const change = (next: string) => setDraft({ ...draft, [field.key]: next });
          return (
            <Field
              key={field.key}
              label={field.label()}
              help={help}
              error={count > limit ? help : undefined}
            >
              {field.long ? (
                <Textarea
                  rows={field.key === "description" || field.key === "fullDescription" ? 8 : 3}
                  value={value}
                  disabled={!canEdit}
                  onChange={(e) => change(e.target.value)}
                />
              ) : (
                <Input value={value} disabled={!canEdit} onChange={(e) => change(e.target.value)} />
              )}
            </Field>
          );
        })}
      </div>
    </Card>
  );
}
