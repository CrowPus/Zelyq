import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * The designed App Store and Google Play images: the app's real screen
 * inside a drawn device, on the app's own colours, with a headline. Built as
 * one HTML page at the store's exact pixel size and rendered by the browser,
 * so type and layout are as good as the web's.
 *
 * Everything the page needs is inside it (fonts and pictures as data: URLs):
 * it loads nothing, from anywhere.
 */

export type ArtDevice = "iphone" | "ipad" | "android-phone";
export type ArtLayout = "caption-top" | "caption-bottom" | "full-bleed" | "split-tilt";

export interface ArtDesign {
  layout: ArtLayout;
  background: string;
  backgroundTo?: string | undefined;
  angle: number;
  textColor: string;
  accent?: string | undefined;
  font: "sans" | "serif" | "rounded";
  glow: boolean;
}

/** How tall each device's bars are, in the device's own points, and its shape. */
export const DEVICE_CHROME: Record<
  ArtDevice,
  {
    statusBar: number;
    homeBar: number;
    radius: number;
    bezel: number;
    notch: "island" | "punch" | "none";
  }
> = {
  iphone: { statusBar: 54, homeBar: 34, radius: 0.135, bezel: 0.034, notch: "island" },
  ipad: { statusBar: 24, homeBar: 20, radius: 0.045, bezel: 0.03, notch: "none" },
  "android-phone": { statusBar: 32, homeBar: 24, radius: 0.1, bezel: 0.03, notch: "punch" },
};

export interface ScreenArt {
  kind: "screens";
  width: number;
  height: number;
  device: ArtDevice;
  design: ArtDesign;
  title: string;
  subtitle?: string | undefined;
  /** The captured screen (PNG), without a status bar: one is drawn above it. */
  screen: Buffer;
  /** Screen size in device points (the capture viewport, status bar included). */
  screenPoints: { width: number; height: number };
  /** The colour behind the status bar: the screen's own top colour. */
  statusColor: string;
  /** Light text on the status bar (the screen's top is dark). */
  statusLight: boolean;
}

export interface FeatureArt {
  kind: "feature";
  width: number;
  height: number;
  design: ArtDesign;
  appName: string;
  tagline: string;
  icon: Buffer | null;
  /** A screen to show on the right, already drawn in a device (optional). */
  screen: Buffer | null;
  screenPoints: { width: number; height: number };
  statusColor: string;
  statusLight: boolean;
}

const require = createRequire(import.meta.url);
const fontCache = new Map<string, string | null>();

/** A packaged font as a data: URL, or null when the package is missing (system fonts are used). */
function fontData(pkg: string, file: string): string | null {
  const key = `${pkg}/${file}`;
  if (fontCache.has(key)) return fontCache.get(key) ?? null;
  let value: string | null = null;
  try {
    const bytes = readFileSync(require.resolve(`${pkg}/files/${file}`));
    value = `data:font/woff2;base64,${bytes.toString("base64")}`;
  } catch {
    value = null;
  }
  fontCache.set(key, value);
  return value;
}

const FONTS: Record<
  ArtDesign["font"],
  { family: string; pkg: string; file: string; fallback: string }
> = {
  sans: {
    family: "ZelyqSans",
    pkg: "@fontsource-variable/inter",
    file: "inter-latin-wght-normal.woff2",
    fallback:
      '"Inter", "SF Pro Display", "Helvetica Neue", Arial, "Noto Sans", "Noto Sans CJK SC", sans-serif',
  },
  serif: {
    family: "ZelyqSerif",
    pkg: "@fontsource-variable/fraunces",
    file: "fraunces-latin-wght-normal.woff2",
    fallback: '"Fraunces", Georgia, "Times New Roman", "Noto Serif", "Noto Serif CJK SC", serif',
  },
  rounded: {
    family: "ZelyqRounded",
    pkg: "@fontsource-variable/nunito",
    file: "nunito-latin-wght-normal.woff2",
    fallback: '"Nunito", "SF Pro Rounded", "Arial Rounded MT Bold", "Noto Sans", sans-serif',
  },
};

