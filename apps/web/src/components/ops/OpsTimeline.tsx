import type { OpsJobDetail, OpsMessage, OpsTrailKind } from "@zelyq/core";
import {
  AlertTriangle,
  Ban,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  Flag,
  History,
  Info,
  ListChecks,
  Loader2,
  Search,
  Timer,
  Wrench,
  XCircle,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { formatDuration, formatTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { buildTimeline, type TrailLine, type Work } from "../../lib/ops-timeline";
import { formatRelative } from "../../lib/vault";
import { Markdown } from "../Markdown";
import { Pressable } from "../ui";

/**
 * The Ops conversation, read like a colleague's work log: each answer carries the work behind it
 * (folded: "Worked for 12 s · 5 steps"), and while Ops works a live line says what it is doing
 * now, or that it is thinking, with the time running.
 */
export function OpsTimeline({ job, plan }: { job: OpsJobDetail; plan: ReactNode }) {
  const timeline = buildTimeline(job);
  return (
    <>
      {timeline.earlier && <WorkBlock work={timeline.earlier} earlier />}
      {timeline.items.map((item) => {
        if (item.type === "plan") return plan ? <div key="plan">{plan}</div> : null;
        if (item.type === "work") return <OpsTurn key={item.key} work={item.work} />;
        if (item.type === "event") return <EventRow key={item.message.id} message={item.message} />;
        return item.message.role === "ops" ? (
          <OpsTurn key={item.message.id} message={item.message} work={item.work} />
        ) : (
          <PersonMessage key={item.message.id} message={item.message} />
        );
      })}
      {job.working ? (
        <LiveWork job={job} work={timeline.current} />
      ) : (
        timeline.current && <OpsTurn work={timeline.current} />
      )}
    </>
  );
}

function OpsAvatar({ busy = false }: { busy?: boolean }) {
  return (
    <span
      aria-hidden
      className={`flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary ${busy ? "ops-avatar-busy" : ""}`}
    >
      <Bot size={14} strokeWidth={2} />
    </span>
  );
}

function PersonMessage({ message }: { message: OpsMessage }) {
  return (
    <div className="flex flex-col items-end gap-0.5 self-end" style={{ maxWidth: "85%" }}>
      <p className="px-1 text-2xs text-fg-muted">
        <span className="font-medium text-fg-secondary">{message.author ?? t("You")}</span>{" "}
        <time dateTime={message.at} title={formatTime(message.at)}>
          {formatRelative(message.at)}
        </time>
      </p>
      <div className="rounded-2xl rounded-tr-sm bg-primary/10 px-3 py-2 text-sm text-fg">
        <p className="whitespace-pre-wrap break-words">{message.text}</p>
      </div>
    </div>
  );
}

/** One answer from Ops: the work that led to it, folded, then what it said. */
function OpsTurn({ message, work }: { message?: OpsMessage; work?: Work | null }) {
  return (
    <div className="group flex items-start gap-2.5">
      <OpsAvatar />
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-2xs text-fg-muted">
          <span className="font-medium text-fg-secondary">{t("Ops")}</span>
          {message && (
            <time dateTime={message.at} title={formatTime(message.at)}>
              {formatRelative(message.at)}
            </time>
          )}
          {message && <CopyButton text={message.text} />}
        </p>
        {work && <WorkBlock work={work} />}
        {message && (
          <div className="mt-1 text-sm">
            <Markdown>{message.text}</Markdown>
          </div>
        )}
      </div>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Pressable
      aria-label={copied ? t("Copied") : t("Copy reply")}
      title={copied ? t("Copied") : t("Copy reply")}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => undefined);
      }}
      className="ml-auto rounded p-0.5 text-fg-muted opacity-0 transition-opacity hover:bg-surface-subtle hover:text-fg group-hover:opacity-100 focus-visible:opacity-100"
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </Pressable>
  );
}

