/**
 * Why a preview failed, in a word the product can count and a sentence a person can act on.
 * Production, 2026-12: eight previews failed and not one recorded why; one was an Expo dev server
 * the kernel killed for memory, which the person saw only as "the preview does not start".
 */

export type PreviewFailureReason =
  | "out_of_memory"
  | "install_failed"
  | "not_listening"
  | "wrong_port"
  | "exited"
  | "error";

/** What a dev server's log says when the kernel or V8 ran out of memory. */
export function looksOutOfMemory(log: string): boolean {
  const tail = log.slice(-8000);
  return (
    /JavaScript heap out of memory/i.test(tail) ||
    /\bENOMEM\b/.test(tail) ||
    /Allocation failed/i.test(tail) ||
    // A shell reports a child the kernel killed with SIGKILL as "Killed" on a line of its own.
    /^[ \t]*Killed[ \t]*$/m.test(tail) ||
    /\bexit code 137\b|\bexited with code 137\b|signal SIGKILL/i.test(tail)
  );
}

/** `oom_kill N` from a cgroup v2 `memory.events` (or v1 `memory.oom_control`), or null. */
export function oomKillCount(memoryEvents: string): number | null {
  const match = /\boom_kill\s+(\d+)/.exec(memoryEvents);
  return match ? Number(match[1]) : null;
}

export function outOfMemoryMessage(limit: string | null): string {
  return (
    `The app ran out of memory while its dev server started${limit ? ` (each app gets ${limit} here)` : ""}, ` +
    "so the system stopped it. This is a limit of the server, not a bug in the app. A server admin can " +
    "raise ZELYQ_CONTAINER_MEMORY; Expo and other heavy dev servers need about 3 GB."
  );
}

/** The reason word for a preview's `lastError`, for counting failures. */
export function previewFailureReason(lastError: string | null | undefined): PreviewFailureReason {
  const text = lastError ?? "";
  if (/ran out of memory/i.test(text) || looksOutOfMemory(text)) return "out_of_memory";
  if (/install failed/i.test(text)) return "install_failed";
  if (/started on port \d+, not the/i.test(text)) return "wrong_port";
  if (/not start listening|did not open port|nothing is listening/i.test(text))
    return "not_listening";
  if (/stopped while starting|exited/i.test(text)) return "exited";
  return "error";
}