/** The body font for the status bar and small type: always the sans. */
function fontFaces(design: ArtDesign): { css: string; stack: string; sans: string } {
  const chosen = FONTS[design.font];
  const faces: string[] = [];
  for (const font of new Set([chosen, FONTS.sans])) {
    const data = fontData(font.pkg, font.file);
    if (data) {
      faces.push(
        `@font-face{font-family:"${font.family}";src:url(${data}) format("woff2");font-weight:100 900;font-display:block;}`,
      );
    }
  }
  return {
    css: faces.join("\n"),
    stack: `"${chosen.family}", ${chosen.fallback}`,
    sans: `"${FONTS.sans.family}", ${FONTS.sans.fallback}`,
  };
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** A title with *words* in the accent colour; everything else escaped. */
export function titleHtml(title: string, accent: string | undefined): string {
  return title
    .split(/(\*[^*]+\*)/g)
    .map((part) =>
      /^\*[^*]+\*$/.test(part)
        ? `<span style="color:${accent ?? "inherit"}">${escapeHtml(part.slice(1, -1))}</span>`
        : escapeHtml(part),
    )
    .join("");
}

const isColor = (value: string | undefined): value is string =>
  typeof value === "string" && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);

function backgroundCss(design: ArtDesign): string {
  const from = isColor(design.background) ? design.background : "#0f172a";
  const to = isColor(design.backgroundTo) ? design.backgroundTo : null;
  return to ? `linear-gradient(${design.angle}deg, ${from} 0%, ${to} 100%)` : from;
}

/** Soft light behind the device: the look of a lit studio rather than a flat fill. */
function glowHtml(design: ArtDesign, width: number, height: number): string {
  if (!design.glow) return "";
  const accent = isColor(design.accent) ? design.accent : "#ffffff";
  const blob = (x: number, y: number, size: number, color: string, opacity: number) =>
    `<div style="position:absolute;left:${x - size / 2}px;top:${y - size / 2}px;width:${size}px;height:${size}px;border-radius:50%;background:radial-gradient(circle, ${color} 0%, transparent 70%);opacity:${opacity};"></div>`;
  return [
    blob(width * 0.85, height * 0.18, width * 1.1, accent, 0.28),
    blob(width * 0.1, height * 0.78, width * 1.2, "#ffffff", 0.12),
  ].join("");
}

const pngData = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;

function statusBarSvg(device: ArtDevice, light: boolean, sans: string): string {
  const ink = light ? "#ffffff" : "#000000";
  // Drawn in a 430-point-wide box (iPhone); scaled with the screen.
  const time = `<text x="${device === "ipad" ? 24 : 52}" y="${device === "ipad" ? 17 : 35}" font-family='${sans.replaceAll("'", "")}' font-weight="600" font-size="${device === "ipad" ? 14 : 17}" fill="${ink}">9:41</text>`;
  const right = device === "ipad" ? 1000 : 400;
  const y = device === "ipad" ? 7 : 24;
  const icons = `<g transform="translate(${right - 78} ${y})" fill="${ink}">
      <rect x="0" y="7" width="3.4" height="4.6" rx="1"/><rect x="5" y="5" width="3.4" height="6.6" rx="1"/><rect x="10" y="2.6" width="3.4" height="9" rx="1"/><rect x="15" y="0" width="3.4" height="11.6" rx="1"/>
      <path d="M31 2.2c3 0 5.7 1.1 7.8 3l1.4-1.5C37.8 1.4 34.6 0 31 0s-6.8 1.4-9.2 3.7l1.4 1.5c2.1-1.9 4.8-3 7.8-3zm0 3.6c2 0 3.8.7 5.2 2l1.4-1.5C35.8 4.6 33.5 3.6 31 3.6s-4.8 1-6.6 2.7l1.4 1.5c1.4-1.3 3.2-2 5.2-2zm0 3.6c1 0 1.9.4 2.6 1L31 13l-2.6-2.6c.7-.6 1.6-1 2.6-1z"/>
      <rect x="46" y="0.6" width="24" height="11.4" rx="3.4" fill="none" stroke="${ink}" stroke-opacity="0.4" stroke-width="1"/>
      <rect x="48" y="2.6" width="20" height="7.4" rx="2"/><path d="M71.6 4.4v3.8c.8-.3 1.3-1.1 1.3-1.9s-.5-1.6-1.3-1.9z" fill-opacity="0.45"/>
    </g>`;
  const width = device === "ipad" ? 1024 : 430;
  const height = device === "ipad" ? 24 : 54;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" style="display:block;width:100%;height:100%">${time}${icons}</svg>`;
}

