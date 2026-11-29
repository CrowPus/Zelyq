import type { BrainNodeKind } from "./api";

/**
 * Colours of Ops' memory map. It is drawn on a canvas (which takes colours, not classes) on a
 * dark field in both themes, like Control Tower's Brain, so its colours live here.
 */
export const BRAIN_KIND_COLOR: Record<BrainNodeKind, string> = {
  ops: "#2dd4bf",
  team: "#a78bfa",
  app: "#60a5fa",
  environment: "#34d399",
  machine: "#94a3b8",
  pipeline: "#f472b6",
  service: "#fb923c",
  note: "#facc15",
  wish: "#c084fc",
  lesson: "#f87171",
  guard: "#fda4af",
  conversation: "#38bdf8",
};

export const BRAIN = {
  /** The dark field the map is drawn on. */
  field: "#0b1120",
  /** Names on the map. */
  text: "#e2e8f0",
  /** Quieter words on the map (the legend). */
  muted: "#94a3b8",
  /** The tool bar's icons. */
  tool: "#cbd5e1",
  /** The ring round the clicked node. */
  selected: "#ffffff",
  /** An app's light. */
  light: { green: "#22c55e", amber: "#f59e0b", red: "#ef4444" } as Record<string, string>,
};
