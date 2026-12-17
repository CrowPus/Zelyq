import { createReadStream } from "node:fs";
import {
  approvalDecisionSchema,
  PLAY_SUBMIT_TRACKS,
  runStartSchema,
  sshRunnerInputSchema,
  sshRunnerUpdateSchema,
  triggerInputSchema,
} from "@zelyq/core";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { AccessControl } from "../services/access.js";
import {
  type IosApp,
  iosApp,
  type PackedFile,
  unpackedFile,
} from "../services/pipelines/installs.js";
import type { TeamSshKeyService } from "../services/pipelines/keys.js";
import {
  MAX_PLUGIN_PACKAGE_BYTES,
  type PipelinePluginService,
} from "../services/pipelines/plugins.js";
import type { RunnerService } from "../services/pipelines/runners.js";
import type { PipelineService } from "../services/pipelines/service.js";
import type { PipelineTriggerService } from "../services/pipelines/triggers.js";
import type { VaultKeyService } from "../services/vault-keys.js";
import { type AppApiDeps, isAppToken, startRunForApp } from "./api-v1.js";

const sourceBody = z.object({ source: z.string().max(200_000) }).strict();
const rerunBody = z.object({ fromStage: z.number().int().min(0).nullable().optional() }).strict();
const submitBody = z.object({ track: z.enum(PLAY_SUBMIT_TRACKS).optional() }).strict();
const confirmBody = z.object({ fingerprint: z.string().trim().min(8).max(200) }).strict();
const rotateBody = z.object({ algorithm: z.enum(["ed25519", "rsa"]).default("ed25519") }).strict();
const enabledBody = z.object({ enabled: z.boolean() }).strict();
const favoriteBody = z.object({ favorite: z.boolean() }).strict();
const repoBody = z.object({ path: z.string().max(500) }).strict();
const clearBody = z.object({ what: z.enum(["tools", "cache"]) }).strict();

/**
 * Pipelines, runs, runners and the team's SSH key, under the team; plus the
 * two doors that are not a signed-in person: the push webhook (answers only to
 * the trigger's secret) and the run API (answers only to a service key with
 * the `pipelines` scope).
 */