/**
 * A device with the app's screen in it, `width` CSS pixels wide. The status
 * bar is drawn above the captured screen in the screen's own top colour, the
 * home indicator over its bottom edge, as the phone itself shows them.
 */
export function deviceHtml(options: {
  device: ArtDevice;
  width: number;
  screen: Buffer;
  screenPoints: { width: number; height: number };
  statusColor: string;
  statusLight: boolean;
  sans: string;
  shadow?: boolean;
}): { html: string; height: number } {
  const chrome = DEVICE_CHROME[options.device];
  const bezel = Math.round(options.width * chrome.bezel);
  const innerWidth = options.width - bezel * 2;
  const unit = innerWidth / options.screenPoints.width;
  const innerHeight = Math.round(options.screenPoints.height * unit);
  const statusHeight = Math.round(chrome.statusBar * unit);
  const height = innerHeight + bezel * 2;
  const outerRadius = Math.round(options.width * chrome.radius);
  const innerRadius = Math.max(0, outerRadius - bezel);
  const island =
    chrome.notch === "island"
      ? `<div style="position:absolute;top:${Math.round(11 * unit)}px;left:50%;transform:translateX(-50%);width:${Math.round(124 * unit)}px;height:${Math.round(36 * unit)}px;border-radius:${Math.round(18 * unit)}px;background:#000;z-index:3"></div>`
      : chrome.notch === "punch"
        ? `<div style="position:absolute;top:${Math.round(10 * unit)}px;left:50%;transform:translateX(-50%);width:${Math.round(12 * unit)}px;height:${Math.round(12 * unit)}px;border-radius:50%;background:#000;z-index:3"></div>`
        : "";
  const homeBar = `<div style="position:absolute;bottom:${Math.round(8 * unit)}px;left:50%;transform:translateX(-50%);width:${Math.round((options.device === "ipad" ? 320 : 140) * unit)}px;height:${Math.max(3, Math.round(5 * unit))}px;border-radius:999px;background:${options.statusLight ? "rgba(255,255,255,.85)" : "rgba(0,0,0,.85)"};z-index:3"></div>`;
  const shadow =
    options.shadow === false
      ? ""
      : `box-shadow:0 ${Math.round(options.width * 0.05)}px ${Math.round(options.width * 0.12)}px rgba(0,0,0,.35), 0 ${Math.round(options.width * 0.01)}px ${Math.round(options.width * 0.03)}px rgba(0,0,0,.25);`;
  const html = `<div style="position:relative;width:${options.width}px;height:${height}px;border-radius:${outerRadius}px;background:linear-gradient(145deg,#2a2a30,#0b0b0f 45%,#1c1c22);padding:${bezel}px;box-sizing:border-box;${shadow}">
  <div style="position:absolute;inset:${Math.max(1, Math.round(bezel * 0.18))}px;border-radius:${outerRadius - Math.round(bezel * 0.18)}px;box-shadow:inset 0 0 0 ${Math.max(1, Math.round(options.width * 0.003))}px rgba(255,255,255,.14);pointer-events:none"></div>
  <div style="position:relative;width:${innerWidth}px;height:${innerHeight}px;border-radius:${innerRadius}px;overflow:hidden;background:${options.statusColor}">
    ${island}
    <div style="height:${statusHeight}px;background:${options.statusColor};position:relative;z-index:2">${statusBarSvg(options.device, options.statusLight, options.sans)}</div>
    <img src="${pngData(options.screen)}" style="display:block;width:${innerWidth}px;height:${innerHeight - statusHeight}px;object-fit:cover;object-position:top"/>
    ${homeBar}
  </div>
</div>`;
  return { html, height };
}

