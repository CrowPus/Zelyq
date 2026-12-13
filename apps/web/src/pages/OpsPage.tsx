import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type OpsJobDetail, type OpsPlanStep, roleAtLeast } from "@zelyq/core";
import {
  Activity,
  ArrowLeft,
  Ban,
  Bell,
  BookOpen,
  Check,
  CheckCircle2,
  CircleDashed,
  Hand,
  Loader2,
  LockKeyhole,
  MessageSquare,
  Mic,
  MicOff,
  Pause,
  PhoneOff,
  Play,
  Plus,
  Send,
  Settings,
  XCircle,
} from "lucide-react";
import { type FormEvent, lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { AppShell } from "../components/AppShell";
import { Markdown } from "../components/Markdown";
import { NoAiKeyNotice } from "../components/NoAiKeyNotice";
import { AccessTab } from "../components/ops/AccessTab";
import { AlertsTab } from "../components/ops/AlertsTab";
import { OpsTimeline } from "../components/ops/OpsTimeline";
import { StatusTab } from "../components/ops/StatusTab";
import { TeachOps } from "../components/ops/TeachOps";
import {
  Badge,
  Button,
  confirmAction,
  EmptyState,
  Input,
  PageBody,
  PageHeader,
  SegmentedControl,
  Spinner,
  Tabs,
  Textarea,
} from "../components/ui";
import { useActiveTeam } from "../hooks/useActiveTeam";
import { useOpsJob } from "../hooks/useOpsJob";
import { api } from "../lib/api";
import { formatNumber } from "../lib/format";
import { t } from "../lib/i18n";
import { useLiveTalk } from "../lib/ops-live";
import { formatRelative, vaultErrorMessage } from "../lib/vault";

type Tab = "talk" | "status" | "alerts" | "memory" | "access" | "settings";

const STAGE_WORDS: Record<
  string,
  { label: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }
> = {
  survey: { label: t("Looking"), tone: "info" },
  plan: { label: t("Planning"), tone: "info" },
  approve: { label: t("Waiting for approval"), tone: "warning" },
  act: { label: t("Working"), tone: "info" },
  record: { label: t("Writing it down"), tone: "info" },
  done: { label: t("Done"), tone: "success" },
  failed: { label: t("Not done"), tone: "danger" },
  stopped: { label: t("Stopped"), tone: "neutral" },
};

/**
 * Ops, the team's DevOps engineer: talk to it (typed or aloud), read its plan,
 * approve what needs approval, see what it remembers, and set how much it may
 * do alone.
 */
export function OpsPage() {
  const { team } = useActiveTeam();
  const teamId = team?.id ?? "";
  const isAdmin = team ? roleAtLeast(team.role, "admin") : false;
  const canTalk = team ? roleAtLeast(team.role, "editor") : false;
  const readiness = useQuery({
    queryKey: ["ai-readiness", teamId],
    queryFn: () => api.aiReadiness(teamId),
    enabled: Boolean(teamId),
    staleTime: 60_000,
  });
  // A link to /ops#status (from an alert email) opens that tab.
  const [tab, setTab] = useState<Tab>(() => {
    const wanted = typeof window === "undefined" ? "" : window.location.hash.slice(1);
    return (["talk", "status", "alerts", "memory", "access", "settings"] as const).includes(
      wanted as Tab,
    )
      ? (wanted as Tab)
      : "talk";
  });
  const queryClient = useQueryClient();
  const engineer = useQuery({
    queryKey: ["ops", teamId],
    queryFn: () => api.ops.get(teamId),
    enabled: Boolean(teamId),
  });
  const setUp = useMutation({
    mutationFn: () => api.ops.setUp(teamId),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["ops", teamId] }),
  });

  const status = engineer.data?.engineer;
  return (
    <AppShell crumbs={[{ label: t("Ops") }]}>
      <PageBody width="standard" className="flex flex-col gap-4">
        <PageHeader
          title={t("Ops")}
          description={t(
            "Your DevOps engineer. Tell it what you need, typed or aloud; it looks first, shows you a plan, and proves every change.",
          )}
          actions={
            status && (
              <Badge tone={status.paused ? "warning" : "success"}>
                {status.paused ? t("Paused") : t("Ready")}
              </Badge>
            )
          }
        />

        {engineer.isLoading ? (
          <Spinner />
        ) : !status ? (
          <>
            {/* Said before setting up: Ops can do nothing without a key. */}
            {readiness.data?.ops.ready === false && (
              <NoAiKeyNotice section="ops" className="mx-auto mt-6 max-w-xl" />
            )}
            <EmptyState
              title={t("Ops is not set up in this team")}
              description={
                isAdmin
                  ? t(
                      "Setting it up adds Ops to the team. It can do nothing until someone asks it, and changes to anything protected always wait for an admin.",
                    )
                  : t("A team admin sets it up once.")
              }
              action={
                isAdmin ? (
                  <Button
                    variant="primary"
                    disabled={setUp.isPending}
                    onClick={() => setUp.mutate()}
                  >
                    {t("Set up Ops")}
                  </Button>
                ) : undefined
              }
            />
          </>
        ) : (
          <>
            <Tabs
              label={t("Ops")}
              value={tab}
              onChange={(name) => setTab(name)}
              items={[
                { id: "talk", label: t("Talk"), icon: <MessageSquare size={14} /> },
                { id: "status", label: t("Status"), icon: <Activity size={14} /> },
                { id: "alerts", label: t("Alerts"), icon: <Bell size={14} /> },
                { id: "memory", label: t("Memory"), icon: <BookOpen size={14} /> },
                { id: "access", label: t("Access"), icon: <LockKeyhole size={14} /> },
                { id: "settings", label: t("Settings"), icon: <Settings size={14} /> },
              ]}
            />
            {tab === "talk" && <TalkTab teamId={teamId} canTalk={canTalk} paused={status.paused} />}
            {tab === "status" && (
              <StatusTab teamId={teamId} canAnswer={canTalk} isAdmin={isAdmin} />
            )}
            {tab === "alerts" && <AlertsTab teamId={teamId} />}
            {tab === "memory" && (
              <MemoryTab
                teamId={teamId}
                isAdmin={isAdmin}
                canEdit={canTalk}
                onAsked={() => setTab("talk")}
              />
            )}
            {tab === "access" && <AccessTab teamId={teamId} isAdmin={isAdmin} />}
            {tab === "settings" && <SettingsTab teamId={teamId} isAdmin={isAdmin} />}
          </>
        )}
      </PageBody>
    </AppShell>
  );
}

