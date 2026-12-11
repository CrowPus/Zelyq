import type { BrowserContext, Page } from "playwright";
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
  /** The words on the screen, for whoever cannot see the picture. */
  text?: string;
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

/** How the screens get past the app's sign-in: the demo account, signed in once. */
export interface StoreSignInSpec {
  path: string;
  user: string;
  password: string;
  userField?: string | undefined;
  passwordField?: string | undefined;
  submit?: string | undefined;
  done?: string | undefined;
}

export interface CaptureOptions {
  device: ArtDevice;
  viewport: { width: number; height: number; scale: number };
  settleMs?: number;
  colorScheme?: "light" | "dark";
  /** The browser's language, like de-DE: the app shows that language when it follows it. */
  locale?: string;
  signIn?: StoreSignInSpec;
}

/** Opens one page of the app as a phone shows it, does the steps, and takes the screen. */
export async function captureStoreScreen(
  previewUrl: string,
  options: CaptureOptions & { path: string; steps: ScreenStep[] },
): Promise<CapturedScreen> {
  const { path, steps, ...rest } = options;
  const [shot] = (await captureStoreScreens(previewUrl, { ...rest, screens: [{ path, steps }] }))
    .screens;
  return shot as CapturedScreen;
}

/**
 * Takes several screens in one browser, as one person using the app: signed in once (when the
 * app needs it), then each screen opened in turn. What was signed in stays for every screen.
 */
export async function captureStoreScreens(
  previewUrl: string,
  options: CaptureOptions & { screens: { path: string; steps: ScreenStep[] }[] },
): Promise<{ screens: CapturedScreen[]; signIn: string | null }> {
  for (const screen of options.screens) {
    if (!previewTarget(previewUrl, screen.path))
      throw new Error(`${screen.path} is not a page inside the app.`);
  }
  const size = captureViewport(options.device, options.viewport);
  const opened = await previewContext(new URL(previewUrl).origin, {
    viewport: { width: size.width, height: size.height },
    deviceScaleFactor: size.scale,
    isMobile: options.device !== "ipad",
    hasTouch: true,
    colorScheme: options.colorScheme ?? "light",
    reducedMotion: "reduce",
    locale: options.locale ?? "en-US",
  });
  const secret = options.signIn?.password ?? "";
  // A password never shows in what is said back, whatever an error quotes.
  const hide = (text: string) => (secret.length >= 3 ? text.replaceAll(secret, "•••") : text);
  try {
    let signIn: string | null = null;
    if (options.signIn) {
      const page = await opened.context.newPage();
      signIn = await signInOnce(page, previewUrl, options.signIn)
        .catch((error: Error) => `Signing in failed: ${error.message.split("\n")[0]}`)
        .then((problem) => (problem ? hide(problem) : null));
      await page.close().catch(() => undefined);
    }
    const screens: CapturedScreen[] = [];
    for (const screen of options.screens) {
      const shot = await captureOne(opened.context, previewUrl, screen, size, options.settleMs);
      shot.problems = shot.problems.map(hide);
      screens.push(shot);
    }
    return { screens, signIn };
  } finally {
    await opened.close();
  }
}

/** Visible text this short, with a picture or two and nothing else, is a logo or a loading screen. */
const SPLASH_TEXT = 25;