export function registerPipelineRoutes(
  app: FastifyInstance,
  deps: {
    access: AccessControl;
    pipelines: PipelineService;
    runners: RunnerService;
    keys: TeamSshKeyService;
    triggers: PipelineTriggerService;
    serviceKeys: VaultKeyService;
    plugins: PipelinePluginService;
    /** Outside tools' tokens on the run API's address. */
    appApi?: AppApiDeps;
    /** The address phones reach Zelyq at, for iPhone install links (else the request's own). */
    publicUrl?: string;
  },
): void {
  const { access, pipelines, runners, keys, triggers, serviceKeys, plugins } = deps;
  type Team = { Params: { teamId: string } };
  type Pipe = { Params: { teamId: string; pipelineId: string } };
  type Run = { Params: { teamId: string; runId: string } };
  type Runner = { Params: { teamId: string; runnerId: string } };
  type Trigger = { Params: { teamId: string; pipelineId: string; triggerId: string } };

  // -------------------------------------------------------------- pipelines

  app.get<Team>("/api/teams/:teamId/pipelines", async (request) => ({
    pipelines: await pipelines.list(access.requireUser(request), request.params.teamId),
  }));
  app.post<Team>("/api/teams/:teamId/pipelines/check", async (request) =>
    pipelines.check(
      access.requireUser(request),
      request.params.teamId,
      sourceBody.parse(request.body).source,
    ),
  );
  app.post<Team>("/api/teams/:teamId/pipelines", async (request, reply) => {
    reply.code(201);
    return {
      pipeline: await pipelines.create(
        access.requireUser(request),
        request.params.teamId,
        sourceBody.parse(request.body).source,
      ),
    };
  });
  app.get<Pipe>("/api/teams/:teamId/pipelines/:pipelineId", async (request) => ({
    pipeline: await pipelines.get(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
    ),
  }));
  app.put<Pipe>("/api/teams/:teamId/pipelines/:pipelineId", async (request) => ({
    pipeline: await pipelines.update(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
      sourceBody.parse(request.body).source,
    ),
  }));
  app.delete<Pipe>("/api/teams/:teamId/pipelines/:pipelineId", async (request, reply) => {
    await pipelines.remove(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
    );
    reply.code(204);
  });

  // ------------------------------------------------- the file in the repository

  app.put<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/repo", async (request) => ({
    pipeline: await pipelines.linkRepo(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
      repoBody.parse(request.body).path,
    ),
  }));
  app.post<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/repo/pull", async (request) => ({
    pipeline: await pipelines.pullFromRepo(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
    ),
  }));
  app.delete<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/repo", async (request) => ({
    pipeline: await pipelines.unlinkRepo(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
    ),
  }));

  // ------------------------------------------------------------------- runs

  app.get<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/runs", async (request) => ({
    runs: await pipelines.listRuns(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
    ),
  }));
  app.get<Team & { Querystring: { days?: string } }>(
    "/api/teams/:teamId/pipeline-stats",
    async (request) => ({
      stats: await pipelines.stats(
        access.requireUser(request),
        request.params.teamId,
        Number(request.query.days ?? 14) || 14,
      ),
    }),
  );
  app.put<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/favorite", async (request, reply) => {
    await pipelines.setFavorite(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
      favoriteBody.parse(request.body).favorite,
    );
    reply.code(204);
  });
  // A pipeline's history: every saved version, one version's file, and putting
  // an earlier version back (saved as a new version, so it can be undone too).
  app.get<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/versions", async (request) => ({
    versions: await pipelines.versions(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
    ),
  }));
  app.get<{ Params: { teamId: string; pipelineId: string; version: string } }>(
    "/api/teams/:teamId/pipelines/:pipelineId/versions/:version",
    async (request) => ({
      version: await pipelines.version(
        access.requireUser(request),
        request.params.teamId,
        request.params.pipelineId,
        Number.parseInt(request.params.version, 10),
      ),
    }),
  );
  app.post<{ Params: { teamId: string; pipelineId: string; version: string } }>(
    "/api/teams/:teamId/pipelines/:pipelineId/versions/:version/restore",
    async (request) => ({
      pipeline: await pipelines.restore(
        access.requireUser(request),
        request.params.teamId,
        request.params.pipelineId,
        Number.parseInt(request.params.version, 10),
      ),
    }),
  );
  app.post<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/runs", async (request, reply) => {
    reply.code(201);
    const body = runStartSchema.parse(request.body ?? {});
    return {
      run: await pipelines.startRun(
        access.requireUser(request),
        request.params.teamId,
        request.params.pipelineId,
        { ref: body.ref ?? null, inputs: body.inputs ?? {} },
      ),
    };
  });
  app.get<Run>("/api/teams/:teamId/pipeline-runs/:runId", async (request) => ({
    run: await pipelines.getRun(
      access.requireUser(request),
      request.params.teamId,
      request.params.runId,
    ),
  }));
  app.get<Run & { Querystring: { after?: string } }>(
    "/api/teams/:teamId/pipeline-runs/:runId/logs",
    async (request) =>
      pipelines.logs(
        access.requireUser(request),
        request.params.teamId,
        request.params.runId,
        Math.max(0, Number.parseInt(request.query.after ?? "0", 10) || 0),
      ),
  );
  app.get<Run>("/api/teams/:teamId/pipeline-runs/:runId/log.txt", async (request, reply) => {
    const log = await pipelines.logText(
      access.requireUser(request),
      request.params.teamId,
      request.params.runId,
    );
    reply.header("content-type", "text/plain; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${log.name}"`);
    return log.text;
  });
  /** What runs of the team wait on, for the bell. */
  app.get<{ Params: { teamId: string } }>(
    "/api/teams/:teamId/pipeline-approvals/waiting",
    async (request) => ({
      approvals: await pipelines.waitingApprovals(
        access.requireUser(request),
        request.params.teamId,
      ),
    }),
  );
  app.post<{ Params: { teamId: string; runId: string; approvalId: string } }>(
    "/api/teams/:teamId/pipeline-runs/:runId/approvals/:approvalId",
    async (request) => {
      const user = access.requireUser(request);
      const body = approvalDecisionSchema.parse(request.body);
      return {
        run: await pipelines.decide(
          user,
          request.params.teamId,
          request.params.runId,
          request.params.approvalId,
          body.decision,
          body.comment ?? null,
        ),
      };
    },
  );
  /** Submit on the run's page: a store build of a passed run, sent to its store. */
  app.post<{ Params: { teamId: string; buildId: string } }>(
    "/api/teams/:teamId/pipeline-store-builds/:buildId/submit",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    },
    async (request) => ({
      build: await pipelines.submitStoreBuild(
        access.requireUser(request),
        request.params.teamId,
        request.params.buildId,
        submitBody.parse(request.body ?? {}),
      ),
    }),
  );
  app.post<Run>("/api/teams/:teamId/pipeline-runs/:runId/cancel", async (request) => ({
    run: await pipelines.cancel(
      access.requireUser(request),
      request.params.teamId,
      request.params.runId,
    ),
  }));
  app.post<Run>("/api/teams/:teamId/pipeline-runs/:runId/rerun", async (request, reply) => {
    reply.code(201);
    return {
      run: await pipelines.rerun(
        access.requireUser(request),
        request.params.teamId,
        request.params.runId,
        rerunBody.parse(request.body ?? {}).fromStage ?? null,
      ),
    };
  });
  app.get<{ Params: { teamId: string; artifactId: string } }>(
    "/api/teams/:teamId/pipeline-artifacts/:artifactId",
    async (request, reply) => {
      const artifact = await pipelines.artifact(
        access.requireUser(request),
        request.params.teamId,
        request.params.artifactId,
      );
      reply.header("content-type", "application/gzip");
      reply.header("content-length", String(artifact.size));
      reply.header(
        "content-disposition",
        `attachment; filename="${artifact.name.replace(/"/g, "")}"`,
      );
      return reply.send(createReadStream(artifact.path));
    },
  );

  app.post<{ Params: { teamId: string; artifactId: string } }>(
    "/api/teams/:teamId/pipeline-artifacts/:artifactId/install-link",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return pipelines.installLink(
        access.requireUser(request),
        request.params.teamId,
        request.params.artifactId,
      );
    },
  );

  // An install link: a phone opens it without signing in (the signature in it is the access).
  app.get<{ Params: { token: string } }>(
    "/api/install/:token",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const target = await pipelines.installTarget(request.params.token);
      if (!target.ok)
        return installPage(reply, "This link does not open", installProblem(target.reason), 404);
      if (target.files.length === 0)
        return installPage(
          reply,
          "Nothing to install",
          "<p>This build holds no app a phone can install.</p>",
          404,
        );
      const base = (deps.publicUrl ?? `${request.protocol}://${request.host}`).replace(/\/+$/, "");
      const secure = base.startsWith("https://");
      const items: string[] = [];
      let android = false;
      let iphone = false;
      for (const [index, file] of target.files.entries()) {
        const name = file.name.split("/").pop() ?? file.name;
        const href = `/api/install/${target.token}/${index}/${encodeURIComponent(name)}`;
        if (!isIpa(file)) {
          android = true;
          items.push(
            `<a class="install" href="${href}" download="${escapeHtml(name)}"><strong>Install ${escapeHtml(name)}</strong><span>Android · ${formatSize(file.size)}</span></a>`,
          );
          continue;
        }
        iphone = true;
        const app = await iosApp(target.artifactPath, file).catch(() => null);
        if (!app) {
          items.push(
            `<p class="note">${escapeHtml(name)} is not an iPhone app Zelyq can read.</p>`,
          );
        } else if (app.signing === "store") {
          items.push(
            `<p class="note"><strong>${escapeHtml(app.title)} ${escapeHtml(app.version)}</strong> is an App Store build: iPhones install it through TestFlight, not from a link. For a link, build with <code>distribution: internal</code>.</p>`,
          );
        } else if (!secure) {
          items.push(
            `<p class="note"><strong>${escapeHtml(app.title)} ${escapeHtml(app.version)}</strong>: iPhones install apps only from an https address. Open Zelyq at its https address and make the link there.</p>`,
          );
        } else {
          const manifest = `${base}/api/install/${target.token}/${index}/manifest.plist`;
          const who =
            app.signing === "enterprise"
              ? "any iPhone"
              : `the ${app.devices} iPhone${app.devices === 1 ? "" : "s"} registered for it`;
          items.push(
            `<a class="install" href="itms-services://?action=download-manifest&amp;url=${encodeURIComponent(manifest)}"><strong>Install ${escapeHtml(app.title)} ${escapeHtml(app.version)}</strong><span>iPhone · for ${who} · ${formatSize(file.size)}</span></a>`,
          );
        }
      }
      const kind = android && iphone ? "Apps" : iphone ? "iPhone app" : "Android app";
      const steps = [
        android
          ? `<p class="muted"><strong>Android</strong></p><ol class="muted"><li>Tap <strong>Install</strong>; the file downloads.</li><li>Open it from the download message. The first time, Android asks to allow installs from your browser: allow it, then go back.</li><li>If Android says the app is not compatible with one already installed, that one was signed with another key: uninstall it first.</li></ol>`
          : "",
        iphone
          ? `<p class="muted"><strong>iPhone</strong></p><ol class="muted"><li>Open this page in Safari (the Camera opens it there).</li><li>Tap <strong>Install</strong>, then <strong>Install</strong> in the message. The app appears on the home screen.</li><li>If the iPhone says it cannot install the app, it is not one of the iPhones registered for this build: add it under Devices in your Apple Developer account, then build again.</li></ol>`
          : "",
      ].join("");
      return installPage(
        reply,
        target.title,
        `<p class="muted">${kind}${target.files.length > 1 && kind !== "Apps" ? "s" : ""}, built by Zelyq.</p>${items.join("")}
${steps}
<p class="muted">This link works until ${escapeHtml(target.expiresAt.slice(0, 10))}.</p>`,
      );
    },
  );
  // What an iPhone reads before it installs an app: where the .ipa is, and what it is.
  app.get<{ Params: { token: string; index: string } }>(
    "/api/install/:token/:index/manifest.plist",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const target = await pipelines.installTarget(request.params.token);
      if (!target.ok) return reply.code(404).send();
      const index = Number.parseInt(request.params.index, 10);
      const file = target.files[index];
      const app =
        file && isIpa(file) ? await iosApp(target.artifactPath, file).catch(() => null) : null;
      if (!file || !app || app.signing === "store") return reply.code(404).send();
      const base = (deps.publicUrl ?? `${request.protocol}://${request.host}`).replace(/\/+$/, "");
      const name = file.name.split("/").pop() ?? "app.ipa";
      const url = `${base}/api/install/${target.token}/${index}/${encodeURIComponent(name)}`;
      reply
        .type("application/xml; charset=utf-8")
        .header("cache-control", "private, no-store")
        .header("x-robots-tag", "noindex");
      return iosManifest(app, url);
    },
  );
  app.get<{ Params: { token: string; index: string; file: string } }>(
    "/api/install/:token/:index/:file",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const target = await pipelines.installTarget(request.params.token);
      if (!target.ok)
        return installPage(reply, "This link does not open", installProblem(target.reason), 404);
      const file = target.files[Number.parseInt(request.params.index, 10)];
      if (!file)
        return installPage(
          reply,
          "Nothing to install",
          "<p>That file is not in this build.</p>",
          404,
        );
      const unpacked = await unpackedFile(target.artifactPath, file);
      const name = (file.name.split("/").pop() ?? "app").replace(/[^A-Za-z0-9._-]+/g, "-");
      reply.header(
        "content-type",
        isIpa(file) ? "application/octet-stream" : "application/vnd.android.package-archive",
      );
      reply.header("content-length", String(file.size));
      reply.header("content-disposition", `attachment; filename="${name}"`);
      reply.header("cache-control", "private, no-store");
      reply.header("referrer-policy", "no-referrer");
      reply.header("x-robots-tag", "noindex");
      return reply.send(createReadStream(unpacked));
    },
  );

  // --------------------------------------------------------------- triggers

  app.get<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/triggers", async (request) => ({
    triggers: await triggers.list(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
    ),
  }));
  app.post<Pipe>("/api/teams/:teamId/pipelines/:pipelineId/triggers", async (request, reply) => {
    reply.header("cache-control", "no-store");
    reply.code(201);
    return triggers.add(
      access.requireUser(request),
      request.params.teamId,
      request.params.pipelineId,
      triggerInputSchema.parse(request.body),
    );
  });
  app.patch<Trigger>(
    "/api/teams/:teamId/pipelines/:pipelineId/triggers/:triggerId",
    async (request) => ({
      trigger: await triggers.setEnabled(
        access.requireUser(request),
        request.params.teamId,
        request.params.pipelineId,
        request.params.triggerId,
        enabledBody.parse(request.body).enabled,
      ),
    }),
  );
  app.put<Trigger>(
    "/api/teams/:teamId/pipelines/:pipelineId/triggers/:triggerId",
    async (request) => ({
      trigger: await triggers.edit(
        access.requireUser(request),
        request.params.teamId,
        request.params.pipelineId,
        request.params.triggerId,
        triggerInputSchema.parse(request.body),
      ),
    }),
  );
  app.delete<Trigger>(
    "/api/teams/:teamId/pipelines/:pipelineId/triggers/:triggerId",
    async (request, reply) => {
      await triggers.remove(
        access.requireUser(request),
        request.params.teamId,
        request.params.pipelineId,
        request.params.triggerId,
      );
      reply.code(204);
    },
  );

  // ---------------------------------------------------------------- runners

  app.get<Team>("/api/teams/:teamId/runners", async (request) => ({
    runners: await runners.list(access.requireUser(request), request.params.teamId),
    local: await pipelines.localRunner(access.requireUser(request), request.params.teamId),
  }));
  app.post<Team>("/api/teams/:teamId/runners", async (request, reply) => {
    reply.code(201);
    return {
      runner: await runners.create(
        access.requireUser(request),
        request.params.teamId,
        sshRunnerInputSchema.parse(request.body),
      ),
    };
  });
  // A runner that connects out to Zelyq: added here, installed on the machine with the code.
  app.post<Team>("/api/teams/:teamId/runners/agent", async (request, reply) => {
    const created = await runners.createAgent(
      access.requireUser(request),
      request.params.teamId,
      request.body as never,
      requestOrigin(request),
    );
    return reply.code(201).send(created);
  });

  app.post<Runner>("/api/teams/:teamId/runners/:runnerId/install-code", async (request) => ({
    install: await runners.newInstallCode(
      access.requireUser(request),
      request.params.teamId,
      request.params.runnerId,
      requestOrigin(request),
    ),
  }));

  // The machine's side: no person, only the one-time code (it is spent here).
  app.post("/api/runner-agent/register", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    handler: async (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      return runners.registerAgent({
        code: String(body.code ?? ""),
        publicKey: String(body.publicKey ?? ""),
        version: String(body.version ?? ""),
        facts: (typeof body.facts === "object" && body.facts ? body.facts : {}) as never,
      });
    },
  });

  app.patch<Runner>("/api/teams/:teamId/runners/:runnerId", async (request) => ({
    runner: await runners.update(
      access.requireUser(request),
      request.params.teamId,
      request.params.runnerId,
      sshRunnerUpdateSchema.parse(request.body),
    ),
  }));
  app.delete<Runner>("/api/teams/:teamId/runners/:runnerId", async (request, reply) => {
    await runners.remove(
      access.requireUser(request),
      request.params.teamId,
      request.params.runnerId,
    );
    reply.code(204);
  });
  app.post<Runner>("/api/teams/:teamId/runners/:runnerId/test", async (request) =>
    runners.test(access.requireUser(request), request.params.teamId, request.params.runnerId),
  );
  app.post<Runner>("/api/teams/:teamId/runners/:runnerId/confirm", async (request) => ({
    runner: await runners.confirmHostKey(
      access.requireUser(request),
      request.params.teamId,
      request.params.runnerId,
      confirmBody.parse(request.body).fingerprint,
    ),
  }));

  app.get<Runner>("/api/teams/:teamId/runners/:runnerId/disk", async (request) => ({
    disk: await runners.disk(
      access.requireUser(request),
      request.params.teamId,
      request.params.runnerId,
    ),
  }));
  app.post<Runner>("/api/teams/:teamId/runners/:runnerId/disk/clear", async (request) => ({
    disk: await runners.clearDisk(
      access.requireUser(request),
      request.params.teamId,
      request.params.runnerId,
      clearBody.parse(request.body).what,
    ),
  }));

  // ---------------------------------------------------------------- SSH key

  app.get<Team>("/api/teams/:teamId/ssh-keys", async (request) => ({
    keys: await keys.list(access.requireUser(request), request.params.teamId),
  }));
  app.post<Team>("/api/teams/:teamId/ssh-keys/rotate", async (request) => ({
    keys: await keys.rotate(
      access.requireUser(request),
      request.params.teamId,
      rotateBody.parse(request.body ?? {}).algorithm,
    ),
  }));
  app.post<Team>("/api/teams/:teamId/ssh-keys/retire-old", async (request, reply) => {
    await keys.retireOld(access.requireUser(request), request.params.teamId);
    reply.code(204);
  });

  // -------------------------------------------------------------- run API

  app.post<{ Params: { pipelineId: string } }>("/api/v1/pipelines/:pipelineId/runs", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
    handler: async (request, reply) => {
      // An outside tool's OAuth token on the same address (docs/oauth-apps.md).
      if (deps.appApi && isAppToken(request.headers.authorization)) {
        return await startRunForApp(request, reply, { ...deps.appApi, pipelines });
      }
      const context = await serviceKeys.authenticate(request.headers.authorization, request.ip);
      serviceKeys.requireScope(context, "pipelines");
      const body = runStartSchema.parse(request.body ?? {});
      const run = await pipelines.startForKey(
        context.key.teamId,
        request.params.pipelineId,
        body.ref ?? null,
        body.inputs ?? {},
      );
      reply.code(201);
      return { run };
    },
  });

  // ---------------------------------------------------------------- plugins

  app.get<Team>("/api/teams/:teamId/pipeline-plugins", async (request) => ({
    plugins: await plugins.list(access.requireUser(request), request.params.teamId),
  }));
  app.delete<{ Params: { teamId: string; pluginId: string } }>(
    "/api/teams/:teamId/pipeline-plugins/:pluginId",
    async (request, reply) => {
      await plugins.remove(
        access.requireUser(request),
        request.params.teamId,
        request.params.pluginId,
      );
      reply.code(204);
    },
  );
  // The package arrives as the body itself (a .tar.gz), so it gets its own parser.
  void app.register(async (upload) => {
    upload.removeAllContentTypeParsers();
    upload.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: MAX_PLUGIN_PACKAGE_BYTES + 1024 },
      (_request, body, done) => done(null, body),
    );
    upload.post<Team>("/api/teams/:teamId/pipeline-plugins", async (request, reply) => {
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      reply.code(201);
      return {
        plugin: await plugins.upload(access.requireUser(request), request.params.teamId, body),
      };
    });
  });

  // --------------------------------------------------------------- webhook

  // Its own scope, so this one route reads the body as raw bytes: the
  // signature is over the bytes GitHub sent, not over a re-serialised object.
  void app.register(async (hooks) => {
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: 5 * 1024 * 1024 },
      (_request, body, done) => done(null, body),
    );
    hooks.post<{ Params: { triggerId: string } }>("/api/hooks/pipelines/:triggerId", {
      config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
      handler: async (request, reply) => {
        const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const result = await triggers.webhook(request.params.triggerId, request.headers, body);
        return reply.code(result.status).send({ message: result.message });
      },
    });
  });
}

