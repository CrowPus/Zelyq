/**
 * Editing a layout blind. Production, 2026-12: asked why a drawn line did not show, an AI reasoned
 * for pages about the same component's styles from guesses ("Wait! … Let's give it inset 0")
 * without measuring the page once. When the person complains about how something looks, two
 * changes to one layout file are allowed on reasoning alone; a third needs a look at the page
 * first (`inspect_page` measures the element's real box and styles).
 */

/** The person says something looks wrong or does not show. */
const VISUAL_COMPLAINT =
  /\b(?:not (?:showing|visible|displaying|appearing|aligned|centered|centred|rendering)|(?:does|did|is|are)n['’]?t (?:show|appear|display|look|render|fit|visible)|can['’]?t see|invisible|overlap\w*|misaligned|alignment is|off[- ]?cent(?:er|re)|cut off|clipped|overflows?|looks? (?:wrong|off|bad|broken|weird|ugly)|broken (?:line|layout|image|design)|blank (?:page|screen)|white screen|squashed|stretched|still (?:not|broken|wrong|the same))\b/i;

export function visualComplaint(message: string): boolean {
  return VISUAL_COMPLAINT.test(message);
}

/** Files whose changes decide how a page looks. */
const LAYOUT_FILE = /\.(?:tsx|jsx|css|scss|sass|less|vue|svelte|astro|html)$/i;

/** Tools that measure or look at the page. Trying one counts, even if the preview is down. */
const MEASURES = new Set([
  "inspect_page",
  "drive_preview",
  "view_preview",
  "walk_preview",
  "test_responsive_layout",
]);

export const BLIND_EDITS_ALLOWED = 2;

export class BlindLayoutGuard {
  /** Changes per layout file since the page was last looked at. */
  private readonly edits = new Map<string, number>();

  constructor(private active: boolean) {}

  /** A failing check is being repaired: the fix may need that very file, so no hold. */
  standDown(): void {
    this.active = false;
  }

  /** The refusal for this call, or null to let it run. */
  check(tool: string, path: string | null): string | null {
    if (!this.active || !path || (tool !== "edit_file" && tool !== "write_file")) return null;
    if (!LAYOUT_FILE.test(path)) return null;
    const count = this.edits.get(path) ?? 0;
    if (count < BLIND_EDITS_ALLOWED) return null;
    return (
      `You have changed "${path}" ${count} times this turn for a problem with how the page looks, ` +
      "without looking at the page once. Stop guessing: measure first. Call inspect_page on the " +
      "element in question (start_preview first if the preview is not running) and read its real " +
      "size, position and computed styles, or drive_preview to see it. Then change this file once, " +
      "based on what you measured."
    );
  }

  /** After a call ran. */
  record(tool: string, path: string | null, ok: boolean): void {
    if (MEASURES.has(tool)) {
      this.edits.clear();
      return;
    }
    if (ok && path && (tool === "edit_file" || tool === "write_file") && LAYOUT_FILE.test(path)) {
      this.edits.set(path, (this.edits.get(path) ?? 0) + 1);
    }
  }
}
