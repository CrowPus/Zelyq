import { useEffect } from "react";
import { t } from "../lib/i18n";
import { runningScript, updated } from "../lib/update-check";
import { toast } from "./ui";

const EVERY_MS = 5 * 60_000;

/**
 * Tells the person when Zelyq was updated while this tab was open, with a button to reload.
 * Never reloads by itself: a half-typed message must not be lost to an update.
 */
export function UpdateCheck() {
  useEffect(() => {
    const running = runningScript();
    if (!running) return;
    let told = false;
    let last = 0;
    async function check() {
      if (told || Date.now() - last < 30_000) return;
      last = Date.now();
      try {
        const response = await fetch("/", { cache: "no-store", credentials: "same-origin" });
        if (!response.ok || !updated(running, await response.text())) return;
        told = true;
        toast(t("Zelyq was updated"), {
          description: t("Reload to get the latest version."),
          duration: Number.POSITIVE_INFINITY,
          action: { label: t("Reload"), onClick: () => window.location.reload() },
        });
      } catch {
        // Offline or the server restarting: ask again later.
      }
    }
    const timer = window.setInterval(check, EVERY_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, []);
  return null;
}