// ------------------------------------------------------------------- talking

/** The Ops conversation, on the Ops page or (compact) in the floating Ops panel. */
export function TalkTab({
  teamId,
  canTalk,
  paused,
  compact = false,
}: {
  teamId: string;
  canTalk: boolean;
  paused: boolean;
  /** In the floating panel: one column, the list only when no conversation is open. */
  compact?: boolean;
}) {
  const queryClient = useQueryClient();
  // The open conversation is remembered (a refresh, another page and the floating panel show
  // the same one; Ops works on the server meanwhile). A link from an email opens its job
  // (?job=…); it only shows it: approving is still a button.
  const [jobId, setJobId] = useOpsJob(teamId);
  const jobs = useQuery({
    queryKey: ["ops-jobs", teamId],
    queryFn: () => api.ops.jobs(teamId),
    refetchInterval: 5000,
  });
  const job = useQuery({
    queryKey: ["ops-job", teamId, jobId],
    queryFn: () => api.ops.job(teamId, jobId as string),
    enabled: Boolean(jobId),
    refetchInterval: (query) => {
      const data = query.state.data?.job;
      return data && (data.working || !["done", "failed", "stopped"].includes(data.stage))
        ? 1200
        : false;
    },
  });
  const current = job.data?.job ?? null;
  // Whether the team has a key Ops can think with: said before anyone asks.
  const readiness = useQuery({
    queryKey: ["ai-readiness", teamId],
    queryFn: () => api.aiReadiness(teamId),
    enabled: Boolean(teamId),
    staleTime: 60_000,
  });
  const opsHasNoKey = readiness.data?.ops.ready === false;
  /** Pressed talk without a Gemini key: the notice says where to add one. */
  const [talkNotice, setTalkNotice] = useState(false);
  // A remembered conversation that is gone (another server, a reset): back to the list.
  useEffect(() => {
    if (job.isError) setJobId(null);
  }, [job.isError, setJobId]);

  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const talk = useMutation({
    mutationFn: (input: { text: string; spoken?: boolean }) =>
      api.ops.talk(teamId, { ...input, ...(jobId ? { jobId } : {}) }),
    onSuccess: ({ job: started }) => {
      setJobId(started.id);
      queryClient.setQueryData(["ops-job", teamId, started.id], { job: started });
      void queryClient.invalidateQueries({ queryKey: ["ops-jobs", teamId] });
      setDraft("");
      setError(null);
    },
    onError: (caught) => setError(vaultErrorMessage(caught)),
  });

  // Talking live: Ops hears you directly and answers in its own voice (Gemini Live, through
  // Zelyq's server); the job on screen follows the conversation.
  const live = useLiveTalk(teamId, {
    onJob: (id) => {
      setJobId(id);
      void queryClient.invalidateQueries({ queryKey: ["ops-jobs", teamId] });
    },
    onChanged: () => {
      void queryClient.invalidateQueries({ queryKey: ["ops-job", teamId] });
      void queryClient.invalidateQueries({ queryKey: ["ops-jobs", teamId] });
    },
  });
  const talking = live.status !== "idle";

  const send = (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text) return;
    // While talking live, typed words join the conversation and Ops answers by voice.
    if (talking && live.say(text)) {
      setDraft("");
      return;
    }
    if (talk.isPending) return;
    talk.mutate({ text });
  };

  const newConversation = () => {
    if (talking) live.stop();
    setJobId(null);
    setDraft("");
  };

  return (
    <div
      className={
        compact
          ? "flex h-full min-h-0 flex-col gap-3"
          : "grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]"
      }
    >
      <aside
        className={
          compact
            ? `${jobId ? "hidden" : "flex"} max-h-[40%] shrink-0 flex-col gap-2 overflow-y-auto`
            : `${jobId ? "hidden lg:flex" : "flex"} flex-col gap-2 lg:h-[calc(100dvh-14rem)] lg:min-h-[420px] lg:overflow-y-auto`
        }
      >
        <Button icon={<Plus size={13} />} onClick={newConversation} disabled={!canTalk}>
          {t("New conversation")}
        </Button>
        <ul className="flex flex-col gap-1">
          {(jobs.data?.jobs ?? []).map((row) => {
            const stage = STAGE_WORDS[row.stage] ?? { label: row.stage, tone: "neutral" as const };
            return (
              <li key={row.id}>
                <button
                  type="button"
                  onClick={() => setJobId(row.id)}
                  className={`flex w-full flex-col gap-0.5 rounded-md border px-2.5 py-2 text-left text-xs hover:border-border-strong ${
                    row.id === jobId
                      ? "border-primary bg-surface"
                      : "border-border-default bg-surface-subtle"
                  }`}
                >
                  <span className="line-clamp-2 text-fg">{row.request}</span>
                  <span className="flex items-center gap-2 text-fg-muted">
                    <Badge tone={stage.tone}>{stage.label}</Badge>
                    {formatRelative(row.createdAt)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      <section
        className={`flex ${compact ? "min-h-0 flex-1" : "h-[calc(100dvh-14rem)] min-h-[420px]"} flex-col overflow-hidden rounded-md border border-border-default bg-surface`}
      >
        {current ? (
          <Conversation
            teamId={teamId}
            job={current}
            onBack={() => setJobId(null)}
            compact={compact}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-fg-secondary">
            <p className="font-medium text-fg">{t("What do you need?")}</p>
            <p className="max-w-md text-xs">
              {t(
                "For example: “Put my shop online at myshop.com”, “Is everything OK?”, “Ship the latest version”, “Why was the site down last night?”. Type it, or press the microphone and just talk: Ops answers aloud.",
              )}
            </p>
          </div>
        )}

        <form onSubmit={send} className="border-t border-border-default p-3">
          {opsHasNoKey && <NoAiKeyNotice section="ops" className="mb-2" />}
          {talkNotice && !opsHasNoKey && readiness.data?.talk.ready === false && (
            <NoAiKeyNotice section="talk" className="mb-2" />
          )}
          {paused && (
            <p className="mb-2 text-xs text-warning">
              {t("Ops is paused. An admin resumes it on the Settings tab above.")}
            </p>
          )}
          {(error || live.error) && (
            <p className="mb-2 text-xs text-danger">{error ?? live.error}</p>
          )}
          {talking && (
            <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-surface-subtle px-3 py-2">
              <span
                className={`size-2.5 rounded-full ${live.speaking ? "animate-pulse bg-primary" : live.status === "live" ? "bg-success" : "animate-pulse bg-fg-muted"}`}
              />
              <span className="text-xs font-medium text-fg">
                {live.status === "connecting"
                  ? t("Connecting…")
                  : live.speaking
                    ? t("Ops is talking — just speak to interrupt")
                    : live.working
                      ? t("Ops is working…")
                      : live.muted
                        ? t("Muted — Ops cannot hear you")
                        : t("Listening — just talk")}
              </span>
              <span className="ml-auto flex gap-1">
                <Button size="sm" variant="secondary" onClick={live.toggleMute}>
                  {live.muted ? <MicOff size={13} /> : <Mic size={13} />}
                  {live.muted ? t("Unmute") : t("Mute")}
                </Button>
                <Button size="sm" variant="danger" onClick={live.stop}>
                  <PhoneOff size={13} /> {t("End")}
                </Button>
              </span>
              {live.caption && (
                <p className="w-full text-sm text-fg-secondary">
                  <span className="font-medium text-fg">
                    {live.caption.role === "ops" ? t("Ops: ") : t("You: ")}
                  </span>
                  {live.caption.text}
                </p>
              )}
            </div>
          )}
          <div className="flex items-end gap-2">
            <Textarea
              aria-label={t("Message to Ops")}
              rows={2}
              value={draft}
              disabled={!canTalk || paused}
              placeholder={
                !canTalk
                  ? t("Editors and admins talk to Ops.")
                  : current?.working
                    ? t("Add to what Ops is doing…")
                    : t("Tell Ops what you need…")
              }
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  send();
                }
              }}
              className="min-h-[52px] flex-1 resize-none"
            />
            <div className="flex flex-col gap-1">
              <Button
                variant={talking ? "danger" : "secondary"}
                aria-label={talking ? t("End the conversation") : t("Talk to Ops")}
                title={
                  talking
                    ? t("End the conversation")
                    : t("Talk to Ops: it listens and answers aloud")
                }
                disabled={!canTalk || paused}
                onClick={() => {
                  if (talking) live.stop();
                  // No Gemini key: say so at once, rather than start and fail.
                  else if (readiness.data?.talk.ready === false) setTalkNotice(true);
                  else live.start(jobId);
                }}
              >
                {talking ? <PhoneOff size={14} /> : <Mic size={14} />}
              </Button>
              <Button
                type="submit"
                variant="primary"
                aria-label={t("Send")}
                disabled={!canTalk || paused || !draft.trim() || (!talking && talk.isPending)}
              >
                {talk.isPending ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Send size={14} />
                )}
              </Button>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-fg-secondary">
            <span className="text-fg-muted">
              {t("Approving always takes a button, never your voice.")}
            </span>
          </div>
        </form>
      </section>
    </div>
  );
}

