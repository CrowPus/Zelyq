import { useCallback, useEffect, useState } from "react";

/**
 * The Ops conversation a person has open, per team: kept in the browser so a refresh, another
 * page or the floating Ops panel all show the same one, and Ops' work (which runs on the
 * server) is still on screen. A link with ?job=… opens that one.
 */

const EVENT = "zelyq-ops-job";
const keyOf = (teamId: string) => `zelyq.ops.job.${teamId}`;

function read(teamId: string): string | null {
  try {
    return localStorage.getItem(keyOf(teamId));
  } catch {
    return null;
  }
}

function write(teamId: string, jobId: string | null) {
  try {
    if (jobId) localStorage.setItem(keyOf(teamId), jobId);
    else localStorage.removeItem(keyOf(teamId));
  } catch {
    // Without storage it lasts this visit.
  }
}

export function useOpsJob(teamId: string): [string | null, (jobId: string | null) => void] {
  const [jobId, setLocal] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    // A link (?job=…) opens that conversation once; then it leaves the address, so picking
    // another one or coming back to the tab is not undone by it.
    const url = new URL(window.location.href);
    const linked = url.searchParams.get("job");
    // Before the team is known it stays in the address for the next look.
    if (linked && teamId) {
      write(teamId, linked);
      url.searchParams.delete("job");
      window.history.replaceState(window.history.state, "", url);
      return linked;
    }
    return teamId ? read(teamId) : null;
  });

  // Another tab, the floating panel or the Ops page changed it.
  useEffect(() => {
    if (!teamId) return;
    const url = new URL(window.location.href);
    const linked = url.searchParams.get("job");
    if (linked) {
      write(teamId, linked);
      url.searchParams.delete("job");
      window.history.replaceState(window.history.state, "", url);
    }
    setLocal(read(teamId) ?? null);
    const sync = () => setLocal(read(teamId));
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [teamId]);

  const setJobId = useCallback(
    (next: string | null) => {
      setLocal(next);
      if (!teamId) return;
      write(teamId, next);
      window.dispatchEvent(new Event(EVENT));
    },
    [teamId],
  );
  return [jobId, setJobId];
}
