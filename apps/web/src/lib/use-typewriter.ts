import { useEffect, useState } from "react";

/**
 * A placeholder that types ideas out, holds each, erases it and moves on, as other builders'
 * prompt boxes do. Pure steps (tested) and a hook that runs them.
 */

export interface TypewriterState {
  /** Which example. */
  index: number;
  /** How many of its characters show. */
  shown: number;
  phase: "typing" | "holding" | "erasing";
}

const TYPE_MS = 45;
const ERASE_MS = 22;
const HOLD_MS = 1_900;
const BETWEEN_MS = 350;

/** The next state, and how long to wait before it. */
export function nextFrame(
  state: TypewriterState,
  examples: string[],
): { state: TypewriterState; delay: number } {
  const length = examples[state.index]?.length ?? 0;
  if (state.phase === "typing") {
    if (state.shown < length)
      return { state: { ...state, shown: state.shown + 1 }, delay: TYPE_MS };
    return { state: { ...state, phase: "holding" }, delay: HOLD_MS };
  }
  if (state.phase === "holding") return { state: { ...state, phase: "erasing" }, delay: ERASE_MS };
  if (state.shown > 0) return { state: { ...state, shown: state.shown - 1 }, delay: ERASE_MS };
  return {
    state: { index: (state.index + 1) % Math.max(examples.length, 1), shown: 0, phase: "typing" },
    delay: BETWEEN_MS,
  };
}

const reducedMotion = () =>
  typeof window !== "undefined" &&
  Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

/**
 * The text to show now, or null when the person asks for less motion (then the box keeps a
 * plain, still placeholder). Paused (`running` false) it keeps still.
 */
export function useTypewriter(examples: string[], running: boolean): string | null {
  const [state, setState] = useState<TypewriterState>({ index: 0, shown: 0, phase: "typing" });
  const still = reducedMotion();
  useEffect(() => {
    if (still || !running || examples.length === 0) return;
    const { state: next, delay } = nextFrame(state, examples);
    const timer = window.setTimeout(() => setState(next), delay);
    return () => window.clearTimeout(timer);
  }, [state, examples, running, still]);
  if (still) return null;
  return (examples[state.index] ?? "").slice(0, state.shown);
}