function Conversation({
  teamId,
  job,
  onBack,
  compact = false,
}: {
  teamId: string;
  job: OpsJobDetail;
  /** On a phone (or in the floating panel), back to the list of conversations. */
  onBack: () => void;
  compact?: boolean;
}) {
  const queryClient = useQueryClient();
  const list = useRef<HTMLDivElement>(null);
  const [comment, setComment] = useState("");
  const [alsoConfirm, setAlsoConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Steps that cannot be undone: confirmed here with the approval, or one by one afterwards.
  const undoable = job.steps.filter(
    (step) => step.risk === "always-ask" && step.status === "planned",
  );
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ["ops-job", teamId, job.id] });
  const decide = useMutation({
    mutationFn: (decision: "approve" | "reject") =>
      api.ops.decide(teamId, job.id, {
        decision,
        planHash: job.planHash ?? "",
        ...(comment.trim() ? { comment: comment.trim() } : {}),
        ...(decision === "approve" && alsoConfirm && undoable.length
          ? { confirm: undoable.map((step) => step.id) }
          : {}),
      }),
    onSuccess: ({ job: updated }) => {
      queryClient.setQueryData(["ops-job", teamId, job.id], { job: updated });
      setComment("");
      setAlsoConfirm(false);
      setError(null);
    },
    onError: (caught) => setError(vaultErrorMessage(caught)),
  });
  const confirm = useMutation({
    mutationFn: (stepId: string) => api.ops.confirmStep(teamId, job.id, stepId),
    onSuccess: refresh,
    onError: (caught) => setError(vaultErrorMessage(caught)),
  });
  const stop = useMutation({ mutationFn: () => api.ops.stop(teamId, job.id), onSuccess: refresh });

  const count = job.messages.length + job.trail.length + (job.now?.action ? 1 : 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when something new arrives
  useEffect(() => {
    // Only the conversation scrolls; the message box stays where it is.
    const element = list.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [count]);

  const stage = STAGE_WORDS[job.stage] ?? { label: job.stage, tone: "neutral" as const };
  const live = !["done", "failed", "stopped"].includes(job.stage);
  return (
    <>
      <header className="flex flex-wrap items-center gap-2 border-b border-border-default px-3 py-2">
        <button
          type="button"
          onClick={onBack}
          aria-label={t("All conversations")}
          className={`-ml-1 rounded p-1 text-fg-secondary hover:bg-surface-subtle ${compact ? "" : "lg:hidden"}`}
        >
          <ArrowLeft size={16} />
        </button>
        <p className="min-w-0 flex-1 truncate text-sm font-medium" title={job.request}>
          {job.request}
        </p>
        <Badge tone={stage.tone}>{stage.label}</Badge>
        {job.tokens > 0 && (
          <span className="text-2xs text-fg-muted">
            {t("{tokens} tokens", { tokens: formatNumber(job.tokens) })}
          </span>
        )}
        {live && (
          <Button size="sm" variant="ghost" icon={<Ban size={12} />} onClick={() => stop.mutate()}>
            {t("Stop")}
          </Button>
        )}
      </header>

      <div ref={list} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 py-4">
        <OpsTimeline
          job={job}
          plan={
            job.steps.length > 0 ? (
              <PlanCard
                job={job}
                onConfirm={(stepId) => confirm.mutate(stepId)}
                confirming={confirm.isPending}
              />
            ) : null
          }
        />

        {job.stage === "approve" && (
          <div className="rounded-md border border-warning/40 bg-warning-subtle p-3 text-sm">
            <p className="font-medium">{t("This plan waits for your approval.")}</p>
            <p className="mt-0.5 text-xs text-fg-secondary">
              {t("Read each step above. Approving lets Ops do exactly these steps, nothing else.")}
            </p>
            {job.canApprove && undoable.length > 0 && (
              <label className="mt-2 flex items-start gap-2 text-xs">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={alsoConfirm}
                  onChange={(event) => setAlsoConfirm(event.target.checked)}
                />
                <span>
                  {t(
                    "Also confirm the {count} step(s) marked Cannot be undone, so Ops does not stop to ask again (admins only).",
                    { count: undoable.length },
                  )}
                </span>
              </label>
            )}
            {job.canApprove ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Input
                  aria-label={t("Why not (optional)")}
                  placeholder={t("If you reject it: what should change? Ops remembers it.")}
                  value={comment}
                  onChange={(event) => setComment(event.target.value)}
                  className="min-w-[220px] flex-1"
                />
                <Button
                  variant="primary"
                  icon={<Check size={13} />}
                  disabled={decide.isPending}
                  onClick={() => decide.mutate("approve")}
                >
                  {t("Approve")}
                </Button>
                <Button
                  variant="danger"
                  icon={<XCircle size={13} />}
                  disabled={decide.isPending}
                  onClick={() => decide.mutate("reject")}
                >
                  {t("Reject")}
                </Button>
              </div>
            ) : (
              <p className="mt-2 text-xs text-fg-secondary">{job.approveBlockedBy}</p>
            )}
          </div>
        )}

        {error && <p className="text-xs text-danger">{error}</p>}
      </div>
    </>
  );
}