/** Zelyq's address as the person's browser reached it: what a machine on their network reaches too. */
function requestOrigin(request: {
  headers: Record<string, string | string[] | undefined>;
}): string | null {
  const origin = request.headers.origin;
  if (typeof origin === "string" && /^https?:\/\/[^/]+$/.test(origin)) return origin;
  return null;
}

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const isIpa = (file: PackedFile) => /\.ipa$/i.test(file.name);

/** Apple's install manifest for an `.ipa` (what an `itms-services://` link points to). */
function iosManifest(app: IosApp, url: string): string {
  const string = (value: string) => `<string>${escapeHtml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict><key>kind</key><string>software-package</string><key>url</key>${string(url)}</dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key>${string(app.bundleId)}
        <key>bundle-version</key>${string(app.version)}
        <key>kind</key><string>software</string>
        <key>title</key>${string(app.title)}
      </dict>
    </dict>
  </array>
</dict>
</plist>
`;
}

function installProblem(reason: "invalid" | "expired" | "gone"): string {
  return {
    invalid: "<p>The address is not complete. Scan the QR code on the run's page again.</p>",
    expired:
      "<p>This link has expired. On the run's page, press <strong>Install on a phone</strong> for a new one.</p>",
    gone: "<p>This build is no longer kept. Run the pipeline again for a new one.</p>",
  }[reason];
}

