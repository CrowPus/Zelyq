import { type Preview, previewAddress } from "@zelyq/core";
import { previewFailureReason, type RuntimeDriver } from "@zelyq/runtime";
import type { FastifyInstance } from "fastify";
import type { AccessControl } from "../services/access.js";
import { ensureInspectorScript } from "../services/inspector-script.js";
import { PREVIEW_ACCESS_PATH, type PreviewAccess, safePath } from "../services/preview-access.js";
import type { PreviewEnvResolver } from "../services/preview-env.js";
import type { ProductActivity } from "../services/product-activity.js";
import type { ProjectBackendService } from "../services/project-backend.js";
import type { ProjectService } from "../services/projects.js";
import type { ThumbnailStore } from "../services/thumbnails.js";
import type { UsageService } from "../services/usage.js";

export function registerPreviewRoutes(
  app: FastifyInstance,
  deps: {
    /** What the team's plan allows; none: no limits. */
    limits?: Pick<UsageService, "check" | "touch">;
    projects: ProjectService;
    runtime: RuntimeDriver;
    access: AccessControl;
    templatesDir: string;
    /**
     * Supplies a linked project's preview with its public
     * Supabase config (URL + publishable key). Only ever the two public
     * values; never a credential.
     */
    resolvePreviewEnv: PreviewEnvResolver;
    backend?: ProjectBackendService;
    thumbnails?: ThumbnailStore;
    activity?: ProductActivity;
    /** Maintenance that pauses building also holds new previews. */
    maintenance?: { requireBuildsAllowed(): Promise<void> };
    /** The preview address template now (preview domain or ZELYQ_PREVIEW_URL_TEMPLATE). */
    previewUrlTemplate?: () => string | undefined;
    /** Started or stopped by its person: not one to wake on a visit (preview-idle.ts). */
    idle?: { forget(projectId: string): Promise<void> };
    /** Tickets for private previews (preview-access.ts). */
    previewAccess?: Pick<PreviewAccess, "ticket">;
    /** Why a private preview cannot start on this server now, with what to change; null: it can. */
    privatePreviewProblem?: () => Promise<string | null>;
  },
): void {
  const { access } = deps;

  /**
   * The address a person should see. With `{name}` in the template, previews
   * are served by hostname (see preview-proxy.ts) and the port-based address
   * the runtime built is an internal detail; without it, nothing changes.
   */
  const show = (project: { id: string; slug: string }, preview: Preview): Preview => {
    const named = previewAddress(deps.previewUrlTemplate?.(), project, preview.port);
    return named ? { ...preview, url: named } : preview;
  };
  app.get<{ Params: { id: string } }>("/api/projects/:id/preview", async (request) => {
    const { project } = await access.requireProject(
      access.requireUser(request),
      request.params.id,
      "viewer",
    );
    const preview = await deps.runtime.previewStatus(request.params.id);
    // An app made before thumbnails, or never previewed until now, gets its
    // picture the first time someone has it open and running. The editor
    // polls this, so nothing else has to ask.
    if (preview.status === "running") void deps.thumbnails?.captureIfMissing(request.params.id);
    return { preview: show(project, preview) };
  });

  // Whether this server can keep a preview private, said before anyone presses Start.
  app.get<{ Params: { id: string } }>("/api/projects/:id/preview/private", async (request) => {
    await access.requireProject(access.requireUser(request), request.params.id, "viewer");
    return { problem: (await deps.privatePreviewProblem?.()) ?? null };
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/preview/start", async (request) => {
    const user = access.requireUser(request);
    const project = await access.requireProject(user, request.params.id, "editor");
    // One more preview running at once, unless this one already is.
    const already = await deps.runtime
      .previewStatus(request.params.id)
      .then((preview) => preview.status === "running")
      .catch(() => false);
    if (!already) await deps.limits?.check(project.project.teamId, "previews");
    if (!already) await deps.maintenance?.requireBuildsAllowed();
    deps.limits?.touch(request.params.id);
    // A project made before the element inspector shipped, or not started
    // from Zelyq's own template at all, gets patched with the same bridge
    // script the template ships. Best-effort, before the
    // preview starts serving the file: never a reason starting it fails.
    await ensureInspectorScript(deps.runtime, deps.templatesDir, request.params.id);
    const env = await deps.resolvePreviewEnv(request.params.id);
    const where = { userId: user.id, teamId: project.project.teamId, projectId: request.params.id };
    const started = Date.now();
    try {
      // Started by its person: no longer one stopped for being unused.
      await deps.idle?.forget(request.params.id);
      const preview = await deps.runtime.startPreview(
        request.params.id,
        deps.backend ? await deps.backend.previewOptions(request.params.id, env) : { env },
      );
      if (!already) {
        deps.activity?.record(preview.status === "crashed" ? "preview.failed" : "preview.started", {
          ...where,
          detail: {
            seconds: (Date.now() - started) / 1000,
            // Why it failed, counted: every failure on production had none.
            ...(preview.status === "crashed"
              ? { reason: previewFailureReason(preview.lastError) }
              : {}),
          },
        });
      }
      return { preview: show(project.project, preview) };
    } catch (error) {
      deps.activity?.record("preview.failed", {
        ...where,
        detail: { reason: (error as { code?: string }).code ?? "error" },
      });
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/preview/stop", async (request) => {
    const { project } = await access.requireProject(
      access.requireUser(request),
      request.params.id,
      "editor",
    );
    // Stopped by its person: stays stopped, a visit does not wake it.
    await deps.idle?.forget(request.params.id);
    return { preview: show(project, await deps.runtime.stopPreview(request.params.id)) };
  });

  /**
   * A private preview sends a visitor here, on Zelyq's own address, where their
   * session is. A member of the app's team goes back with a ticket the preview
   * trades for a pass; anyone else learns nothing, not even that the app exists.
   */
  app.get<{ Params: { id: string }; Querystring: { to?: string } }>(
    "/api/projects/:id/preview/access",
    async (request, reply) => {
      const page = (status: number, title: string, text: string) =>
        reply
          .status(status)
          .header("cache-control", "no-store")
          .type("text/html")
          .send(accessPage(title, text));
      let user: ReturnType<typeof access.requireUser>;
      try {
        user = access.requireUser(request);
      } catch {
        return page(
          401,
          "Sign in to open this preview",
          'This preview is private. <a href="/">Sign in to Zelyq</a>, then open it again.',
        );
      }
      const found = await access
        .requireProject(user, request.params.id, "viewer")
        .catch(() => null);
      const origin = found
        ? originOf(previewAddress(deps.previewUrlTemplate?.(), found.project, 0))
        : null;
      if (!found || !origin || !deps.previewAccess) {
        return page(404, "Preview not found", "There is no preview here that you can open.");
      }
      const ticket = deps.previewAccess.ticket(user.id, found.project.id);
      return reply
        .status(302)
        .header("cache-control", "no-store")
        .header(
          "location",
          `${origin}${PREVIEW_ACCESS_PATH}?ticket=${encodeURIComponent(ticket)}&to=${encodeURIComponent(safePath(request.query.to))}`,
        )
        .send();
    },
  );

  app.get<{ Params: { id: string }; Querystring: { lines?: string } }>(
    "/api/projects/:id/preview/logs",
    async (request) => {
      await access.requireProject(access.requireUser(request), request.params.id, "viewer");
      const lines = request.query.lines ? Number.parseInt(request.query.lines, 10) : 200;
      return { logs: await deps.runtime.previewLogs(request.params.id, lines) };
    },
  );
}

/** Scheme and host of an address; null when there is none. */
function originOf(address: string | null): string | null {
  if (!address) return null;
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
}

function accessPage(title: string, html: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      body { font: 16px/1.6 system-ui, sans-serif; margin: 0; display: grid;
             place-items: center; min-height: 100vh; background: #0b0b0c; color: #e7e7ea; }
      div { max-width: 28rem; padding: 2rem; }
      h1 { font-size: 1.1rem; margin: 0 0 .5rem; }
      p { margin: 0; color: #a1a1aa; }
      a { color: #e7e7ea; }
    </style>
  </head>
  <body>
    <div>
      <h1>${title}</h1>
      <p>${html}</p>
    </div>
  </body>
</html>`;
}