const STEP_ICON: Record<OpsPlanStep["status"], typeof CheckCircle2> = {
  planned: CircleDashed,
  running: Loader2,
  done: CheckCircle2,
  failed: XCircle,
  skipped: Ban,
  not_verified: Hand,
  replaced: Ban,
};

function PlanCard({
  job,
  onConfirm,
  confirming,
}: {
  job: OpsJobDetail;
  onConfirm: (stepId: string) => void;
  confirming: boolean;
}) {
  return (
    <div className="rounded-md border border-border-default p-3">
      <p className="mb-2 text-xs font-medium text-fg-secondary">
        {job.planApprovedBy
          ? t("The plan — approved by {planApprovedBy}", { planApprovedBy: job.planApprovedBy })
          : t("The plan")}
      </p>
      <ol className="flex flex-col gap-2">
        {job.steps.map((step) => {
          const Icon = STEP_ICON[step.status];
          const tone =
            step.status === "done"
              ? "text-success"
              : step.status === "failed"
                ? "text-danger"
                : step.status === "not_verified"
                  ? "text-warning"
                  : "text-fg-muted";
          return (
            <li key={step.id} className="flex items-start gap-2 text-sm">
              <Icon
                size={15}
                className={`mt-0.5 shrink-0 ${tone} ${step.status === "running" ? "animate-spin" : ""}`}
              />
              <div className="min-w-0 flex-1">
                <p>
                  {step.position + 1}. {step.words}
                </p>
                <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-fg-muted">
                  {step.risk === "always-ask" && (
                    <Badge tone="danger">{t("Cannot be undone")}</Badge>
                  )}
                  {step.needsApproval && step.risk !== "always-ask" && (
                    <Badge tone="warning">{t("Needs approval")}</Badge>
                  )}
                  {step.undo && <span>{t("Way back: {undo}", { undo: step.undo })}</span>}
                </p>
                {step.proof && (
                  <p
                    className={`mt-0.5 text-2xs ${step.proof.ok ? "text-success" : "text-danger"}`}
                  >
                    {step.proof.ok
                      ? t("Checked by Zelyq: it worked")
                      : t("Checked by Zelyq: it did not work")}
                    {step.proof.detail ? ` — ${step.proof.detail}` : ""}
                  </p>
                )}
                {step.status === "replaced" && (
                  <p className="mt-0.5 text-2xs text-fg-muted">
                    {t("Did not work")}
                    {step.result ? ` (${step.result})` : ""}
                    {t("; a later plan took its place.")}
                  </p>
                )}
                {step.status === "not_verified" && (
                  <p className="mt-0.5 text-2xs text-warning">
                    {t("Done, but not checked: treat it as unproven.")}
                  </p>
                )}
                {step.risk === "always-ask" &&
                  step.status === "planned" &&
                  job.planApprovedBy &&
                  step.needsApproval &&
                  job.canApprove !== undefined && (
                    <Button
                      size="sm"
                      variant="danger"
                      className="mt-1"
                      disabled={confirming}
                      onClick={async () => {
                        if (
                          await confirmAction({
                            title: t("This step cannot be undone"),
                            description: step.words,
                            confirmLabel: t("Confirm this step"),
                            danger: true,
                          })
                        ) {
                          onConfirm(step.id);
                        }
                      }}
                    >
                      {t("Confirm this step")}
                    </Button>
                  )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ------------------------------------------------------------------- memory

/** The map of what Ops knows; loaded only when the Memory tab shows it. */
const OpsBrain = lazy(async () => ({
  default: (await import("../components/ops/OpsBrain")).OpsBrain,
}));

function MemoryTab({
  teamId,
  isAdmin,
  canEdit,
  onAsked,
}: {
  teamId: string;
  isAdmin: boolean;
  canEdit: boolean;
  /** A question asked from the map started a conversation: show it. */
  onAsked: () => void;
}) {
  const [view, setView] = useState<"map" | "list">("map");
  return (
    <div className="grid gap-3">
      <SegmentedControl
        label={t("How to show Ops’ memory")}
        value={view}
        onValueChange={(next) => setView(next === "list" ? "list" : "map")}
        size="sm"
        className="w-fit"
        options={[
          { value: "map", label: t("Map") },
          { value: "list", label: t("List") },
        ]}
      />
      {view === "map" ? (
        <Suspense fallback={<Spinner />}>
          <OpsBrain teamId={teamId} onAsked={onAsked} canEdit={canEdit} />
        </Suspense>
      ) : (
        <MemoryList teamId={teamId} isAdmin={isAdmin} canEdit={canEdit} />
      )}
    </div>
  );
}

function MemoryList({
  teamId,
  isAdmin,
  canEdit,
}: {
  teamId: string;
  isAdmin: boolean;
  canEdit: boolean;
}) {
  const queryClient = useQueryClient();
  const memory = useQuery({
    queryKey: ["ops-memory", teamId],
    queryFn: () => api.ops.memory(teamId),
  });
  const [error, setError] = useState<string | null>(null);
  const done = (data: Awaited<ReturnType<typeof api.ops.memory>>) => {
    queryClient.setQueryData(["ops-memory", teamId], data);
    setError(null);
  };
  const failed = (caught: unknown) => setError(vaultErrorMessage(caught));
  const change = useMutation({
    mutationFn: (work: () => ReturnType<typeof api.ops.memory>) => work(),
    onSuccess: done,
    onError: failed,
  });

  if (memory.isLoading) return <Spinner />;
  const data = memory.data;
  if (!data) return null;
  return (
    <div className="grid gap-6">
      {error && <p className="text-xs text-danger">{error}</p>}
      <section>
        <h2 className="text-sm font-semibold">{t("What the team wants")}</h2>
        <p className="mb-2 text-xs text-fg-secondary">
          {t("Ops reads these before every job, and a person’s word beats its own conclusions.")}
        </p>
        {canEdit && (
          <div className="mb-2">
            <TeachOps
              teamId={teamId}
              targets={data.sheets
                .map((sheet) => sheet.subject)
                .filter((subject) => /^(app|environment|machine):/.test(subject))
                .map((subject) => ({ scope: subject, label: subject.replace(":", ": ") }))}
            />
          </div>
        )}
        <ul className="flex flex-col gap-1">
          {data.wishes.map((row) => (
            <li
              key={row.id}
              className="flex items-center gap-2 rounded-md border border-border-default px-2.5 py-1.5 text-sm"
            >
              <span className={`min-w-0 flex-1 ${row.active ? "" : "text-fg-muted line-through"}`}>
                {row.text}
              </span>
              {row.scope !== "team" && <Badge>{row.scope}</Badge>}
              <span className="text-2xs text-fg-muted">
                {row.source === "correction" ? t("from a correction") : t("added")}
              </span>
              {canEdit && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      change.mutate(() => api.ops.editWish(teamId, row.id, { active: !row.active }))
                    }
                  >
                    {row.active ? t("Switch off") : t("Switch on")}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => change.mutate(() => api.ops.removeWish(teamId, row.id))}
                  >
                    {t("Delete")}
                  </Button>
                </>
              )}
            </li>
          ))}
          {data.wishes.length === 0 && <li className="text-xs text-fg-muted">{t("None yet.")}</li>}
        </ul>
      </section>

      <section>
        <h2 className="text-sm font-semibold">{t("What Ops learned")}</h2>
        <p className="mb-2 text-xs text-fg-secondary">
          {t(
            "Each lesson comes from something that went wrong or something a person said, shown as its evidence. Retire one that is no longer true.",
          )}
        </p>
        <ul className="flex flex-col gap-2">
          {data.lessons.map((row) => (
            <li key={row.id} className="rounded-md border border-border-default p-2.5 text-sm">
              <p
                className={row.status === "retired" ? "text-fg-muted line-through" : "font-medium"}
              >
                {row.rule}
              </p>
              <p className="mt-0.5 text-xs text-fg-secondary">
                {t("Because {why}", { why: row.why })}
              </p>
              {row.evidence && (
                <p className="mt-0.5 text-2xs text-fg-muted">
                  {t("Evidence: {evidence}", { evidence: row.evidence })}
                </p>
              )}
              <p className="mt-1 flex flex-wrap items-center gap-2 text-2xs text-fg-muted">
                <Badge tone={row.strength === "reminder" ? "neutral" : "info"}>
                  {row.strength === "reminder"
                    ? t("Reminder")
                    : row.strength === "block"
                      ? t("A person does it")
                      : t("Checked before steps")}
                </Badge>
                {row.lastMatchedAt && (
                  <span>
                    {t("Last mattered {lastMatchedAt}", {
                      lastMatchedAt: formatRelative(row.lastMatchedAt),
                    })}
                  </span>
                )}
                {canEdit && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      change.mutate(() =>
                        api.ops.editLesson(teamId, row.id, {
                          status: row.status === "retired" ? "active" : "retired",
                          ...(row.status === "retired"
                            ? {}
                            : { retiredReason: "Retired on the Memory tab" }),
                        }),
                      )
                    }
                  >
                    {row.status === "retired" ? t("Bring back") : t("Retire")}
                  </Button>
                )}
              </p>
            </li>
          ))}
          {data.lessons.length === 0 && (
            <li className="text-xs text-fg-muted">{t("Nothing yet.")}</li>
          )}
        </ul>
      </section>

      <section>
        <h2 className="text-sm font-semibold">{t("Checks Zelyq runs before Ops’s steps")}</h2>
        <p className="mb-2 text-xs text-fg-secondary">
          {t(
            "Switched on by lessons, so the same mistake cannot happen twice. Only an admin switches one off; Ops never can.",
          )}
        </p>
        <ul className="flex flex-col gap-1">
          {data.guards.map((row) => (
            <li
              key={row.id}
              className="flex items-center gap-2 rounded-md border border-border-default px-2.5 py-1.5 text-sm"
            >
              <span className={`min-w-0 flex-1 ${row.active ? "" : "text-fg-muted line-through"}`}>
                {row.words}
              </span>
              {row.scope !== "team" && <Badge>{row.scope}</Badge>}
              {isAdmin && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    change.mutate(() => api.ops.switchCheck(teamId, row.id, !row.active))
                  }
                >
                  {row.active ? t("Switch off") : t("Switch on")}
                </Button>
              )}
            </li>
          ))}
          {data.guards.length === 0 && <li className="text-xs text-fg-muted">{t("None yet.")}</li>}
        </ul>
      </section>

      <section>
        <h2 className="text-sm font-semibold">{t("What Ops knows")}</h2>
        <p className="mb-2 text-xs text-fg-secondary">
          {t(
            "One sheet per app, environment and machine: how it is built, deployed and restored. Every version is kept.",
          )}
        </p>
        <div className="flex flex-col gap-2">
          {data.sheets.map((row) => (
            <SheetCard
              key={row.id}
              teamId={teamId}
              sheet={row}
              canEdit={canEdit}
              onSaved={done}
              onError={failed}
            />
          ))}
          {data.sheets.length === 0 && <p className="text-xs text-fg-muted">{t("None yet.")}</p>}
        </div>
      </section>
    </div>
  );
}

