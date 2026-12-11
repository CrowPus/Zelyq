import { z } from "zod";
import { browsePageTool } from "./browse-page.js";
import { BROWSER_QA_TOOLS } from "./browser-qa.js";
import { captureReferenceTool } from "./capture-reference.js";
import { CONNECTION_TOOLS } from "./connections.js";
import { drivePreviewTool } from "./drive-preview.js";
import {
  deleteFileTool,
  editFileTool,
  findFilesTool,
  listFilesTool,
  readFileTool,
  searchFilesTool,
  writeFileTool,
} from "./files.js";
import { generateImageTool, listGeneratedImagesTool, placeGeneratedImageTool } from "./images.js";
import { addMotionTool } from "./motion-install.js";
import {
  cinematicPassTool,
  designPassTool,
  dispatchTaskTool,
  opsPassTool,
  qaPassTool,
} from "./orchestrate.js";
import { updatePlanTool } from "./plan.js";
import { PLATFORM_TOOLS } from "./platform.js";
import { previewLogsTool, startPreviewTool, viewPreviewTool } from "./preview.js";
import { fetchReferenceImageTool } from "./reference-image.js";
import { runCommandTool } from "./shell.js";
import {
  supabaseApplyMigrationTool,
  supabaseDeployFunctionTool,
  supabaseVerifyBackendTool,
} from "./supabase.js";
import type { ToolContext, ToolResult, ZelyqTool } from "./types.js";
import { listProjectVariablesTool } from "./vault.js";
import {
  generateVideoTool,
  listGeneratedVideosTool,
  placeVideoFramesTool,
  placeVideoTool,
} from "./videos.js";
import { walkPreviewTool } from "./walk-preview.js";

export { browserSandboxed, configureBrowserSandbox, openBrowser } from "./browser-sandbox.js";
export { CaptureBlockedError, guardedFetch } from "./capture-fetch-guard.js";
export { CONNECTION_TOOL_NAMES, describeConnections } from "./connections.js";
export { type FlowOutcome, type FlowStep, type FlowTelemetry, runFlow } from "./drive-preview.js";
export { IMAGE_TOOL_NAMES } from "./images.js";
export { PLAN_FILE } from "./plan.js";
export { PIPELINE_REFERENCE, PLATFORM_TOOL_NAMES } from "./platform.js";
export { capturePage } from "./preview.js";
export { type Screencast, type ScreencastSink, startScreencast } from "./screencast.js";
export {
  type ArtDesign,
  type ArtDevice,
  DEVICE_CHROME,
  featureArtHtml,
  fitDeviceWidth,
  screenArtHtml,
  titleHtml,
} from "./store-art.js";
export {
  type CapturedScreen,
  captureStoreScreen,
  captureStoreScreens,
  captureViewport,
  isDark,
  renderStoreArt,
  type ScreenStep,
  type StoreSignInSpec,
} from "./store-shots.js";
export * from "./types.js";
export { VIDEO_TOOL_NAMES } from "./videos.js";
/**
 * Order matters a little: the model reads this list top to bottom, and putting
 * navigation before mutation nudges it to look before it writes.
 */
export {
  addMotionTool,
  BROWSER_QA_TOOLS,
  browsePageTool,
  captureReferenceTool,
  cinematicPassTool,
  deleteFileTool,
  designPassTool,
  dispatchTaskTool,
  editFileTool,
  findFilesTool,
  listFilesTool,
  listProjectVariablesTool,
  opsPassTool,
  previewLogsTool,
  qaPassTool,
  readFileTool,
  runCommandTool,
  searchFilesTool,
  startPreviewTool,
  supabaseApplyMigrationTool,
  supabaseDeployFunctionTool,
  supabaseVerifyBackendTool,
  updatePlanTool,
  viewPreviewTool,
  walkPreviewTool,
  writeFileTool,
};
export const ALL_TOOLS: ZelyqTool[] = [
  listFilesTool,
  findFilesTool,
  readFileTool,
  searchFilesTool,
  writeFileTool,
  editFileTool,
  deleteFileTool,
  runCommandTool,
  updatePlanTool,
  startPreviewTool,
  previewLogsTool,
  viewPreviewTool,
  walkPreviewTool,
  ...BROWSER_QA_TOOLS,
  drivePreviewTool,
  fetchReferenceImageTool,
  listProjectVariablesTool,
  ...PLATFORM_TOOLS,
  ...CONNECTION_TOOLS,
  browsePageTool,
  captureReferenceTool,
  addMotionTool,
  supabaseApplyMigrationTool,
  supabaseDeployFunctionTool,
  supabaseVerifyBackendTool,
  listGeneratedImagesTool,
  generateImageTool,
  placeGeneratedImageTool,
  listGeneratedVideosTool,
  generateVideoTool,
  placeVideoTool,
  placeVideoFramesTool,
];

/**
 * The tools defined in this package, captured before `ALL_TOOLS` is mutated at
 * boot by plugins and skills. Their schemas are known and fixed-shape, so
 * `toolDefinitions` can close them to unknown keys. Plugin schemas are
 * third-party-shaped and some may rely on pass-through, so they are left as-is
 *.
 */
export const CORE_TOOL_NAMES: ReadonlySet<string> = new Set(ALL_TOOLS.map((tool) => tool.name));

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * Render the suite in the shape a model API expects.
 *
 * zod 4 converts to JSON Schema itself, so no separate library is involved.
 * `$schema` is dropped: Anthropic ignores it and Gemini rejects it, and a tool
 * whose schema is refused simply never gets called.
 *
 * Core tools also get `additionalProperties: false` — a typo'd argument name is
 * then a visible rejection instead of a key zod silently strips. (`strict: true`
 * on the Anthropic path is the stronger form and its own follow-up: it also
 * requires every property in `required`, which several all-optional core tools
 * are not yet shaped for.)
 */
export function toolDefinitions(tools: ZelyqTool[] = ALL_TOOLS): ToolDefinition[] {
  return tools.map((tool) => {
    // An MCP tool's own JSON Schema passes through untouched; a zod round trip
    // would drop what zod cannot express. `additionalProperties` is not forced
    // either — that is the owning server's contract to state.
    const { $schema, ...schema } = tool.jsonSchema
      ? tool.jsonSchema
      : (z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>);
    if (!tool.jsonSchema && CORE_TOOL_NAMES.has(tool.name) && schema.type === "object") {
      schema.additionalProperties = false;
    }
    return {
      name: tool.name,
      description: tool.description,
      input_schema: schema,
    };
  });
}

export function findTool(name: string, tools: ZelyqTool[] = ALL_TOOLS): ZelyqTool | undefined {
  return tools.find((tool) => tool.name === name);
}

/**
 * Runs a tool by name with validated input. Every failure path returns a
 * `ToolResult` rather than throwing: a tool error is information the model
 * should get and recover from, not a reason to end the turn.
 */
export async function executeTool(
  context: ToolContext,
  name: string,
  rawInput: unknown,
  tools: ZelyqTool[] = ALL_TOOLS,
): Promise<ToolResult> {
  const tool = findTool(name, tools);
  if (!tool) {
    return { output: `Unknown tool: ${name}`, isError: true };
  }

  const parsed = tool.schema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      output: `Invalid input for ${name}: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`)
        .join("; ")}`,
      isError: true,
    };
  }

  try {
    return await tool.run(context, parsed.data);
  } catch (error) {
    return { output: `${name} failed: ${(error as Error).message}`, isError: true };
  }
}