/**
 * How wide to draw the device so that about nine tenths of it shows in the
 * space it has (the rest runs off the edge, as store screenshots do), and
 * never wider than `maxWidth`.
 */
export function fitDeviceWidth(
  art: Pick<ScreenArt, "device" | "screenPoints">,
  maxWidth: number,
  space: number,
): number {
  const chrome = DEVICE_CHROME[art.device];
  const ratio = art.screenPoints.height / art.screenPoints.width;
  // Height ≈ width × (1 − 2·bezel) × ratio + 2·bezel·width.
  const perWidth = (1 - 2 * chrome.bezel) * ratio + 2 * chrome.bezel;
  return Math.round(Math.min(maxWidth, (space * 1.1) / perWidth));
}

function page(
  width: number,
  height: number,
  faces: string,
  body: string,
  design: ArtDesign,
): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
${faces}
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${width}px;height:${height}px;overflow:hidden}
body{position:relative;background:${backgroundCss(design)};-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}
</style></head><body>${glowHtml(design, width, height)}${body}</body></html>`;
}

/** One designed screenshot, as an HTML page of exactly width × height. */
export function screenArtHtml(art: ScreenArt): string {
  const { width: W, height: H, design } = art;
  const fonts = fontFaces(design);
  const color = isColor(design.textColor) ? design.textColor : "#ffffff";
  const tablet = art.device === "ipad";
  const titleSize = Math.round(W * (tablet ? 0.062 : 0.083));
  const subtitleSize = Math.round(W * (tablet ? 0.03 : 0.039));
  const titleWeight = design.font === "serif" ? 650 : 800;
  const caption = (align: "center" | "left", extra = "") =>
    `<div style="position:absolute;${extra}color:${color};text-align:${align};font-family:${fonts.stack};">
      <div style="font-size:${titleSize}px;line-height:1.06;font-weight:${titleWeight};letter-spacing:-0.025em;text-wrap:balance">${titleHtml(art.title, design.accent)}</div>
      ${art.subtitle ? `<div style="margin-top:${Math.round(titleSize * 0.32)}px;font-size:${subtitleSize}px;line-height:1.3;font-weight:500;opacity:.82;font-family:${fonts.sans};text-wrap:balance">${escapeHtml(art.subtitle)}</div>` : ""}
    </div>`;
  const side = Math.round(W * 0.08);

  if (design.layout === "full-bleed") {
    // The screen fills the image; the headline sits on a band of the background colour.
    const band = Math.round(H * 0.24);
    const device = deviceHtml({
      device: art.device,
      width: fitDeviceWidth(art, W * 0.92, H - band),
      screen: art.screen,
      screenPoints: art.screenPoints,
      statusColor: art.statusColor,
      statusLight: art.statusLight,
      sans: fonts.sans,
    });
    return page(
      W,
      H,
      fonts.css,
      `${caption("center", `top:${Math.round(band * 0.28)}px;left:${side}px;right:${side}px;`)}
       <div style="position:absolute;top:${band}px;left:50%;transform:translateX(-50%)">${device.html}</div>`,
      design,
    );
  }

  if (design.layout === "split-tilt") {
    const deviceWidth = fitDeviceWidth(art, W * 0.74, H * 0.72);
    const device = deviceHtml({
      device: art.device,
      width: deviceWidth,
      screen: art.screen,
      screenPoints: art.screenPoints,
      statusColor: art.statusColor,
      statusLight: art.statusLight,
      sans: fonts.sans,
    });
    return page(
      W,
      H,
      fonts.css,
      `${caption("left", `top:${Math.round(H * 0.07)}px;left:${side}px;right:${Math.round(W * 0.14)}px;`)}
       <div style="position:absolute;top:${Math.round(H * 0.3)}px;left:${Math.round(W * 0.2)}px;transform:perspective(${W * 3}px) rotateY(-14deg) rotateZ(4deg);transform-origin:left top">${device.html}</div>`,
      design,
    );
  }

  const deviceWidth = fitDeviceWidth(art, W * 0.82, H * 0.72);
  const device = deviceHtml({
    device: art.device,
    width: deviceWidth,
    screen: art.screen,
    screenPoints: art.screenPoints,
    statusColor: art.statusColor,
    statusLight: art.statusLight,
    sans: fonts.sans,
  });
  if (design.layout === "caption-bottom") {
    // The device comes down from the top edge; the headline sits below it.
    const captionTop = Math.round(H * 0.74);
    const deviceTop = captionTop - Math.round(H * 0.045) - device.height;
    return page(
      W,
      H,
      fonts.css,
      `<div style="position:absolute;top:${deviceTop}px;left:50%;transform:translateX(-50%)">${device.html}</div>
       ${caption("center", `top:${captionTop}px;left:${side}px;right:${side}px;`)}`,
      design,
    );
  }
  // caption-top: the headline first, the device below it, running off the bottom edge.
  return page(
    W,
    H,
    fonts.css,
    `${caption("center", `top:${Math.round(H * 0.06)}px;left:${side}px;right:${side}px;`)}
     <div style="position:absolute;top:${Math.round(H * (tablet ? 0.25 : 0.27))}px;left:50%;transform:translateX(-50%)">${device.html}</div>`,
    design,
  );
}

/** Google Play's feature graphic: the icon, the name and a line, with a device peeking in. */
export function featureArtHtml(art: FeatureArt): string {
  const { width: W, height: H, design } = art;
  const fonts = fontFaces(design);
  const color = isColor(design.textColor) ? design.textColor : "#ffffff";
  const icon = art.icon
    ? `<img src="${pngData(art.icon)}" style="width:${Math.round(H * 0.26)}px;height:${Math.round(H * 0.26)}px;border-radius:${Math.round(H * 0.06)}px;box-shadow:0 10px 30px rgba(0,0,0,.3);display:block;margin-bottom:${Math.round(H * 0.06)}px"/>`
    : "";
  const device = art.screen
    ? deviceHtml({
        device: "android-phone",
        width: Math.round(W * 0.3),
        screen: art.screen,
        screenPoints: art.screenPoints,
        statusColor: art.statusColor,
        statusLight: art.statusLight,
        sans: fonts.sans,
      })
    : null;
  return page(
    W,
    H,
    fonts.css,
    `<div style="position:absolute;left:${Math.round(W * 0.07)}px;top:50%;transform:translateY(-50%);width:${Math.round(W * (device ? 0.52 : 0.86))}px;color:${color};font-family:${fonts.stack}">
       ${icon}
       <div style="font-size:${Math.round(H * 0.15)}px;line-height:1.02;font-weight:${design.font === "serif" ? 650 : 800};letter-spacing:-0.025em">${escapeHtml(art.appName)}</div>
       <div style="margin-top:${Math.round(H * 0.04)}px;font-size:${Math.round(H * 0.062)}px;line-height:1.3;font-weight:500;opacity:.85;font-family:${fonts.sans}">${titleHtml(art.tagline, design.accent)}</div>
     </div>
     ${device ? `<div style="position:absolute;right:${Math.round(W * 0.06)}px;top:${Math.round(H * 0.16)}px;transform:rotate(-6deg)">${device.html}</div>` : ""}`,
    design,
  );
}
