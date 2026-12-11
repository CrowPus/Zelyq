import { ZelyqError } from "@zelyq/core";
import type { RuntimeDriver } from "@zelyq/runtime";
import {
  captureStoreScreen,
  captureStoreScreens,
  featureArtHtml,
  renderStoreArt,
  screenArtHtml,
} from "@zelyq/tools";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

/**
 * App Store and Google Play screenshots, asked for by the server (Ops's
 * make_screenshots). This process has the browser. Only the project's own
 * running preview is ever opened: its address comes from the runtime, never
 * from the caller. The server sends what to draw, never a page to load.
 */

const device = z.enum(["iphone", "ipad", "android-phone"]);
const viewport = z.object({
  width: z.number().int().min(200).max(2000),
  height: z.number().int().min(300).max(3000),
  scale: z.number().min(1).max(4),
});
const design = z.object({
  layout: z.enum(["caption-top", "caption-bottom", "full-bleed", "split-tilt"]),
  background: z.string().max(20),
  backgroundTo: z.string().max(20).optional(),
  angle: z.number().min(0).max(360),
  textColor: z.string().max(20),
  accent: z.string().max(20).optional(),
  font: z.enum(["sans", "serif", "rounded"]),
  glow: z.boolean(),
});
const png = z
  .string()
  .max(14 * 1024 * 1024)
  .transform((value) => Buffer.from(value, "base64"));

const stepsInput = z
  .array(
    z.object({
      action: z.enum(["click", "fill", "press", "wait", "goto", "scroll"]),
      text: z.string().max(200).optional(),
      role: z.string().max(40).optional(),
      name: z.string().max(200).optional(),
      value: z.string().max(500).optional(),
      path: z.string().max(500).optional(),
      ms: z.number().int().min(0).max(15_000).optional(),
      y: z.number().int().min(0).max(20_000).optional(),
    }),
  )
  .max(15);

const screenInput = z.object({
  path: z.string().min(1).max(500),
  steps: stepsInput,
  device,
  viewport,
  settleMs: z.number().int().min(0).max(10_000).optional(),
});

// Several screens in one browser, signed in once with the demo account when the app needs it.
const screensInput = z.object({
  screens: z
    .array(z.object({ path: z.string().min(1).max(500), steps: stepsInput }))
    .min(1)
    .max(10),
  device,
  viewport,
  settleMs: z.number().int().min(0).max(10_000).optional(),
  locale: z
    .string()
    .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/)
    .optional(),
  signIn: z
    .object({
      path: z.string().min(1).max(500),
      user: z.string().min(1).max(200),
      password: z.string().min(1).max(500),
      userField: z.string().max(200).optional(),
      passwordField: z.string().max(200).optional(),
      submit: z.string().max(200).optional(),
      done: z.string().max(200).optional(),
    })
    .optional(),
});

const size = {
  width: z.number().int().min(300).max(3000),
  height: z.number().int().min(300).max(3000),
};

const artInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("screens"),
    ...size,
    device,
    design,
    title: z.string().min(1).max(120),
    subtitle: z.string().max(200).optional(),
    screen: png,
    screenPoints: z.object({
      width: z.number().min(100).max(2000),
      height: z.number().min(100).max(3000),
    }),
    statusColor: z.string().regex(/^#[0-9a-f]{6}$/i),
    statusLight: z.boolean(),
  }),
  z.object({
    kind: z.literal("feature"),
    ...size,
    design,
    appName: z.string().min(1).max(60),
    tagline: z.string().max(200),
    icon: png.nullable(),
    screen: png.nullable(),
    screenPoints: z.object({
      width: z.number().min(100).max(2000),
      height: z.number().min(100).max(3000),
    }),
    statusColor: z.string().regex(/^#[0-9a-f]{6}$/i),
    statusLight: z.boolean(),
  }),
]);

async function runningPreview(runtime: RuntimeDriver, projectId: string): Promise<string> {
  const preview = await runtime.previewStatus(projectId);
  if (preview.status !== "running" || !preview.url) {
    throw new ZelyqError("conflict", "The preview is not running.");
  }
  return preview.url;
}

export function registerStoreArtRoutes(app: FastifyInstance, runtime: RuntimeDriver): void {
  // One screen of the app as a phone shows it.
  app.post<{ Params: { id: string } }>("/projects/:id/store-screen", async (request) => {
    const input = screenInput.parse(request.body);
    const url = await runningPreview(runtime, request.params.id);
    const shot = await captureStoreScreen(url, input);
    return {
      png: shot.png.toString("base64"),
      topColor: shot.topColor,
      topDark: shot.topDark,
      problems: shot.problems,
    };
  });

  app.post<{ Params: { id: string } }>("/projects/:id/store-screens", async (request) => {
    const input = screensInput.parse(request.body);
    const url = await runningPreview(runtime, request.params.id);
    const taken = await captureStoreScreens(url, input);
    return {
      signIn: taken.signIn,
      screens: taken.screens.map((shot) => ({
        png: shot.png.toString("base64"),
        topColor: shot.topColor,
        topDark: shot.topDark,
        problems: shot.problems,
        text: shot.text ?? "",
      })),
    };
  });

  // A designed image, drawn from what the server sends: the page is built here.
  app.post<{ Params: { id: string } }>("/projects/:id/store-art", async (request, reply) => {
    const input = artInput.parse(request.body);
    const url = await runningPreview(runtime, request.params.id);
    const html = input.kind === "screens" ? screenArtHtml(input) : featureArtHtml(input);
    const image = await renderStoreArt(url, html, { width: input.width, height: input.height });
    reply.type("image/png");
    return image;
  });
}