/** A number with its icon; the words are for the tooltip and screen readers. */
function Stat({
  icon: Icon,
  value,
  label,
  tone = "",
}: {
  icon: typeof Clock;
  value: string | number;
  label: string;
  tone?: string;
}) {
  return (
    <span className={`inline-flex items-center gap-1 tabular-nums ${tone}`} title={label}>
      <Icon size={12} strokeWidth={2} aria-hidden className="shrink-0" />
      <span aria-hidden>{value}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

function tookOf(work: Work): number | null {
  const took =
    work.from && work.to ? new Date(work.to).getTime() - new Date(work.from).getTime() : null;
  return took !== null && took >= 1000 ? took : null;
}

/** The work behind an answer, folded until opened (like a build log): ⏱ 10 s · ☑ 2 · ✕ 1. */
function WorkBlock({ work, earlier = false }: { work: Work; earlier?: boolean }) {
  const [open, setOpen] = useState(false);
  const took = tookOf(work);
  const steps = work.steps === 1 ? t("1 step") : t("{count} steps", { count: work.steps });
  return (
    <div className="mt-1">
      <Pressable
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-2.5 rounded-md border border-transparent py-0.5 pr-1.5 pl-0.5 text-2xs text-fg-muted transition-colors hover:border-border-default hover:bg-surface-subtle hover:text-fg-secondary"
      >
        <ChevronRight
          size={12}
          strokeWidth={2}
          aria-hidden
          className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
        />
        {earlier && <Stat icon={History} value="" label={t("Earlier work")} />}
        {took !== null && (
          <Stat
            icon={Clock}
            value={formatDuration(took)}
            label={t("Worked for {duration}", { duration: formatDuration(took) })}
          />
        )}
        <Stat icon={ListChecks} value={work.steps} label={steps} />
        {work.failed > 0 && (
          <Stat
            icon={XCircle}
            value={work.failed}
            label={t("{count} did not work", { count: work.failed })}
            tone="text-danger"
          />
        )}
      </Pressable>
      {open && <TrailList lines={work.lines} />}
    </div>
  );
}

/** What an icon in the work log stands for (its tooltip). */
function kindWord(kind: OpsTrailKind): string {
  if (kind === "plan") return t("Planned");
  if (kind === "change") return t("Changed");
  if (kind === "finish") return t("Finished");
  if (kind === "note") return t("Note");
  return t("Looked");
}

const KIND_ICON: Record<OpsTrailKind, typeof Search> = {
  look: Search,
  plan: ListChecks,
  change: Wrench,
  finish: Flag,
  note: Info,
};

function TrailList({ lines, running }: { lines: TrailLine[]; running?: ReactNode }) {
  return (
    <ol className="mt-1 ml-1.5 flex flex-col border-l border-border-default pl-3">
      {lines.map((line, index) => {
        const Icon = line.ok === false ? XCircle : KIND_ICON[line.kind];
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed record, in order
          <li key={index} className="flex items-center gap-2 py-0.5 text-xs">
            <span title={line.ok === false ? t("Did not work") : kindWord(line.kind)}>
              <Icon
                size={12}
                strokeWidth={2}
                aria-label={line.ok === false ? t("Did not work") : kindWord(line.kind)}
                className={`shrink-0 ${line.ok === false ? "text-danger" : line.kind === "change" && line.ok ? "text-success" : "text-fg-muted"}`}
              />
            </span>
            <span
              className={`min-w-0 flex-1 truncate ${line.ok === false ? "text-danger" : "text-fg-secondary"}`}
              title={line.text}
            >
              {line.text}
              {line.times > 1 && <span className="text-fg-muted"> ×{line.times}</span>}
            </span>
            {line.ms !== null && (
              <span className="shrink-0 font-mono text-2xs text-fg-muted tabular-nums">
                {formatDuration(line.ms)}
              </span>
            )}
          </li>
        );
      })}
      {running}
    </ol>
  );
}

/** Seconds since a moment, ticking while shown. */
function useSince(since: string | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  return since ? Math.max(0, now - new Date(since).getTime()) : 0;
}

/** Ops at work right now: what it is doing (or that it is thinking), and what it did so far. */
function LiveWork({ job, work }: { job: OpsJobDetail; work: Work | null }) {
  const action = job.now?.action ?? null;
  const elapsed = useSince(job.now?.since ?? null);
  const step = useSince(action?.since ?? null);
  const label = action ? action.text : t("Thinking");
  return (
    <div className="flex items-start gap-2.5">
      <OpsAvatar busy />
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-2xs text-fg-muted">
          <span className="font-medium text-fg-secondary">{t("Ops")}</span>
          {job.now && (
            // Ticks every second: seen, not read out each time.
            <span aria-hidden className="inline-flex">
              <Stat
                icon={Timer}
                value={formatDuration(elapsed)}
                label={t("Working for {duration}", { duration: formatDuration(elapsed) })}
              />
            </span>
          )}
        </p>
        {/* What it did so far, then what it is doing now, at the bottom: a log that grows. */}
        <TrailList
          lines={work?.lines ?? []}
          running={
            <li className="flex items-center gap-2 py-0.5 text-sm" aria-live="polite">
              {action ? (
                <>
                  <Loader2 size={12} aria-hidden className="shrink-0 animate-spin text-primary" />
                  <span className="ops-shimmer min-w-0 flex-1 truncate">{label}…</span>
                </>
              ) : (
                // Thinking: a brain that breathes and three dots, no words (they are for readers).
                <span className="flex items-center gap-1.5" title={label}>
                  <Brain size={14} strokeWidth={2} aria-hidden className="ops-brain shrink-0" />
                  <span className="ops-thinking-dots" aria-hidden>
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="sr-only">{label}</span>
                </span>
              )}
              {action && step >= 2000 && (
                <span
                  aria-hidden
                  className="shrink-0 font-mono text-2xs text-fg-muted tabular-nums"
                >
                  {formatDuration(step)}
                </span>
              )}
            </li>
          }
        />
      </div>
    </div>
  );
}

/** Something that happened in the conversation, not said: an approval, a stop, a problem. */
function EventRow({ message }: { message: OpsMessage }) {
  const text = message.text;
  const tone = /could not|failed|limit|paused/i.test(text)
    ? "danger"
    : /approved|confirmed/i.test(text)
      ? "success"
      : /stopped|rejected/i.test(text)
        ? "muted"
        : "info";
  const Icon =
    tone === "danger"
      ? AlertTriangle
      : tone === "success"
        ? CheckCircle2
        : tone === "muted"
          ? Ban
          : Info;
  return (
    <div className="flex items-center gap-2 text-2xs text-fg-muted" role="note">
      <span className="h-px flex-1 bg-border-default" />
      <span
        className={`flex max-w-[85%] items-center gap-1.5 rounded-full border px-2.5 py-1 ${
          tone === "danger"
            ? "border-danger/40 text-danger"
            : tone === "success"
              ? "border-border-default text-fg-secondary"
              : "border-border-default"
        }`}
      >
        <Icon
          size={12}
          className={`shrink-0 ${tone === "success" ? "text-success" : ""}`}
          strokeWidth={2}
        />
        <span className="min-w-0">{text}</span>
        <time
          dateTime={message.at}
          className="shrink-0 text-fg-muted"
          title={formatTime(message.at)}
        >
          · {formatRelative(message.at)}
        </time>
      </span>
      <span className="h-px flex-1 bg-border-default" />
    </div>
  );
}