function SheetCard({
  teamId,
  sheet,
  canEdit,
  onSaved,
  onError,
}: {
  teamId: string;
  sheet: { subject: string; body: string; version: number; updatedBy: string; updatedAt: string };
  canEdit: boolean;
  onSaved: (data: Awaited<ReturnType<typeof api.ops.memory>>) => void;
  onError: (caught: unknown) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(sheet.body);
  const save = useMutation({
    mutationFn: () => api.ops.writeSheet(teamId, { subject: sheet.subject, body }),
    onSuccess: (data) => {
      onSaved(data);
      setEditing(false);
    },
    onError,
  });
  return (
    <div className="rounded-md border border-border-default p-2.5">
      <p className="flex items-center gap-2 text-sm font-medium">
        <span className="flex-1">{sheet.subject}</span>
        <span className="text-2xs font-normal text-fg-muted">
          v{sheet.version} · {sheet.updatedBy} · {formatRelative(sheet.updatedAt)}
        </span>
        {canEdit && !editing && (
          <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
            {t("Edit")}
          </Button>
        )}
      </p>
      {editing ? (
        <div className="mt-2 grid gap-2">
          <Textarea
            aria-label={t("Sheet for {subject}", { subject: sheet.subject })}
            rows={10}
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
          <div className="flex gap-2">
            <Button
              variant="primary"
              size="sm"
              disabled={save.isPending}
              onClick={() => save.mutate()}
            >
              {t("Save")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              {t("Cancel")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-1 text-sm">
          <Markdown>{sheet.body}</Markdown>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ settings

function SettingsTab({ teamId, isAdmin }: { teamId: string; isAdmin: boolean }) {
  const queryClient = useQueryClient();
  const engineer = useQuery({ queryKey: ["ops", teamId], queryFn: () => api.ops.get(teamId) });
  const status = engineer.data?.engineer;
  const [cap, setCap] = useState("");
  const [zone, setZone] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!status) return;
    setCap(status.monthlyTokenCap === null ? "" : String(status.monthlyTokenCap));
    setZone(status.timeZone);
  }, [status]);
  const update = useMutation({
    mutationFn: (input: Parameters<typeof api.ops.update>[1]) => api.ops.update(teamId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["ops", teamId] });
      setError(null);
    },
    onError: (caught) => setError(vaultErrorMessage(caught)),
  });
  const used = useMemo(() => status?.tokensThisMonth ?? 0, [status]);
  if (!status) return <Spinner />;
  return (
    <div className="grid max-w-3xl gap-6">
      {error && <p className="text-xs text-danger">{error}</p>}
      {!isAdmin && (
        <p className="text-xs text-fg-secondary">{t("Only a team admin changes these.")}</p>
      )}

      <section className="flex flex-wrap items-center gap-3 rounded-md border border-border-default p-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">
            {status.paused ? t("Ops is paused") : t("Ops is on")}
          </p>
          <p className="text-xs text-fg-secondary">
            {t("Pausing stops everything Ops is doing and keeps it from starting anything new.")}
          </p>
        </div>
        {isAdmin && (
          <Button
            variant={status.paused ? "primary" : "danger"}
            icon={status.paused ? <Play size={13} /> : <Pause size={13} />}
            disabled={update.isPending}
            onClick={() => update.mutate({ paused: !status.paused })}
          >
            {status.paused ? t("Resume Ops") : t("Pause Ops")}
          </Button>
        )}
      </section>

      <section className="grid gap-2 rounded-md border border-border-default p-3">
        <p className="text-sm font-medium">{t("Spending")}</p>
        <p className="text-xs text-fg-secondary">
          {status.monthlyTokenCap !== null
            ? t(
                "This month: {used} tokens of {monthlyTokenCap}. When the limit is reached, Ops starts no new work; checks and alerts keep running.",
                { used: formatNumber(used), monthlyTokenCap: formatNumber(status.monthlyTokenCap) },
              )
            : t(
                "This month: {used} tokens. When the limit is reached, Ops starts no new work; checks and alerts keep running.",
                { used: formatNumber(used) },
              )}
        </p>
        {isAdmin && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              update.mutate({
                monthlyTokenCap:
                  cap.trim() === "" ? null : Math.max(0, Math.floor(Number(cap) || 0)),
                timeZone: zone.trim() || "UTC",
              });
            }}
          >
            <label htmlFor="ops-month-cap" className="grid gap-1 text-2xs text-fg-secondary">
              {t("Monthly limit (tokens)")}
              <Input
                id="ops-month-cap"
                aria-label={t("Monthly limit in tokens")}
                placeholder={t("No limit")}
                value={cap}
                onChange={(event) => setCap(event.target.value)}
                className="w-40"
              />
            </label>
            <label htmlFor="ops-time-zone" className="grid gap-1 text-2xs text-fg-secondary">
              {t("Time zone")}
              <Input
                id="ops-time-zone"
                aria-label={t("Time zone")}
                placeholder={t("Europe/London")}
                value={zone}
                onChange={(event) => setZone(event.target.value)}
                className="w-48"
              />
            </label>
            <Button type="submit" disabled={update.isPending}>
              {t("Save")}
            </Button>
          </form>
        )}
        <p className="text-2xs text-fg-muted">
          {t('The time zone is used for "nightly", quiet hours and no-change times.')}
        </p>
      </section>

      <p className="text-xs text-fg-secondary">
        {t(
          "What Ops may see and change, and how much it may do alone on each environment, is on the Access tab.",
        )}
      </p>
    </div>
  );
}