/** The page a phone sees: no scripts, nothing from elsewhere, not indexed. */
function installPage(reply: FastifyReply, title: string, body: string, status = 200): string {
  reply
    .code(status)
    .type("text/html; charset=utf-8")
    .header(
      "content-security-policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'none'",
    )
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .header("x-robots-tag", "noindex");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>
:root{color-scheme:light dark}body{font:16px/1.55 system-ui,-apple-system,sans-serif;margin:0;padding:20px;background:#f6f6f5;color:#1a1a19}
main{max-width:460px;margin:6vh auto;background:#fff;border:1px solid #e4e4e1;border-radius:14px;padding:24px}
h1{font-size:21px;margin:0 0 6px}p{margin:0 0 14px}.muted{color:#55554f;font-size:14px}ol{padding-left:20px;margin:18px 0}li{margin-bottom:6px}
.install{display:flex;flex-direction:column;gap:2px;margin:10px 0;padding:14px 16px;border-radius:10px;background:#1a1a19;color:#fbfbfa;text-decoration:none}
.install span{font-size:13px;opacity:.75}
.note{font-size:14px;padding:12px 14px;border-radius:10px;background:#f1f1ef}code{font-size:13px}
@media (prefers-color-scheme:dark){body{background:#0e0e0e;color:#ededec}main{background:#161616;border-color:#2a2a28}.muted{color:#a1a19c}.install{background:#ededec;color:#0e0e0e}.note{background:#1f1f1e}}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}
