import type { OpsJobDetail, OpsMessage, OpsTrailEntry } from "@zelyq/core";

/**
 * The Ops conversation as it is read: messages in order, each answer with the work that led to
 * it ("Worked for 12 s · 5 steps"), approvals and stops as events, and the plan where Ops put
 * it forward. Built from what the server keeps; nothing here is guessed.
 */

/** What Ops looked at or did, with repeats in a row folded into one line. */
export interface TrailLine extends OpsTrailEntry {
  times: number;
}

export interface Work {
  lines: TrailLine[];
  /** When the first of it started, and when its answer came (for "Worked for …"). */
  from: string | null;
  to: string | null;
  steps: number;
  failed: number;
}

export type TimelineItem =
  | { type: "message"; message: OpsMessage; work: Work | null }
  | { type: "work"; key: string; work: Work }
  | { type: "event"; message: OpsMessage }
  | { type: "plan" };

export interface Timeline {
  items: TimelineItem[];
  /** Work since the last message: what Ops is doing now, shown live while it works. */
  current: Work | null;
  /** Kept before times were recorded: shown together, once, under the conversation. */
  earlier: Work | null;
}

const time = (iso: string) => new Date(iso).getTime();

/** "Finished" says nothing the answer under it does not; a job that could not finish does. */
const quiet = (entry: OpsTrailEntry) =>
  entry.kind === "finish" && entry.ok !== false && entry.text === "Finished";

export function workOf(all: OpsTrailEntry[], to: string | null = null): Work | null {
  const entries = all.filter((entry) => !quiet(entry));
  if (entries.length === 0) return null;
  const lines: TrailLine[] = [];
  for (const entry of entries) {
    const last = lines.at(-1);
    if (last && last.text === entry.text && last.kind === entry.kind && last.ok === entry.ok) {
      last.times += 1;
      last.ms = last.ms === null || entry.ms === null ? last.ms : last.ms + entry.ms;
    } else {
      lines.push({ ...entry, times: 1 });
    }
  }
  return {
    lines,
    from: entries[0]?.at ?? null,
    to,
    steps: entries.length,
    failed: entries.filter((entry) => entry.ok === false).length,
  };
}

export function buildTimeline(job: Pick<OpsJobDetail, "messages" | "trail" | "steps">): Timeline {
  const trail = job.trail ?? [];
  const timed = trail
    .filter((entry): entry is OpsTrailEntry & { at: string } => entry.at !== null)
    .sort((a, b) => time(a.at) - time(b.at));
  const earlier = workOf(trail.filter((entry) => entry.at === null));
  // The plan that stands: a proposal that was turned down does not move it.
  const planAt =
    [...timed].reverse().find((entry) => entry.kind === "plan" && entry.ok !== false)?.at ?? null;

  const items: TimelineItem[] = [];
  let next = 0;
  let planPlaced = job.steps.length === 0;
  for (const message of job.messages) {
    const taken: OpsTrailEntry[] = [];
    while (next < timed.length && time(timed[next]!.at) <= time(message.at)) {
      taken.push(timed[next]!);
      next += 1;
    }
    if (message.role === "ops") {
      items.push({ type: "message", message, work: workOf(taken, message.at) });
    } else {
      const work = workOf(taken, message.at);
      if (work) items.push({ type: "work", key: `work-${message.id}`, work });
      items.push(
        message.role === "system"
          ? { type: "event", message }
          : { type: "message", message, work: null },
      );
    }
    // The plan sits right after the answer that put it forward.
    if (!planPlaced && planAt && message.role === "ops" && time(message.at) >= time(planAt)) {
      items.push({ type: "plan" });
      planPlaced = true;
    }
  }
  if (!planPlaced) items.push({ type: "plan" });
  return { items, current: workOf(timed.slice(next)), earlier };
}
