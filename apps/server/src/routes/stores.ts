import {
  APPLE_ISSUER_ID,
  checkStoreKit,
  type Project,
  STORE_IDS,
  STORE_SECRETS,
  type StoreId,
  type StorePageView,
  storeKitPatchSchema,
  type User,
  ZelyqError,
} from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AccessControl } from "../services/access.js";
import { AppStoreConnect } from "../services/stores/apple.js";
import { makeUploadKeystore } from "../services/stores/keystore.js";
import { GooglePlay, readServiceAccount } from "../services/stores/play.js";
import {
  type StoreProject,
  type StoreService,
  StoreStepError,
} from "../services/stores/service.js";
import type { VaultService } from "../services/vault.js";

type P = { Params: { id: string } };

/**
 * The Store page: a mobile app's App Store and Google Play listing as people
 * see and change it, the keys only a person can give, and the approval that
 * lets Ops send anything to a store. Ops itself works through its actions.
 */
export function registerStoreRoutes(
  app: FastifyInstance,
  deps: { access: AccessControl; store: Store; stores: StoreService; vault: VaultService },
): void {
  const { access, stores, vault } = deps;

  /** A person (never Ops's own account), at least this role, on a mobile app. */
  const open = async (
    request: { params: { id: string } },
    user: User,
    role: "viewer" | "editor" | "admin",
  ) => {
    const { project } = await access.requireProject(user, request.params.id, role);
    if (role !== "viewer" && (await deps.store.users.isService(user.id))) {
      throw new ZelyqError("forbidden", "Only a person can do this.");
    }
    const mobile = toStoreProject(project);
    if (!stores.isMobile(mobile))
      throw ZelyqError.badRequest("Only mobile (Expo) apps go to the App Store and Google Play.");
    return mobile;
  };

  const plain = (error: unknown): never => {
    if (error instanceof StoreStepError) throw ZelyqError.badRequest(error.message);
    throw error;
  };

  const view = async (project: StoreProject, withStatus: boolean): Promise<StorePageView> => {
    const kit = await stores.kit(project.id);
    return {
      projectId: project.id,
      app: project.name,
      mobile: true,
      kit,
      problems: checkStoreKit(kit),
      readiness: await stores.readiness(project),
      status: withStatus
        ? await Promise.all(STORE_IDS.map((store) => stores.status(project, store)))
        : [],
      approvedNow: stores.approvedNow(kit),
    };
  };

  app.get<P & { Querystring: { status?: string } }>("/api/projects/:id/store", async (request) => {
    const project = await open(request, access.requireUser(request), "viewer");
    return view(project, request.query.status === "1");
  });

  app.patch<P>("/api/projects/:id/store", async (request) => {
    const user = access.requireUser(request);
    const project = await open(request, user, "editor");
    const patch = storeKitPatchSchema.parse(request.body);
    await stores.patch(project, patch).catch(plain);
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "store.kit_changed",
      detail: { parts: Object.keys(patch) },
    });
    return view(project, false);
  });

  // The one yes that lets anything go to a store: for exactly the kit as it is now.
  // The app in App Store Connect that Zelyq sends to, and the account's apps to pick from.
  app.get<P>("/api/projects/:id/store/apple-apps", async (request) => {
    const project = await open(request, access.requireUser(request), "viewer");
    return await stores.appleApps(project).catch(plain);
  });

  app.post<P>("/api/projects/:id/store/approve", async (request) => {
    const user = access.requireUser(request);
    const project = await open(request, user, "editor");
    const { stores: which } = z
      .object({
        stores: z
          .array(z.enum(STORE_IDS))
          .min(1)
          .default([...STORE_IDS]),
      })
      .strict()
      .parse(request.body ?? {});
    await stores.approve(project.id, user.id, which).catch(plain);
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "store.kit_approved",
      detail: { stores: which },
    });
    return view(project, false);
  });

  app.post<P>("/api/projects/:id/store/unapprove", async (request) => {
    const user = access.requireUser(request);
    const project = await open(request, user, "editor");
    await stores.files.update(project.id, (kit) => ({ ...kit, approved: null }));
    return view(project, false);
  });

  app.get<{ Params: { id: string; set: string; locale: string; file: string } }>(
    "/api/projects/:id/store/shots/:set/:locale/:file",
    async (request, reply) => {
      const project = await open(request, access.requireUser(request), "viewer");
      const { set, locale, file } = request.params;
      const bytes = await stores.files.readShot(project.id, set, locale, file).catch(() => {
        throw ZelyqError.notFound("Screenshot", file);
      });
      reply.header("cache-control", "private, max-age=60");
      reply.type(file.endsWith(".jpg") ? "image/jpeg" : "image/png");
      return bytes;
    },
  );

  // A screenshot a person adds themselves (their own design, or a screen Zelyq puts in the kit's).
  app.post<{ Params: { id: string; set: string; locale: string } }>(
    "/api/projects/:id/store/shots/:set/:locale",
    // A phone screenshot, as base64: up to about 15 MB.
    { bodyLimit: 21 * 1024 * 1024 },
    async (request) => {
      const user = access.requireUser(request);
      const project = await open(request, user, "editor");
      const input = z
        .object({
          image: z
            .string()
            .min(100)
            .max(21 * 1024 * 1024),
          mode: z.enum(["exact", "design"]),
          title: z.string().trim().max(60).optional(),
          subtitle: z.string().trim().max(120).optional(),
        })
        .strict()
        .parse(request.body);
      const { set, locale } = request.params;
      if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale)) {
        throw ZelyqError.badRequest("That is not a language code.");
      }
      await stores
        .addOwnShot(project, {
          set,
          locale,
          bytes: Buffer.from(input.image.replace(/^data:[^,]*,/, ""), "base64"),
          mode: input.mode,
          ...(input.title ? { title: input.title } : {}),
          ...(input.subtitle ? { subtitle: input.subtitle } : {}),
        })
        .catch(plain);
      await access.recordChange(user, {
        teamId: project.teamId,
        projectId: project.id,
        action: "store.kit_changed",
        detail: { parts: ["shots"], added: set, locale },
      });
      return view(project, false);
    },
  );

  app.delete<{ Params: { id: string; set: string; locale: string; file: string } }>(
    "/api/projects/:id/store/shots/:set/:locale/:file",
    async (request) => {
      const user = access.requireUser(request);
      const project = await open(request, user, "editor");
      const { set, locale, file } = request.params;
      await stores.removeShot(project, set, locale, file).catch(plain);
      await access.recordChange(user, {
        teamId: project.teamId,
        projectId: project.id,
        action: "store.kit_changed",
        detail: { parts: ["shots"], removed: file, set, locale },
      });
      return view(project, false);
    },
  );

  // ----------------------------------------------------------------- keys only a person gives

  const putSecret = async (
    user: User,
    teamId: string,
    name: string,
    value: string,
    description: string,
  ) => {
    const scope = { kind: "team" as const, teamId };
    const existing = await deps.store.vault.findByName(teamId, name);
    if (existing) await vault.update(user, scope, existing.id, { value });
    else await vault.create(user, scope, { name, value, description, protected: true });
  };

  app.post<P>("/api/projects/:id/store/apple-key", async (request) => {
    const user = access.requireUser(request);
    const project = await open(request, user, "admin");
    const input = z
      .object({
        keyId: z
          .string()
          .trim()
          .regex(/^[A-Z0-9]{10}$/),
        issuerId: z.string().trim().regex(APPLE_ISSUER_ID),
        privateKey: z.string().trim().min(100).max(5000),
      })
      .strict()
      .parse(request.body);
    // Proven before it is kept: Apple must take a token signed with it.
    const apple = new AppStoreConnect({
      keyId: input.keyId,
      issuerId: input.issuerId,
      privateKey: input.privateKey,
    });
    try {
      await apple.request("GET", "/v1/apps?limit=1");
    } catch (error) {
      throw ZelyqError.badRequest(
        `Apple did not accept this key: ${(error as Error).message.slice(0, 200)}`,
      );
    }
    await putSecret(
      user,
      project.teamId,
      STORE_SECRETS.appstoreKey,
      input.privateKey,
      "App Store Connect API key (.p8), for the App Store",
    );
    await stores.patch(project, {
      app: { appleKeyId: input.keyId, appleIssuerId: input.issuerId },
    });
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "store.apple_key_added",
      detail: { keyId: input.keyId },
    });
    return view(project, false);
  });

  app.post<P>("/api/projects/:id/store/play-account", async (request) => {
    const user = access.requireUser(request);
    const project = await open(request, user, "admin");
    const { json } = z
      .object({ json: z.string().trim().min(100).max(15_000) })
      .strict()
      .parse(request.body);
    let account: ReturnType<typeof readServiceAccount>;
    try {
      account = readServiceAccount(json);
      await new GooglePlay(account, "check.only").verify();
    } catch (error) {
      throw ZelyqError.badRequest(
        `Google did not accept this service account: ${(error as Error).message.slice(0, 200)}`,
      );
    }
    await putSecret(
      user,
      project.teamId,
      STORE_SECRETS.playServiceAccount,
      json,
      "Google Play service account (JSON key)",
    );
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "store.play_account_added",
      detail: { account: account.client_email },
    });
    return view(project, false);
  });

  // Zelyq makes the Android upload key and keeps it in the team's Vault.
  app.post<P>("/api/projects/:id/store/upload-key", async (request) => {
    const user = access.requireUser(request);
    const project = await open(request, user, "admin");
    if (await deps.store.vault.findByName(project.teamId, STORE_SECRETS.androidKeystore)) {
      throw new ZelyqError(
        "conflict",
        "The team already has an Android upload key. Google Play knows apps by it: a new one needs Google's reset.",
      );
    }
    const kit = await stores.kit(project.id);
    const made = makeUploadKeystore({
      commonName: kit.app.package ?? project.name,
      organization: project.name,
    });
    await putSecret(
      user,
      project.teamId,
      STORE_SECRETS.androidKeystore,
      made.keystore,
      "Android upload keystore (PKCS#12, base64)",
    );
    await putSecret(
      user,
      project.teamId,
      STORE_SECRETS.androidKeystorePassword,
      made.password,
      "Android upload keystore password",
    );
    await putSecret(
      user,
      project.teamId,
      STORE_SECRETS.androidKeyPassword,
      made.password,
      "Android upload key password",
    );
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "store.upload_key_made",
      detail: { sha256: made.sha256 },
    });
    return { sha1: made.sha1, sha256: made.sha256, validUntil: made.validUntil, alias: made.alias };
  });

  // The demo account's password: App Review signs in with it, and so do the screenshots.
  // Kept only in Vault; never in the kit, a message or a note.
  app.post<P>("/api/projects/:id/store/demo-password", async (request) => {
    const user = access.requireUser(request);
    const project = await open(request, user, "admin");
    const { password } = z
      .object({ password: z.string().min(1).max(500) })
      .strict()
      .parse(request.body);
    await putSecret(
      user,
      project.teamId,
      STORE_SECRETS.reviewDemoPassword,
      password,
      "Password of the demo account App Review and the store screenshots sign in with",
    );
    await access.recordChange(user, {
      teamId: project.teamId,
      projectId: project.id,
      action: "store.demo_password_set",
      detail: {},
    });
    return view(project, false);
  });

  // The newest signed .aab, for the one upload Google asks a person to do by hand.
  app.get<P>("/api/projects/:id/store/android-bundle", async (request, reply) => {
    const project = await open(request, access.requireUser(request), "editor");
    const kit = await stores.kit(project.id);
    const runId = kit.builds.googleplay?.runId;
    if (!runId) throw ZelyqError.notFound("Build", "googleplay");
    const bytes = await stores.androidBundle(runId).catch(plain);
    const name = `${project.name.replace(/[^A-Za-z0-9._-]+/g, "-")}-${kit.builds.googleplay?.build ?? "build"}.aab`;
    reply.header("content-disposition", `attachment; filename="${name}"`);
    reply.type("application/octet-stream");
    return bytes;
  });
}

function toStoreProject(project: Project): StoreProject {
  return { id: project.id, name: project.name, teamId: project.teamId, template: project.template };
}

export type { StoreId };
