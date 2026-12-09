import type { Page } from "playwright";
import { previewTarget } from "./preview.js";
import { type ArtDevice, DEVICE_CHROME } from "./store-art.js";
import { previewContext } from "./warm-browser.js";

/**
 * The screens that go into App Store and Google Play screenshots, taken from
 * the app's own running preview at the size of the phone they are drawn in,
 * and the designed images rendered from store-art's pages.
 *
 * Only the project's preview is opened: its address comes from the runtime,
 * and each path is checked to stay inside it.
 */

export interface ScreenStep {
  action: "click" | "fill" | "press" | "wait" | "goto" | "scroll";
  text?: string | undefined;
  role?: string | undefined;
  name?: string | undefined;
  value?: string | undefined;
  path?: string | undefined;
  ms?: number | undefined;
  y?: number | undefined;
}

export interface CapturedScreen {
  png: Buffer;
  /** The colour at the top of the screen: the status bar is drawn in it. */
  topColor: string;
  /** Whether that colour is dark (white status bar text). */
  topDark: boolean;
  /** What looked wrong: an error on the page, a blank screen, a step that could not be done. */
  problems: string[];
}

const ERROR_TEXT =
  /(Unhandled Runtime Error|Uncaught (Type|Reference)?Error|Something went wrong|Cannot GET \/|This page could not be found|Unmatched Route|Page not found|Error: )/i;

/** The phone's screen below its status bar, in points: what the app gets to draw. */
export function captureViewport(
  device: ArtDevice,
  viewport: { width: number; height: number; scale: number },
): { width: number; height: number; scale: number } {
  const chrome = DEVICE_CHROME[device];
  return {
    width: viewport.width,
    height: viewport.height - chrome.statusBar,
    scale: viewport.scale,
  };
}

/** Opens one page of the app as a phone shows it, does the steps, and takes the screen. */
export async function captureStoreScreen(
  previewUrl: string,
  options: {
    path: string;
    steps: ScreenStep[];
    device: ArtDevice;
    viewport: { width: number; height: number; scale: number };
    settleMs?: number;
    colorScheme?: "light" | "dark";
  },
): Promise<CapturedScreen> {
  const target = previewTarget(previewUrl, options.path);
  if (!target) throw new Error(`${options.path} is not a page inside the app.`);
  const size = captureViewport(options.device, options.viewport);
  const opened = await previewContext(new URL(previewUrl).origin, {
    viewport: { width: size.width, height: size.height },
    deviceScaleFactor: size.scale,
    isMobile: options.device !== "ipad",
    hasTouch: true,
    colorScheme: options.colorScheme ?? "light",
    reducedMotion: "reduce",
    locale: "en-US",
  });
  const problems: string[] = [];
  try {
    const page = await opened.context.newPage();
    page.on("pageerror", (error) => {
      if (problems.length < 5)
        problems.push(`The page threw: ${error.message.split("\n")[0]?.slice(0, 200)}`);
    });
    await page.goto(storeDemo(target), { waitUntil: "load", timeout: 45_000 });
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
    // No scrollbars, no blinking caret, no hover leftovers: what a phone shows.
    await page.addStyleTag({
      content:
        "::-webkit-scrollbar{display:none!important}*{scrollbar-width:none!important;caret-color:transparent!important}",
    });
    for (const [index, step] of options.steps.entries()) {
      const failed = await runStep(page, previewUrl, step).catch((error: Error) => error.message);
      if (failed) problems.push(`Step ${index + 1} (${step.action}): ${failed}`);
    }
    await page.waitForTimeout(options.settleMs ?? 1500);
    await page.mouse.move(-10, -10).catch(() => undefined);
    const text = await page
      .evaluate("document.body ? document.body.innerText.slice(0, 4000) : ''")
      .catch(() => "");
    if (typeof text === "string" && ERROR_TEXT.test(text)) {
      problems.push(`The screen shows an error: "${(text.match(ERROR_TEXT)?.[0] ?? "").trim()}".`);
    }
    if (typeof text === "string" && text.trim().length === 0) {
      const images = await page.evaluate("document.images.length").catch(() => 0);
      if (!images) problems.push("The screen is empty: nothing was drawn.");
    }
    const top = (await page
      .evaluate(`(() => {
        const at = (y) => { const el = document.elementFromPoint(${Math.round(size.width / 2)}, y); let n = el;
          while (n) { const c = getComputedStyle(n).backgroundColor; if (c && c !== "rgba(0, 0, 0, 0)" && c !== "transparent") return c; n = n.parentElement; }
          return getComputedStyle(document.body).backgroundColor || "rgb(255, 255, 255)"; };
        return at(2);
      })()`)
      .catch(() => "rgb(255, 255, 255)")) as string;
    const png = await page.screenshot({ type: "png", animations: "disabled", caret: "hide" });
    const color = toHex(top);
    return { png, topColor: color, topDark: isDark(color), problems };
  } finally {
    await opened.close();
  }
}

