import type { ToolCall, ToolShot } from "@zelyq/core";
import { t } from "./i18n";

/**
 * The agent's work behind a reply, read the way a person reads a colleague's log: how long it
 * worked and how many steps, what it is doing now in plain words, and the pictures it took. The
 * raw tool rows stay one click away, never in the way of the conversation.
 */

/**
 * How long the reply worked: from when it began (`since`, the reply's own start, when known) or
 * its first step, to its last step's end. Null when the steps carry no times (older replies).
 */
export function workedMs(calls: ToolCall[], since?: string): number | null {
  let start = Number.POSITIVE_INFINITY;
  let end = 0;
  for (const call of calls) {
    if (!call.startedAt) continue;
    const at = Date.parse(call.startedAt);
    if (Number.isNaN(at)) continue;
    start = Math.min(start, at);
    end = Math.max(end, at + (call.durationMs ?? 0));
  }
  if (!(end > 0 && Number.isFinite(start))) return null;
  const began = since ? Date.parse(since) : Number.NaN;
  if (!Number.isNaN(began) && began < start) start = began;
  return end - start;
}

/** "3 m 12 s", "48 s": how long, in words a person reads at a glance. */
export function spoken(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return t("{seconds} s", { seconds });
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? t("{minutes} m {rest} s", { minutes, rest }) : t("{minutes} m", { minutes });
}

const PAGE_CHECKS = new Set([
  "view_preview",
  "drive_preview",
  "walk_preview",
  "test_responsive_layout",
  "accessibility_audit",
  "check_console_errors",
  "inspect_page",
  "check_network_failures",
  "verify",
]);

/** What a step is doing, in plain words: "Editing src/index.css", "Running the tests". */
export function stepWords(call: ToolCall): string {
  const input = call.input as Record<string, unknown>;
  const path = typeof input.path === "string" ? input.path : "";
  const command = typeof input.command === "string" ? input.command : "";
  switch (call.name) {
    case "write_file":
    case "edit_file":
      return path ? t("Editing {path}", { path }) : t("Editing a file");
    case "read_file":
      return path ? t("Reading {path}", { path }) : t("Reading a file");
    case "list_files":
    case "search_files":
    case "find_files":
      return t("Looking through the project");
    case "delete_file":
      return path ? t("Removing {path}", { path }) : t("Removing a file");
    case "start_preview":
      return t("Starting the preview");
    case "use_skill":
      return t("Reading a guide");
    case "run_command":
      if (/\btest\b/.test(command)) return t("Running the tests");
      if (/typecheck|\btsc\b/.test(command)) return t("Checking the code");
      if (/\b(install|add)\b/.test(command)) return t("Installing packages");
      if (/\bbuild\b/.test(command)) return t("Building the app");
      return t("Running a command");
    case "make_tool": {
      const name = typeof input.name === "string" ? input.name : "";
      return name ? t("Making a tool: {name}", { name }) : t("Making a tool");
    }
    case "make_skill": {
      const name = typeof input.name === "string" ? input.name : "";
      return name ? t("Saving what it learned: {name}", { name }) : t("Saving what it learned");
    }
    case "use_app_skill": {
      const name = typeof input.name === "string" ? input.name : "";
      return name ? t("Reading its notes: {name}", { name }) : t("Reading its notes");
    }
    default:
      // A tool the agent made for this app.
      if (call.name.startsWith("app_")) {
        return t("Using its tool {name}", { name: call.name.slice("app_".length) });
      }
      if (PAGE_CHECKS.has(call.name)) return t("Checking the page");
      return t("Working");
  }
}

/** The step still running, or null while the agent thinks between steps. */
export function runningStep(calls: ToolCall[]): ToolCall | null {
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i];
    if (call && call.result === undefined) return call;
  }
  return null;
}

export interface Shot extends ToolShot {
  id: string;
}

/** Every stored picture of a reply, in the order they were taken. */
export function shotsOf(calls: ToolCall[]): Shot[] {
  return calls.flatMap((call) =>
    (call.shots ?? []).filter((shot): shot is Shot => typeof shot.id === "string"),
  );
}

/** "Phone · 375 px": the screen a picture was taken at. */
export function shotLabel(shot: Pick<ToolShot, "width" | "path">): string {
  const width = shot.width;
  const screen =
    width < 600
      ? t("Phone · {width} px", { width })
      : width < 1024
        ? t("Tablet · {width} px", { width })
        : t("Desktop · {width} px", { width });
  return shot.path ? `${screen} · ${shot.path}` : screen;
}
