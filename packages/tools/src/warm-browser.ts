import type { BrowserContext, BrowserContextOptions } from "playwright";
import { openBrowser, type PageBrowser, whenBrowserSlotsRunOut } from "./browser-sandbox.js";

/**
 * One browser per app's preview, kept warm between the agent's page checks.
 *
 * Every check used to start a browser of its own — on the cloud a fresh sandboxed container
 * each time, several seconds before the page even began to load — and a turn makes many checks
 * (view, drive, layout at three widths, accessibility). Now checks of the same preview share
 * one browser while they come close together. Each check still gets a fresh browser context
 * (its own cookies, storage and tabs), so one check never sees another's state, and a browser
 * only ever serves the one preview address it was opened for. It closes after a short quiet
 * spell, or when it has been in use for a while, and a broken one is replaced.
 */

const IDLE_MS = 20_000;
const MAX_AGE_MS = 10 * 60_000;

interface Warm {
  browser: Promise<PageBrowser>;
  openedAt: number;
  users: number;
  idleTimer: NodeJS.Timeout | null;
}

const warm = new Map<string, Warm>();

// A warm browser is a convenience, never a reason another app's check waits: when every slot is
// taken, the idle ones close at once.
whenBrowserSlotsRunOut(() => {
  for (const [origin, entry] of [...warm.entries()]) {
    if (entry.users === 0) retire(origin, entry);
  }
});

function retire(origin: string, entry: Warm): void {
  if (warm.get(origin) === entry) warm.delete(origin);
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  void entry.browser.then((browser) => browser.close()).catch(() => undefined);
}

function release(origin: string, entry: Warm): void {
  entry.users -= 1;
  if (entry.users > 0) return;
  if (warm.get(origin) !== entry || Date.now() - entry.openedAt > MAX_AGE_MS) {
    retire(origin, entry);
    return;
  }
  entry.idleTimer = setTimeout(() => retire(origin, entry), IDLE_MS);
  entry.idleTimer.unref?.();
}

/**
 * A fresh browser context on the warm browser for this preview address. `close` ends the
 * context; the browser stays warm for the next check.
 */
export async function previewContext(
  trustedOrigin: string,
  options: BrowserContextOptions,
): Promise<{ context: BrowserContext; close(): Promise<void> }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let entry = warm.get(trustedOrigin);
    if (!entry || Date.now() - entry.openedAt > MAX_AGE_MS) {
      if (entry && entry.users === 0) retire(trustedOrigin, entry);
      else if (entry) warm.delete(trustedOrigin);
      entry = {
        browser: openBrowser({ trustedOrigin }),
        openedAt: Date.now(),
        users: 0,
        idleTimer: null,
      };
      warm.set(trustedOrigin, entry);
    }
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.users += 1;
    const current = entry;
    try {
      const browser = await current.browser;
      const context = await browser.newContext(options);
      let closed = false;
      return {
        context,
        close: async () => {
          if (closed) return;
          closed = true;
          await context.close().catch(() => undefined);
          release(trustedOrigin, current);
        },
      };
    } catch (error) {
      // A browser that died (or never started): new checks get a new one. It closes now if
      // nobody else is using it, otherwise when the last check on it is done.
      if (warm.get(trustedOrigin) === current) warm.delete(trustedOrigin);
      release(trustedOrigin, current);
      if (attempt === 1) throw error;
    }
  }
  throw new Error("Could not open a browser for the preview.");
}

/** For tests and shutdown: close every warm browser now. */
export async function closeWarmBrowsers(): Promise<void> {
  const entries = [...warm.entries()];
  warm.clear();
  await Promise.all(
    entries.map(async ([, entry]) => {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      await entry.browser.then((browser) => browser.close()).catch(() => undefined);
    }),
  );
}
