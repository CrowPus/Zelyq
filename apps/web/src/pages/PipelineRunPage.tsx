import { useMutation, useQuery } from "@tanstack/react-query";
import {
  type RunApproval,
  type RunLogLine,
  type RunStep,
  summariseStages,
  type TestSummary,
} from "@zelyq/core";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileDown,
  GitBranch,
  Hand,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Square,
  UserRound,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AppShell } from "../components/AppShell";
import { InstallOnPhone } from "../components/pipelines/InstallOnPhone";
import { QueueNotice } from "../components/pipelines/QueueNotice";
import { RunDiagram } from "../components/pipelines/RunDiagram";
import { StatusIcon } from "../components/pipelines/Stages";
import { StoreBuilds } from "../components/pipelines/StoreBuilds";
import {
  Badge,
  Button,
  buttonClass,
  EmptyState,
  IconButton,
  Input,
  PageBody,
  RelativeTime,
  Spinner,
  toast,
} from "../components/ui";
import { useActiveTeam } from "../hooks/useActiveTeam";
import { api } from "../lib/api";
import { formatDateTime } from "../lib/format";
import { t, translateServerMessage } from "../lib/i18n";
import { duration, formatBytes, RUN_STATUS, TRIGGER_WORDS } from "../lib/pipelines";
import { teamHref } from "../lib/routes";
import { vaultErrorMessage } from "../lib/vault";

/** Colour codes some tools print even when asked not to. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

/**
 * One run, the way CI tools show it: the stages as boxes joined by arrows,
 * and under the chosen stage its steps, each opening onto its own log.
 *
 * The log is read in pages after the last line seen, so a long run never
 * sends its whole log twice.
 */
