import type { ToolCall } from "@zelyq/core";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import {
  runningStep,
  type Shot,
  shotLabel,
  shotsOf,
  spoken,
  stepWords,
  workedMs,
} from "../lib/work-log";
import { Dialog, Pressable } from "./ui";

/**
 * The work behind a reply, folded: "Worked for 3 m 12 s · 14 steps", with the pictures the agent
 * took underneath. While it works, one line says what it is doing now. The raw steps open on a
 * click, for whoever wants them; the conversation itself stays clean.
 */
export function WorkLog({
  calls,
  streaming,
  since,
  projectId,
  children,
}: {
  calls: ToolCall[];
  streaming: boolean;
  /** When the reply began, for a finished one. */
  since?: string;
  projectId: string;
  /** The raw steps, shown when opened. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const stepsId = useId();
  const shots = shotsOf(calls);
  if (calls.length === 0) return null;

  return (
    <div className="mb-2.5">
      <Pressable
        aria-expanded={open}
        aria-controls={open ? stepsId : undefined}
        onClick={() => setOpen((value) => !value)}
        className="group flex w-full items-center gap-1.5 rounded-sm py-1 pr-1 text-left text-xs text-fg-secondary transition-colors hover:bg-surface-hover hover:text-fg"
      >
        <ChevronRight
          size={12}
          strokeWidth={2}
          className={`shrink-0 text-fg-muted transition-transform ${open ? "rotate-90" : ""}`}
        />
        {streaming ? <Working calls={calls} /> : <Worked calls={calls} since={since} />}
      </Pressable>
      {open && (
        <div id={stepsId} className="mt-1 mb-1 flex flex-col gap-px pl-1">
          {children}
        </div>
      )}
      {shots.length > 0 && <ShotStrip shots={shots} projectId={projectId} />}
    </div>
  );
}

function Worked({ calls, since }: { calls: ToolCall[]; since?: string }) {
  const ms = workedMs(calls, since);
  const failed = calls.filter((call) => call.isError).length;
  return (
    <span className="min-w-0 flex-1 truncate">
      {ms !== null
        ? t("Worked for {time} · {count, plural, one {# step} other {# steps}}", {
            time: spoken(ms),
            count: calls.length,
          })
        : t("{count, plural, one {# step} other {# steps}}", { count: calls.length })}
      {failed > 0 && (
        <span className="text-fg-muted">
          {" · "}
          {t("{failed, plural, one {# step failed} other {# steps failed}}", { failed })}
        </span>
      )}
    </span>
  );
}

/** What it is doing now. The bar above the composer keeps the turn's time; one clock is enough. */
function Working({ calls }: { calls: ToolCall[] }) {
  const running = runningStep(calls);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden />
      <span className="min-w-0 truncate text-fg">
        {running ? stepWords(running) : t("Thinking")}
      </span>
      <span className="shrink-0 text-fg-muted tabular-nums">
        · {t("{count, plural, one {# step} other {# steps}}", { count: calls.length })}
      </span>
    </span>
  );
}

const VISIBLE_SHOTS = 6;

/** The pictures the agent took, small; a click shows one full size. */
function ShotStrip({ shots, projectId }: { shots: Shot[]; projectId: string }) {
  const [shown, setShown] = useState<Shot | null>(null);
  const [all, setAll] = useState(false);
  // Only the newest screenshots of an app are kept: an older one is simply not shown.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const kept = shots.filter((shot) => !gone.has(shot.id));
  const visible = all ? kept : kept.slice(-VISIBLE_SHOTS);
  const hidden = kept.length - visible.length;
  if (kept.length === 0) return null;
  return (
    <>
      <ul className="mt-1.5 flex flex-wrap gap-2" aria-label={t("Screenshots the agent took")}>
        {hidden > 0 && (
          <li>
            <Pressable
              onClick={() => setAll(true)}
              className="grid h-20 w-14 place-items-center rounded-md border border-border-default text-2xs text-fg-secondary transition-colors hover:bg-surface-hover"
            >
              {t("+{hidden} more", { hidden })}
            </Pressable>
          </li>
        )}
        {visible.map((shot) => (
          <li key={shot.id}>
            <Pressable
              onClick={() => setShown(shot)}
              aria-label={
                shot.failed ? `${t("Where the check stopped")} · ${shotLabel(shot)}` : undefined
              }
              className={`group flex flex-col gap-1 text-left ${shot.failed ? "text-danger" : "text-fg-muted"}`}
            >
              <img
                src={api.attachmentUrl(projectId, shot.id)}
                // Named by the words under it.
                alt=""
                loading="lazy"
                onError={() => setGone((now) => new Set(now).add(shot.id))}
                width={shot.width}
                height={shot.height}
                className={`h-20 w-auto max-w-40 rounded-md border object-cover object-top transition-opacity group-hover:opacity-90 ${
                  shot.failed ? "border-danger" : "border-border-default"
                }`}
              />
              <span className="max-w-40 truncate text-2xs">
                {shot.failed ? t("Where the check stopped") : shotLabel(shot)}
              </span>
            </Pressable>
          </li>
        ))}
      </ul>
      <Dialog
        open={shown !== null}
        onOpenChange={(open) => {
          if (!open) setShown(null);
        }}
        title={shown ? shotLabel(shown) : ""}
        size="xl"
      >
        {shown && (
          <img
            src={api.attachmentUrl(projectId, shown.id)}
            alt={shotLabel(shown)}
            width={shown.width}
            height={shown.height}
            className="mx-auto h-auto max-h-[64vh] w-auto rounded-md border border-border-default"
          />
        )}
      </Dialog>
    </>
  );
}