async function captureOne(
  context: BrowserContext,
  previewUrl: string,
  screen: { path: string; steps: ScreenStep[] },
  size: { width: number; height: number },
  settleMs: number | undefined,
): Promise<CapturedScreen> {
  const target = previewTarget(previewUrl, screen.path) as string;
  const problems: string[] = [];
  const page = await context.newPage();
  try {
    page.on("pageerror", (error) => {
      if (problems.length < 5)
        problems.push(`The page threw: ${error.message.split("\n")[0]?.slice(0, 200)}`);
    });
    await openPage(page, storeDemo(target));
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
    // No scrollbars, no blinking caret, no hover leftovers: what a phone shows.
    await page.addStyleTag({
      content:
        "::-webkit-scrollbar{display:none!important}*{scrollbar-width:none!important;caret-color:transparent!important}",
    });
    for (const [index, step] of screen.steps.entries()) {
      const failed = await runStep(page, previewUrl, step).catch((error: Error) => error.message);
      if (failed) problems.push(`Step ${index + 1} (${step.action}): ${failed}`);
    }
    await page.waitForTimeout(settleMs ?? 1500);
    await page.mouse.move(-10, -10).catch(() => undefined);
    const look = (await page
      .evaluate(`(() => {
        const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
        return {
          text: document.body ? document.body.innerText.slice(0, 4000) : "",
          images: [...document.querySelectorAll("img, svg, canvas, video")].filter(visible).length,
          password: [...document.querySelectorAll("input[type=password]")].some(visible),
        };
      })()`)
      .catch(() => ({ text: "", images: 0, password: false }))) as {
      text: string;
      images: number;
      password: boolean;
    };
    const text = look.text.replace(/\s+/g, " ").trim();
    if (ERROR_TEXT.test(look.text)) {
      problems.push(
        `The screen shows an error: "${(look.text.match(ERROR_TEXT)?.[0] ?? "").trim()}".`,
      );
    }
    if (look.password) {
      problems.push(
        "This is a sign-in screen: the app was not signed in. Set the sign-in for screenshots (the demo account, its password in Vault), or reach the content another way.",
      );
    } else if (text.length === 0 && look.images === 0) {
      problems.push("The screen is empty: nothing was drawn.");
    } else if (text.length < SPLASH_TEXT && look.images <= 3) {
      problems.push(
        `Almost nothing shows (${text ? `"${text}"` : "no words"}, ${look.images} picture(s)): a logo, splash or loading screen. Wait for words of the real screen (a wait step), or check the sign-in.`,
      );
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
    return { png, topColor: color, topDark: isDark(color), problems, text: text.slice(0, 300) };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/**
 * Opens a page of the app, again if the first try fails. A dev server still building its first
 * bundle can take longer than the browser waits for one request (Expo builds the whole app on
 * its first page), and then the page fails to load once and opens fine a moment later.
 */
async function openPage(page: Page, url: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await page.waitForTimeout(3000 * attempt);
    }
  }
}

/** The box a person would type into: by its label, else by its placeholder. */
function box(page: Page, words: string) {
  return page.getByLabel(words).or(page.getByPlaceholder(words)).first();
}

/** Signs in with the demo account; what went wrong, or null. */
async function signInOnce(
  page: Page,
  previewUrl: string,
  spec: StoreSignInSpec,
): Promise<string | null> {
  const target = previewTarget(previewUrl, spec.path);
  if (!target) return `${spec.path} is not a page inside the app.`;
  await openPage(page, storeDemo(target));
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
  const password = spec.passwordField
    ? box(page, spec.passwordField)
    : page.locator("input[type=password]").first();
  // A splash screen can come first: give the sign-in screen time to show.
  const shown = await password
    .waitFor({ timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  if (!shown) {
    return `No password box on ${spec.path}${spec.passwordField ? ` called "${spec.passwordField}"` : ""}: is it the sign-in page?`;
  }
  const user = spec.userField
    ? box(page, spec.userField)
    : page
        .locator(
          // The first box for an email: by its kind, else the first plain text box (a box with
          // no type is a text box, as React Native Web draws them).
          "input[type=email], input[autocomplete=email], input[autocomplete=username], input[inputmode=email], input[type=text], input:not([type])",
        )
        .first();
  const hasUser = await user
    .waitFor({ timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
  if (!hasUser)
    return `No email box${spec.userField ? ` called "${spec.userField}"` : ""} on ${spec.path}.`;
  await user.fill(spec.user);
  await password.fill(spec.password);
  if (spec.submit) {
    const byRole = page.getByRole("button", { name: spec.submit });
    const button = (await byRole.count())
      ? byRole.first()
      : page.getByText(spec.submit, { exact: true }).last();
    await button.click({ timeout: 8_000 });
  } else {
    await password.press("Enter");
  }
  const signedIn = spec.done
    ? page.getByText(spec.done).first().waitFor({ timeout: 25_000 })
    : page.locator("input[type=password]").first().waitFor({ state: "hidden", timeout: 25_000 });
  const ok = await signedIn.then(() => true).catch(() => false);
  if (ok) {
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    return null;
  }
  const said = (
    (await page.evaluate("document.body ? document.body.innerText : ''").catch(() => "")) as string
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return `Signing in did not work: ${spec.done ? `"${spec.done}" never showed` : "the sign-in screen is still there"}. The screen says: "${said}".`;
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