async function runStep(page: Page, previewUrl: string, step: ScreenStep): Promise<string | null> {
  switch (step.action) {
    case "wait":
      if (step.text) {
        await page
          .getByText(step.text)
          .first()
          .waitFor({ timeout: step.ms ?? 10_000 });
      } else await page.waitForTimeout(Math.min(step.ms ?? 1000, 15_000));
      return null;
    case "goto": {
      const target = previewTarget(previewUrl, step.path);
      if (!target) return `${step.path} is not a page inside the app.`;
      await page.goto(storeDemo(target), { waitUntil: "load", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      return null;
    }
    case "scroll":
      await page.evaluate(`window.scrollTo(0, ${Math.max(0, step.y ?? 0)})`);
      return null;
    case "press":
      await page.keyboard.press(step.value ?? "Enter");
      return null;
    default: {
      const locator = step.role
        ? page.getByRole(
            step.role as Parameters<Page["getByRole"]>[0],
            step.name ? { name: step.name } : {},
          )
        : step.text
          ? page.getByText(step.text)
          : step.name
            ? page.getByLabel(step.name)
            : null;
      if (!locator) return "Say which element: text, or role and name.";
      const first = locator.first();
      await first.waitFor({ timeout: 8_000 });
      if (step.action === "click") await first.click({ timeout: 8_000 });
      else await first.fill(step.value ?? "", { timeout: 8_000 });
      await page.waitForTimeout(400);
      return null;
    }
  }
}

function toHex(css: string): string {
  const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(css);
  if (!match) return "#ffffff";
  const alpha = match[4] === undefined ? 1 : Number(match[4]);
  // A see-through colour shows white behind it.
  const channel = (value: string) => Math.round(Number(value) * alpha + 255 * (1 - alpha));
  return `#${[match[1], match[2], match[3]]
    .map((v) =>
      channel(v ?? "255")
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

export function isDark(hex: string): boolean {
  const value = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(value.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) < 0.4;
}

/**
 * Renders a page store-art made, at exactly width × height pixels. The page
 * is set as content in the preview's sandboxed browser; it carries its own
 * fonts and pictures and loads nothing.
 */
export async function renderStoreArt(
  previewUrl: string,
  html: string,
  size: { width: number; height: number },
): Promise<Buffer> {
  const opened = await previewContext(new URL(previewUrl).origin, {
    viewport: { width: size.width, height: size.height },
    deviceScaleFactor: 1,
  });
  try {
    const page = await opened.context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: 60_000 });
    await page.evaluate("document.fonts ? document.fonts.ready : null").catch(() => undefined);
    return await page.screenshot({
      type: "png",
      clip: { x: 0, y: 0, width: size.width, height: size.height },
    });
  } finally {
    await opened.close();
  }
}

/**
 * Every screen is opened with ?store-demo=1: an app made store-ready fills its
 * screens with sample content and skips sign-in and onboarding when it sees it.
 */
export function storeDemo(target: string): string {
  const url = new URL(target);
  if (!url.searchParams.has("store-demo")) url.searchParams.set("store-demo", "1");
  return url.toString();
}
