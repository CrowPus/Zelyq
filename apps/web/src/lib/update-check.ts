/**
 * Whether Zelyq was updated since this page loaded. A single-page app keeps running the code it
 * started with, so a tab opened before an update shows the old screens until it is reloaded.
 * The page's main script is named after its contents (index-<hash>.js): when the one the server
 * hands out now differs from the one running here, there is a newer version.
 */

/** The main script a page's HTML loads, or null (a development server has none). */
export function mainScript(html: string): string | null {
  return html.match(/\/assets\/index-[A-Za-z0-9_-]+\.js/)?.[0] ?? null;
}

/** The main script this page is running. */
export function runningScript(doc: Document = document): string | null {
  for (const script of Array.from(doc.querySelectorAll<HTMLScriptElement>("script[src]"))) {
    const found = mainScript(script.getAttribute("src") ?? "");
    if (found) return found;
  }
  return null;
}

/** True when the server now hands out a different main script than the one running here. */
export function updated(running: string | null, servedHtml: string): boolean {
  const served = mainScript(servedHtml);
  return Boolean(running && served && served !== running);
}