export function PipelineRunPage() {
  const { id = "", runId = "" } = useParams();
  const { team } = useActiveTeam();
  const teamId = team?.id ?? "";
  const navigate = useNavigate();
  const [lines, setLines] = useState<RunLogLine[]>([]);
  const [done, setDone] = useState(false);
  const lastSeq = useRef(0);

  const run = useQuery({
    queryKey: ["pipeline-run", teamId, runId],
    queryFn: () => api.pipelines.run(teamId, runId),
    enabled: Boolean(team),
    refetchInterval: (query) =>
      ["queued", "running", "waiting"].includes(query.state.data?.run.status ?? "queued")
        ? 1500
        : false,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when another run is opened
  useEffect(() => {
    setLines([]);
    setDone(false);
    lastSeq.current = 0;
  }, [runId]);

  useEffect(() => {
    if (!team || done) return;
    let stopped = false;
    const poll = async () => {
      while (!stopped) {
        try {
          const page = await api.pipelines.logs(teamId, runId, lastSeq.current);
          if (page.lines.length > 0) {
            lastSeq.current = page.lines[page.lines.length - 1]?.seq ?? lastSeq.current;
            setLines((current) => [...current, ...page.lines]);
          }
          if (page.done) {
            setDone(true);
            return;
          }
          if (page.lines.length >= 2000) continue;
        } catch {
          // A blip in the connection: try again shortly.
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    };
    void poll();
    return () => {
      stopped = true;
    };
  }, [team, teamId, runId, done]);

  const cancel = useMutation({ mutationFn: () => api.pipelines.cancel(teamId, runId) });
  const rerun = useMutation({
    mutationFn: (stage: number | null) => api.pipelines.rerun(teamId, runId, stage),
    onSuccess: ({ run: next }) => navigate(teamHref(`/pipelines/${id}/runs/${next.id}`)),
  });

  const detail = run.data?.run;
  const steps = useMemo(() => detail?.steps ?? [], [detail]);
  const stages = useMemo(() => summariseStages(steps), [steps]);
  const byStep = useMemo(() => {
    const map = new Map<string, RunLogLine[]>();
    for (const line of lines) {
      if (!line.stepId) continue;
      map.set(line.stepId, [...(map.get(line.stepId) ?? []), line]);
    }
    return map;
  }, [lines]);
  const runLines = useMemo(() => lines.filter((line) => !line.stepId), [lines]);

  // The stage on show follows the run (running, else failed, else the last
  // that ran) until someone clicks one.
  const [picked, setPicked] = useState<number | null>(null);
  const automatic =
    stages.find((stage) => stage.status === "running")?.index ??
    stages.find((stage) => ["failed", "timed_out", "cancelled"].includes(stage.status))?.index ??
    [...stages].reverse().find((stage) => stage.status !== "skipped" && stage.status !== "pending")
      ?.index ??
    stages[0]?.index ??
    null;
  const selected = picked ?? automatic;
  const [query, setQuery] = useState("");
  // The stages one by one, or the whole log in order, on the page (no download needed).
  const [view, setView] = useState<"stages" | "full">("stages");
  // Where the run went wrong: the first failed step, shown at the top and scrolled to.
  const failure = steps.find((step) => step.status === "failed" || step.status === "timed_out");
  const [focus, setFocus] = useState(0);
  /** A step picked in the diagram: its log opens and comes into view. */
  const [opened, setOpened] = useState<{ id: string | null; count: number }>({
    id: null,
    count: 0,
  });

  if (run.isLoading || !detail) {
    return (
      <AppShell
        crumbs={[{ label: t("Pipelines"), to: teamHref("/pipelines") }, { label: t("Run") }]}
      >
        {run.isLoading ? (
          <div className="p-6">
            <Spinner />
          </div>
        ) : (
          <EmptyState
            title={t("Not found")}
            description={t("This run is not in the team you have chosen.")}
          />
        )}
      </AppShell>
    );
  }

  const status = RUN_STATUS[detail.status];
  const active = ["queued", "running", "waiting"].includes(detail.status);
  const stageSteps = steps.filter((step) => step.stageIndex === selected);
  const firstStepSeq = lines.find((line) => line.stepId)?.seq ?? Number.POSITIVE_INFINITY;
  const setupLines = runLines.filter((line) => line.seq < firstStepSeq);
  const finishLines = runLines.filter((line) => line.seq > firstStepSeq);
  // The run's last lines, less what the error above already says.
  const lastWords = lines
    .slice(-15)
    .filter((line) => line.text.trim() && line.text.trim() !== detail.error?.trim());

  return (
    <AppShell
      crumbs={[
        { label: t("Pipelines"), to: teamHref("/pipelines") },
        { label: detail.pipelineName, to: teamHref(`/pipelines/${id}`) },
        { label: `#${detail.number}` },
      ]}
    >
      <PageBody width="standard">
        <header className="mb-4 flex flex-wrap items-start gap-3">
          <span className="mt-1">
            <StatusIcon status={detail.status} size={22} />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-semibold text-fg">
              {detail.pipelineName}{" "}
              <span className="font-mono font-normal text-fg-secondary">#{detail.number}</span>
            </h1>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-secondary">
              <Badge tone={status.tone}>{status.label}</Badge>
              <span className="flex items-center gap-1">
                {detail.triggeredBy ? <UserRound size={12} /> : <GitBranch size={12} />}
                {detail.triggeredBy ? detail.triggeredBy.name : TRIGGER_WORDS[detail.trigger]}
              </span>
              {detail.upstream && (
                <Link
                  to={teamHref(
                    `/pipelines/${detail.upstream.pipelineId}/runs/${detail.upstream.id}`,
                  )}
                  className="text-info hover:underline"
                >
                  {t("started by {pipelineName} #{number}", {
                    pipelineName: detail.upstream.pipelineName,
                    number: detail.upstream.number,
                  })}
                </Link>
              )}
              {Object.entries(detail.inputs).map(([name, value]) => (
                <span key={name} className="rounded bg-surface-subtle px-1.5 font-mono">
                  {name}={value}
                </span>
              ))}
              {detail.runner && (
                <span className="flex items-center gap-1">
                  <Server size={12} /> {detail.runner}
                </span>
              )}
              <RelativeTime value={detail.createdAt} />
              {detail.startedAt && (
                <span>
                  {t("took {startedAt}", {
                    startedAt: duration(detail.startedAt, detail.finishedAt),
                  })}
                </span>
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              icon={<ScrollText size={13} />}
              aria-pressed={view === "full"}
              className={view === "full" ? "border-border-strong bg-surface-active" : ""}
              onClick={() => setView(view === "full" ? "stages" : "full")}
            >
              {view === "full" ? t("Back to stages") : t("Full log")}
            </Button>
            <a
              href={`/api/teams/${teamId}/pipeline-runs/${runId}/log.txt`}
              className={buttonClass()}
            >
              <FileDown size={13} />
              {t("Download log")}
            </a>
            {active ? (
              <Button
                variant="danger"
                icon={<Square size={13} />}
                disabled={cancel.isPending}
                onClick={() => cancel.mutate()}
              >
                {t("Cancel")}
              </Button>
            ) : (
              <Button
                variant="primary"
                icon={<RotateCw size={13} />}
                disabled={rerun.isPending}
                onClick={() => rerun.mutate(null)}
              >
                {t("Run again")}
              </Button>
            )}
          </div>
        </header>

        <dl className="mb-5 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border-default bg-border-default sm:grid-cols-3 lg:grid-cols-5">
          {[
            {
              label: t("Status"),
              value: (
                <span className="flex items-center gap-1.5">
                  <StatusIcon status={detail.status} /> {status.label}
                </span>
              ),
            },
            {
              label: t("Duration"),
              value: detail.startedAt
                ? duration(detail.startedAt, detail.finishedAt)
                : t("Not started"),
            },
            {
              label: t("Started"),
              value: <RelativeTime value={detail.startedAt ?? detail.createdAt} />,
            },
            {
              label: t("Triggered by"),
              value: detail.triggeredBy ? detail.triggeredBy.name : TRIGGER_WORDS[detail.trigger],
            },
            {
              label: t("Steps"),
              value: t("{passed} of {total} passed", {
                passed: steps.filter((step) => step.status === "passed").length,
                total: steps.length,
              }),
            },
          ].map((item, index, all) => (
            <div
              key={item.label}
              // The last fills the row when the columns do not divide evenly.
              className={`min-w-0 bg-surface px-4 py-3 ${index === all.length - 1 ? "col-span-2 lg:col-span-1" : ""}`}
            >
              <dt className="text-xs text-fg-muted">{item.label}</dt>
              <dd className="mt-1 truncate text-sm font-medium text-fg">{item.value}</dd>
            </div>
          ))}
        </dl>

        {detail.status === "queued" && <QueueNotice queue={detail.queue} />}

        {detail.error && (
          <p className="mb-3 rounded-md border border-danger/30 bg-danger-subtle p-2 text-xs text-danger">
            {translateServerMessage(detail.error)}
          </p>
        )}
        {(cancel.error || rerun.error) && (
          <p className="mb-3 text-xs text-danger">
            {vaultErrorMessage(cancel.error ?? rerun.error)}
          </p>
        )}

        {detail.approvals
          .filter((approval) => !approval.decision && detail.status === "waiting")
          .map((approval) => (
            <ApprovalBox
              key={approval.id}
              teamId={teamId}
              runId={runId}
              approval={approval}
              onAnswered={() => void run.refetch()}
            />
          ))}

        {failure && (
          <button
            type="button"
            onClick={() => {
              setPicked(failure.stageIndex);
              setFocus((count) => count + 1);
            }}
            className="mb-3 flex w-full items-center gap-2 rounded-md border border-danger/40 bg-danger-subtle px-3 py-2 text-left text-sm hover:border-danger"
          >
            <StatusIcon status={failure.status} />
            <span className="min-w-0 flex-1 truncate">
              {failure.status === "timed_out" ? t("Timed out at ") : t("Failed at ")}
              <span className="font-medium">
                {failure.stage} › {failure.name}
              </span>
              {failure.exitCode !== null && failure.exitCode !== 0 && (
                <span className="font-mono text-xs text-danger">
                  {" "}
                  {t("exit {exitCode}", { exitCode: failure.exitCode })}
                </span>
              )}
            </span>
            <span className="text-xs text-fg-secondary">{t("Show the error")}</span>
          </button>
        )}

        {/* Failed, but no step reports it (the machine could not be reached, a stage failed
              before its steps): the run's own last lines carry the reason. Shown only when they
              say more than the error above. */}
        {!failure && ["failed", "timed_out"].includes(detail.status) && lastWords.length > 0 && (
          <section className="mb-3 overflow-hidden rounded-md border border-danger/40">
            <p className="flex items-center gap-2 bg-danger-subtle px-3 py-2 text-sm">
              <StatusIcon status={detail.status} />
              {t("Where it went wrong: the run’s last lines")}
            </p>
            <LogLines lines={lastWords} query="" follow />
          </section>
        )}

        {/* A run that could not start (no file at that commit) has no steps to show. */}
        {stages.length > 0 && (
          <section className="mb-4">
            <RunDiagram
              stages={stages}
              steps={steps}
              groups={detail?.stageGroups ?? []}
              needs={detail?.stageNeeds ?? null}
              selected={selected}
              onSelectStage={setPicked}
              onSelectStep={(step) => {
                setPicked(step.stageIndex);
                setView("stages");
                setOpened({ id: step.id, count: opened.count + 1 });
              }}
            />
          </section>
        )}

        {detail.artifacts.length > 0 && (
          <section className="mb-4 flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium">{t("Artifacts")}</span>
            {detail.artifacts.map((artifact) => (
              <span key={artifact.id} className="flex items-center gap-1">
                <a
                  href={api.pipelines.artifactUrl(teamId, artifact.id)}
                  className="flex items-center gap-1 rounded border border-border-default px-2 py-1 hover:bg-surface-hover"
                >
                  <Download size={12} /> {artifact.name}
                  <span className="text-fg-muted">{formatBytes(artifact.sizeBytes)}</span>
                </a>
                {(artifact.installable?.length ?? 0) > 0 && (
                  <InstallOnPhone teamId={teamId} artifact={artifact} />
                )}
              </span>
            ))}
          </section>
        )}

        <StoreBuilds
          teamId={teamId}
          runId={detail.id}
          runPassed={detail.status === "passed"}
          builds={detail.storeBuilds ?? []}
        />

        <RunTests steps={steps} onShow={(stageIndex) => setPicked(stageIndex)} />

        {view === "full" && (
          <FullLog
            lines={lines}
            steps={steps}
            done={done}
            failed={["failed", "timed_out"].includes(detail.status)}
          />
        )}

        {view === "stages" && stages.length > 0 && (
          <section className="rounded-md border border-border-default">
            <div className="flex flex-wrap items-center gap-2 border-b border-border-default px-3 py-2">
              <h2 className="flex-1 text-sm font-semibold">
                {stages.find((stage) => stage.index === selected)?.name ?? t("Steps")}
              </h2>
              {!active && selected !== null && selected > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<RotateCw size={12} />}
                  onClick={() => rerun.mutate(selected)}
                >
                  {t("Run again from this stage")}
                </Button>
              )}
              <div className="relative w-56">
                <Search
                  size={12}
                  className="pointer-events-none absolute top-2 left-2 text-fg-muted"
                />
                <Input
                  aria-label={t("Search the log")}
                  placeholder={t("Search the log")}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  className="h-7 pl-6 text-xs"
                />
              </div>
            </div>

            {selected === stages[0]?.index && setupLines.length > 0 && (
              <LogSection
                title={t("Set up")}
                lines={setupLines}
                query={query}
                defaultOpen={false}
              />
            )}
            {stageSteps.map((step) => (
              <StepSection
                key={step.id}
                step={step}
                lines={byStep.get(step.id) ?? []}
                query={query}
                focus={
                  step.id === opened.id
                    ? opened.count + 1000
                    : step.id === failure?.id && !active
                      ? focus + 1
                      : 0
                }
              />
            ))}
            {selected === stages[stages.length - 1]?.index && finishLines.length > 0 && (
              <LogSection
                title={t("Finish")}
                lines={finishLines}
                query={query}
                defaultOpen={false}
              />
            )}
          </section>
        )}

        <p className="mt-3">
          <Link
            to={teamHref(`/pipelines/${id}`)}
            className="text-xs text-fg-secondary hover:underline"
          >
            {t("All runs of {pipelineName}", { pipelineName: detail.pipelineName })}
          </Link>
        </p>
      </PageBody>
    </AppShell>
  );
}

/** A step: a row that opens onto its own log. Running and failed steps open by themselves. */
function StepSection({
  step,
  lines,
  query,
  focus = 0,
}: {
  step: RunStep;
  lines: RunLogLine[];
  query: string;
  /** Above 0: this is where the run failed; scroll to it (again, each time it grows). */
  focus?: number;
}) {
  const failed = step.status === "failed" || step.status === "timed_out";
  const wantsOpen = step.status === "running" || failed;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focus > 0) {
      setToggled(true);
      row.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [focus]);
  const matches = query ? lines.some((line) => matchLine(line, query)) : false;
  const open = toggled ?? (wantsOpen || matches);
  const canOpen = step.status !== "skipped" && step.status !== "pending";

  return (
    <div ref={row} className="scroll-mt-4 border-b border-border-default last:border-b-0">
      <button
        type="button"
        disabled={!canOpen}
        onClick={() => setToggled(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-surface-hover disabled:cursor-default disabled:hover:bg-transparent"
      >
        {canOpen ? (
          open ? (
            <ChevronDown size={14} className="text-fg-muted" />
          ) : (
            <ChevronRight size={14} className="text-fg-muted" />
          )
        ) : (
          <span className="w-3.5" />
        )}
        <StatusIcon status={step.status} />
        <span
          className={`min-w-0 flex-1 truncate ${step.status === "skipped" ? "text-fg-muted" : ""}`}
        >
          {step.name}
        </span>
        {step.attempt > 1 && (
          <span className="text-2xs text-fg-muted" title={t("It was tried again after failing")}>
            {t("attempt {attempt}", { attempt: step.attempt })}
          </span>
        )}
        {step.exitCode !== null && step.exitCode !== 0 && (
          <span className="font-mono text-2xs text-danger">
            {t("exit {exitCode}", { exitCode: step.exitCode })}
          </span>
        )}
        {step.tests && (
          <span className="text-2xs">
            <span className="text-success">
              {t("{passed} passed", { passed: step.tests.passed })}
            </span>
            {step.tests.failed > 0 && (
              <span className="text-danger">
                {" "}
                {t("· {failed} failed", { failed: step.tests.failed })}
              </span>
            )}
            {step.tests.skipped > 0 && (
              <span className="text-fg-muted">
                {" "}
                {t("· {skipped} skipped", { skipped: step.tests.skipped })}
              </span>
            )}
          </span>
        )}
        <span className="text-xs text-fg-muted">
          {step.status === "skipped" ? t("skipped") : duration(step.startedAt, step.finishedAt)}
        </span>
      </button>
      {open && Object.keys(step.outputs).length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 px-10 pb-2 text-xs">
          {Object.entries(step.outputs).map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="font-mono text-fg-muted">{name}</dt>
              <dd className="min-w-0 truncate font-mono">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {open && step.tests && step.tests.failures.length > 0 && <TestFailures tests={step.tests} />}
      {step.child && (
        <Link
          to={teamHref(`/pipelines/${step.child.pipelineId}/runs/${step.child.id}`)}
          className="block px-10 pb-2 text-xs text-info hover:underline"
        >
          {t("→ the run it started: #{number}", { number: step.child.number })}
        </Link>
      )}
      {open && canOpen && (
        // A failed step's log opens at its end, where the error is.
        <LogLines lines={lines} query={query} follow={step.status === "running" || failed} />
      )}
    </div>
  );
}

/** The failing tests of a step's report, each opening onto what it said. */
/**
 * Every test report of the run in one place: the totals, and each failed
 * test with the step it came from. Opens by itself when something failed.
 */
function RunTests({ steps, onShow }: { steps: RunStep[]; onShow: (stageIndex: number) => void }) {
  const reported = steps.filter((step) => step.tests);
  if (reported.length === 0) return null;
  const total = (key: "passed" | "failed" | "skipped") =>
    reported.reduce((sum, step) => sum + (step.tests?.[key] ?? 0), 0);
  const failed = total("failed");
  return (
    <details open={failed > 0} className="mb-4 rounded-md border border-border-default text-xs">
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm">
        <span className="font-semibold">{t("Tests")}</span>
        <span className="text-success">{t("{passed} passed", { passed: total("passed") })}</span>
        {failed > 0 && <span className="text-danger">{t("· {failed} failed", { failed })}</span>}
        {total("skipped") > 0 && (
          <span className="text-fg-muted">
            · {total("skipped")} {t("skipped")}
          </span>
        )}
        <span className="text-fg-muted">
          {t("· from {reportedCount, plural, one {# step} other {# steps}}", {
            reportedCount: reported.length,
          })}
        </span>
      </summary>
      {failed > 0 && (
        <ul className="divide-y divide-border-default border-t border-border-default">
          {reported.flatMap((step) =>
            (step.tests?.failures ?? []).map((failure, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: a report may list the same test twice
                key={`${step.id}-${failure.suite}-${failure.name}-${index}`}
                className="px-3 py-1.5"
              >
                <details>
                  <summary className="cursor-pointer">
                    <span className="font-medium">{failure.name}</span>
                    {failure.suite && <span className="text-fg-muted"> · {failure.suite}</span>}
                    <button
                      type="button"
                      onClick={(event) => {
                        event.preventDefault();
                        onShow(step.stageIndex);
                      }}
                      className="ml-2 text-info hover:underline"
                    >
                      {step.stage} › {step.name}
                    </button>
                    {failure.message && (
                      <span className="block truncate text-danger">{failure.message}</span>
                    )}
                  </summary>
                  {failure.details && (
                    <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap font-mono text-2xs text-fg-secondary">
                      {failure.details}
                    </pre>
                  )}
                </details>
              </li>
            )),
          )}
        </ul>
      )}
    </details>
  );
}

function TestFailures({ tests }: { tests: TestSummary }) {
  return (
    <div className="mx-10 mb-2 rounded-md border border-border-default">
      <p className="border-b border-border-default px-3 py-1.5 text-xs font-medium">
        {t("Failed tests")}
      </p>
      <ul className="divide-y divide-border-default">
        {tests.failures.map((failure, index) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: a report may list the same test twice
            key={`${failure.suite}-${failure.name}-${index}`}
            className="px-3 py-1.5 text-xs"
          >
            <details>
              <summary className="cursor-pointer">
                <span className="font-medium">{failure.name}</span>
                {failure.suite && <span className="text-fg-muted"> · {failure.suite}</span>}
                {failure.message && (
                  <span className="block truncate text-danger">{failure.message}</span>
                )}
              </summary>
              {failure.details && (
                <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap font-mono text-2xs text-fg-secondary">
                  {failure.details}
                </pre>
              )}
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}

function LogSection({
  title,
  lines,
  query,
  defaultOpen,
}: {
  title: string;
  lines: RunLogLine[];
  query: string;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-b border-border-default last:border-b-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-fg-secondary hover:bg-surface-hover"
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        {title}
      </button>
      {open && <LogLines lines={lines} query={query} follow={false} />}
    </div>
  );
}

function matchLine(line: RunLogLine, query: string): boolean {
  return line.text.toLowerCase().includes(query.toLowerCase());
}

/**
 * The whole run's log, in order, on the page: a heading where each stage and
 * step begins, lines numbered from the top, a search, and the end in view when
 * the run failed (that is where the reason is).
 */
function FullLog({
  lines,
  steps,
  done,
  failed,
}: {
  lines: RunLogLine[];
  steps: RunStep[];
  done: boolean;
  failed: boolean;
}) {
  const [query, setQuery] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const stepOf = new Map(steps.map((step) => [step.id, step]));
  // Line numbers count what is shown in the log, not the heading lines folded into headings.
  const numbers = new Map<number, number>();
  {
    let count = 0;
    let last: string | null | undefined;
    for (const line of lines) {
      const folded =
        line.stepId !== last &&
        Boolean(line.stepId) &&
        line.stream === "system" &&
        line.text.includes(" › ");
      last = line.stepId;
      if (!folded) numbers.set(line.seq, ++count);
    }
  }
  const shown = query ? lines.filter((line) => matchLine(line, query)) : lines;
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the end while it grows, or when it failed
  useEffect(() => {
    if (box.current && (failed || !done)) box.current.scrollTop = box.current.scrollHeight;
  }, [lines.length, failed, done]);
  let previous: string | null | undefined;
  return (
    <section className="rounded-md border border-border-default">
      <div className="flex flex-wrap items-center gap-2 border-b border-border-default px-3 py-2">
        <h2 className="flex-1 text-sm font-semibold">
          {t("Full log {part}", {
            part: (
              <span className="font-normal text-fg-muted">
                {t("· {lineCount} lines", { lineCount: lines.length })}
              </span>
            ),
          })}
        </h2>
        <CopyLog lines={shown} />
        <div className="relative w-full sm:w-64">
          <Search
            size={12}
            className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-fg-muted"
          />
          <Input
            aria-label={t("Search the full log")}
            placeholder={t("Search the full log")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-7 pl-6 text-xs"
          />
        </div>
      </div>
      <div
        ref={box}
        className="max-h-[75vh] overflow-auto bg-surface-subtle py-1 font-mono text-2xs leading-[1.6]"
      >
        {shown.length === 0 ? (
          <p className="px-4 py-1 text-fg-muted">
            {query ? t("No matching lines.") : done ? t("No output.") : t("Waiting for output…")}
          </p>
        ) : (
          shown.map((line, index) => {
            const heading =
              line.stepId !== previous
                ? line.stepId
                  ? (() => {
                      const step = stepOf.get(line.stepId);
                      return step ? `${step.stage} › ${step.name}` : t("Step");
                    })()
                  : t("Run")
                : null;
            previous = line.stepId;
            const step = line.stepId ? stepOf.get(line.stepId) : undefined;
            const bad = step?.status === "failed" || step?.status === "timed_out";
            // The step's own first line ("Build › npm ci") is its heading already: not repeated.
            const isOwnHeading =
              Boolean(heading) &&
              Boolean(line.stepId) &&
              line.stream === "system" &&
              line.text.includes(" › ");
            return (
              <div key={line.seq}>
                {heading && (
                  <p
                    className={`sticky top-0 mt-1 border-y border-border-default px-3 py-0.5 font-sans text-xs font-medium ${
                      bad ? "bg-danger-subtle text-danger" : "bg-surface text-fg-secondary"
                    }`}
                  >
                    {heading}
                    {bad ? t(" — failed") : ""}
                  </p>
                )}
                {!isOwnHeading && (
                  <div className="flex hover:bg-surface-hover">
                    <span className="w-14 shrink-0 pr-3 text-right text-fg-muted select-none">
                      {numbers.get(line.seq) ?? index + 1}
                    </span>
                    <span
                      className={`min-w-0 flex-1 pr-3 break-all whitespace-pre-wrap ${
                        line.stream === "system"
                          ? "font-semibold text-fg-secondary"
                          : line.stream === "err"
                            ? "text-warning"
                            : "text-fg"
                      }`}
                    >
                      {highlight(line.text.replace(ANSI, ""), query) || " "}
                    </span>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

/** A step's log with line numbers; while the step runs it stays scrolled to the end. */
function LogLines({
  lines,
  query,
  follow,
}: {
  lines: RunLogLine[];
  query: string;
  follow: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  // The step's own heading line ("Build › npm ci") is already the row above.
  const numbered = lines
    .filter(
      (line, index) => !(index === 0 && line.stream === "system" && line.text.includes(" › ")),
    )
    .map((line, index) => ({ line, number: index + 1 }));
  const shown = query ? numbered.filter(({ line }) => matchLine(line, query)) : numbered;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll as new lines arrive
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines.length, follow]);

  return (
    <div className="relative">
      {shown.length > 0 && (
        <CopyLog
          lines={shown.map(({ line }) => line)}
          className="absolute top-1 right-4 z-10 bg-surface-subtle"
        />
      )}
      <div
        ref={box}
        className="max-h-[60vh] overflow-auto bg-surface-subtle py-1 font-mono text-2xs leading-[1.6]"
      >
        {shown.length === 0 ? (
          <p className="px-4 py-1 text-fg-muted">
            {query ? t("No matching lines.") : t("No output.")}
          </p>
        ) : (
          shown.map(({ line, number }) => (
            <div key={line.seq} className="flex hover:bg-surface-hover">
              <span className="w-12 shrink-0 pr-3 text-right text-fg-muted select-none">
                {number}
              </span>
              <span
                className={`min-w-0 flex-1 pr-3 break-all whitespace-pre-wrap ${
                  line.stream === "system"
                    ? "font-semibold text-fg-secondary"
                    : line.stream === "err"
                      ? "text-warning"
                      : "text-fg"
                }`}
              >
                {highlight(line.text.replace(ANSI, ""), query) || " "}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/** Copies a log as plain text: the lines shown (a search narrows them), without colour codes. */
function CopyLog({ lines, className = "" }: { lines: RunLogLine[]; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <IconButton
      size="sm"
      label={copied ? t("Copied") : t("Copy log")}
      className={className}
      disabled={lines.length === 0}
      onClick={() =>
        navigator.clipboard
          .writeText(lines.map((line) => line.text.replace(ANSI, "")).join("\n"))
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => toast.error(t("Could not copy")))
      }
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </IconButton>
  );
}

function highlight(text: string, query: string) {
  if (!query) return text;
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-sm bg-warning-subtle text-fg">
        {text.slice(at, at + query.length)}
      </mark>
      {text.slice(at + query.length)}
    </>
  );
}

/** The open question of an approval step, with Approve and Reject for those who may answer. */
function ApprovalBox({
  teamId,
  runId,
  approval,
  onAnswered,
}: {
  teamId: string;
  runId: string;
  approval: RunApproval;
  onAnswered: () => void;
}) {
  const [comment, setComment] = useState("");
  const decide = useMutation({
    mutationFn: (decision: "approved" | "rejected") =>
      api.pipelines.decide(teamId, runId, approval.id, decision, comment.trim() || null),
    onSuccess: onAnswered,
  });
  const who =
    approval.approvers === "editors"
      ? t("Editors, admins and owners")
      : t("The team’s admins and owners");
  return (
    <section className="mb-4 rounded-md border border-warning/40 bg-warning-subtle p-4">
      <p className="flex items-center gap-2 text-sm font-semibold">
        <Hand size={16} /> {approval.message}
      </p>
      <p className="mt-1 text-xs text-fg-secondary">
        {approval.allowSelf
          ? t("{who} can answer. If nobody answers by {deadline}, the step times out.", {
              who,
              deadline: formatDateTime(approval.deadline),
            })
          : t(
              "{who} can answer, but not the person who started this run. If nobody answers by {deadline}, the step times out.",
              { who, deadline: formatDateTime(approval.deadline) },
            )}
      </p>
      {approval.canDecide ? (
        <div className="mt-3 grid gap-2">
          <Input
            aria-label={t("Comment")}
            placeholder={t("Comment (optional)")}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
          <div className="flex gap-2">
            <Button
              variant="primary"
              icon={<Check size={14} />}
              disabled={decide.isPending}
              onClick={() => decide.mutate("approved")}
            >
              {t("Approve")}
            </Button>
            <Button
              variant="danger"
              icon={<X size={14} />}
              disabled={decide.isPending}
              onClick={() => decide.mutate("rejected")}
            >
              {t("Reject")}
            </Button>
          </div>
          {decide.error && <p className="text-xs text-danger">{vaultErrorMessage(decide.error)}</p>}
        </div>
      ) : (
        <p className="mt-2 text-xs font-medium">{t("You cannot answer this one.")}</p>
      )}
    </section>
  );
}
