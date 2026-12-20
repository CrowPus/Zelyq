import { isMap, parseDocument, stringify } from "yaml";
import { z } from "zod";
import {
  ANDROID_ARCHITECTURES,
  ANDROID_BUILD_TYPES,
  EAS_PROFILE_NAME,
  EXPO_DISTRIBUTIONS,
  EXPO_PLATFORMS,
  PLAY_SUBMIT_TRACKS,
  type PlaySubmitTrack,
} from "./eas.js";
import { APPLE_ISSUER_ID } from "./stores.js";

/**
 * Pipelines — the work after the code is written, run the same way every time.
 *
 * A pipeline is a YAML file: stages run in order, steps inside a stage run in
 * order, and a step is either `checkout` (get the source) or `run` (commands).
 * Everything else — npm, docker, kubectl — is a command inside `run`.
 *
 * This module is imported by the browser as well as the server, so the editor
 * validates with exactly the rules the server enforces.
 */

// ---------------------------------------------------------------------------
// Durations: "90s", "30m", "1h", "1h30m", or a number of seconds
// ---------------------------------------------------------------------------

const MAX_DURATION_SECONDS = 24 * 60 * 60;

/** Seconds for a duration, or null when it cannot be read. */
export function parseDuration(value: string | number): number | null {
  if (typeof value === "number") return Number.isInteger(value) && value > 0 ? value : null;
  const text = value.trim();
  if (!/^(\d+d)?(\d+h)?(\d+m)?(\d+s)?$/.test(text) || text === "") return null;
  const part = (unit: string) => Number(new RegExp(`(\\d+)${unit}`).exec(text)?.[1] ?? 0);
  const seconds = part("d") * 86400 + part("h") * 3600 + part("m") * 60 + part("s");
  return seconds > 0 ? seconds : null;
}

const durationSchema = z.union([z.string(), z.number()]).transform((value, ctx) => {
  const seconds = parseDuration(value);
  if (seconds === null || seconds > MAX_DURATION_SECONDS) {
    ctx.addIssue({
      code: "custom",
      message: "Use a duration like 90s, 30m or 1h (at most 24h).",
    });
    return z.NEVER;
  }
  return seconds;
});

// ---------------------------------------------------------------------------
// Values and secrets
// ---------------------------------------------------------------------------

/** `vault://NAME` — a secret from the team's Vault, filled in when the step runs. */
export const VAULT_REFERENCE = /^vault:\/\/([A-Za-z][A-Za-z0-9_.-]{0,127})$/;

export function vaultReferenceName(value: string): string | null {
  return VAULT_REFERENCE.exec(value.trim())?.[1] ?? null;
}

const envNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Use letters, digits and underscores (STRIPE_KEY).");
const envValueSchema = z
  .union([z.string(), z.number(), z.boolean()])
  .transform((value) => String(value))
  .refine((value) => !value.startsWith("vault://") || vaultReferenceName(value) !== null, {
    message: "A Vault reference is vault://NAME, with the secret's name.",
  });
const envSchema = z.record(envNameSchema, envValueSchema);

// ---------------------------------------------------------------------------
// The pipeline file
// ---------------------------------------------------------------------------

export const PIPELINE_SHELLS = ["bash", "sh", "zsh", "pwsh", "powershell"] as const;
export type PipelineShell = (typeof PIPELINE_SHELLS)[number];

/** When a step or stage runs, relative to what happened before it. */
export const PIPELINE_CONDITIONS = ["success()", "failure()", "always()"] as const;
export type PipelineCondition = (typeof PIPELINE_CONDITIONS)[number];
const conditionSchema = z.enum(PIPELINE_CONDITIONS, {
  message: "Use success(), failure() or always().",
});

const relativePathSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (path) =>
      !path.startsWith("/") && !/^[A-Za-z]:/.test(path) && !path.split(/[\\/]/).includes(".."),
    {
      message: "Use a path inside the run's folder, like dist or build/output.",
    },
  );

// ---------------------------------------------------------------------------
// Built-in steps (see docs/pipeline-steps-plan.md)
// ---------------------------------------------------------------------------

/** Languages `setup` can put on a machine. */
export const PIPELINE_TOOLS = ["node", "python", "java", "go"] as const;
export type PipelineTool = (typeof PIPELINE_TOOLS)[number];
const TOOL_NAMES: Record<PipelineTool, string> = {
  node: "Node",
  python: "Python",
  java: "Java",
  go: "Go",
};

const toolVersionSchema = z
  .string()
  .trim()
  .regex(/^(lts|\d+(\.\d+){0,2})$/, "Use a version like 22, 22.11, 22.11.0 or lts.");

/** `setup: node@22`, `setup: node`, or `setup: {tool: node, version: "22"}`. */
const setupSchema = z
  .union([
    z.string().trim(),
    z
      .object({ tool: z.string().trim(), version: z.union([z.string(), z.number()]).optional() })
      .strict(),
  ])
  .transform((value, ctx) => {
    const [tool, version] =
      typeof value === "string"
        ? (value.split("@") as [string, string | undefined])
        : [value.tool, value.version === undefined ? undefined : String(value.version)];
    if (!(PIPELINE_TOOLS as readonly string[]).includes(tool)) {
      ctx.addIssue({ code: "custom", message: `setup knows ${PIPELINE_TOOLS.join(", ")}.` });
      return z.NEVER;
    }
    if (version !== undefined && !toolVersionSchema.safeParse(version).success) {
      ctx.addIssue({ code: "custom", message: "Use a version like 22, 22.11, 22.11.0 or lts." });
      return z.NEVER;
    }
    if (version === "lts" && tool !== "node") {
      ctx.addIssue({
        code: "custom",
        message: "lts is a Node version; give a number for other tools.",
      });
      return z.NEVER;
    }
    return { tool: tool as PipelineTool, version: version ?? null };
  });

const cachePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !/^[A-Za-z]:/.test(path) &&
      !path.split(/[\\/]/).includes("..") &&
      path !== "~",
    {
      message: "Use a folder inside the run's folder (node_modules) or in the home folder (~/.m2).",
    },
  );

/** `cache: node_modules` or `cache: {path: …, key: …}`. */
const cacheSchema = z
  .union([
    cachePathSchema,
    z
      .object({
        path: cachePathSchema,
        key: z.union([relativePathSchema, z.array(relativePathSchema).min(1).max(20)]).optional(),
      })
      .strict(),
  ])
  .transform((value) =>
    typeof value === "string"
      ? { path: value, key: null as string[] | null }
      : { path: value.path, key: value.key === undefined ? null : [value.key].flat() },
  );

const imageSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]+)?(\/[a-z0-9]+([._-][a-z0-9]+)*)*$/,
    "Use an image name without a tag, like registry.example.com/team/shop.",
  );
const tagSchema = z
  .string()
  .trim()
  .refine(
    (tag) =>
      /^[A-Za-z0-9_.${}-]{1,128}$/.test(tag) ||
      /^\$\{\{\s*steps\.[a-z][a-z0-9_-]*\.outputs\.[A-Za-z_]\w*\s*\}\}$/.test(tag),
    {
      message:
        "A tag is letters, digits, '.', '_' or '-' (or $ZELYQ_RUN_NUMBER, or a step's output).",
    },
  );

const dockerSchema = z
  .object({
    image: imageSchema,
    tags: z.array(tagSchema).min(1).max(20).default(["latest"]),
    file: relativePathSchema.optional(),
    context: relativePathSchema.optional(),
    "build-args": z
      .record(
        envNameSchema,
        envValueSchema.refine((value) => vaultReferenceName(value) === null, {
          message: "A build argument ends up inside the image: never put a Vault secret in one.",
        }),
      )
      .optional(),
    push: z.boolean().default(false),
    login: z
      .object({
        registry: z.string().trim().min(1).max(253).optional(),
        username: z.string().trim().min(1).max(200),
        password: envValueSchema.refine((value) => vaultReferenceName(value) !== null, {
          message: "A registry password must come from Vault: vault://NAME.",
        }),
      })
      .strict()
      .optional(),
  })
  .strict();

const fromVault = (what: string) =>
  envValueSchema.refine((value) => vaultReferenceName(value) !== null, {
    message: `${what} must come from Vault: vault://NAME.`,
  });

/**
 * `store-build: {platform: ios, …}` — an Expo app built and signed for the App
 * Store or Google Play. iOS runs on the team's Mac (runs-on: [macos]) and is
 * uploaded to App Store Connect from there; Android makes a signed .aab in
 * store-build/android, kept as an artifact for Google Play. The app's own
 * files are never changed: the bundle id, version and build number are put
 * into the run's copy only.
 */
const storeBuildSchema = z
  .object({
    platform: z.enum(["ios", "android"], { message: "Use ios or android." }),
    /** The version people see: 1.2.0. */
    version: z
      .string()
      .trim()
      .regex(/^\d+(\.\d+){0,2}$/, "Use a version like 1.0 or 1.2.3."),
    /** Goes up with every upload: CFBundleVersion / versionCode. */
    build: z
      .union([z.number(), z.string()])
      .transform(String)
      .refine((value) => /^\d{1,9}$/.test(value.trim()) && Number(value) >= 1, {
        message: "The build number is a whole number from 1.",
      }),
    /** iOS: com.acme.shop. */
    "bundle-id": z
      .string()
      .trim()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_-]*)+$/, "Use com.acme.shop.")
      .optional(),
    /** Android: com.acme.shop. */
    package: z
      .string()
      .trim()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/, "Use com.acme.shop.")
      .optional(),
    /** iOS: Apple's 10-character team id. */
    "team-id": z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, "Apple's team id is 10 letters and digits.")
      .optional(),
    /** iOS: the App Store Connect API key's id and issuer; the key itself from Vault. */
    "key-id": z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, "The key id is 10 letters and digits.")
      .optional(),
    "issuer-id": z
      .string()
      .trim()
      .regex(APPLE_ISSUER_ID, "The issuer id looks like a UUID.")
      .optional(),
    "api-key": fromVault("The App Store Connect key").optional(),
    /** iOS: upload to App Store Connect after the build (default). */
    upload: z.boolean().default(true),
    /** Android: the upload keystore (base64 of the file) and its passwords, from Vault. */
    keystore: fromVault("The keystore").optional(),
    "keystore-password": fromVault("The keystore password").optional(),
    "key-alias": z.string().trim().min(1).max(100).optional(),
    "key-password": fromVault("The key password").optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    const need = (keys: (keyof typeof spec)[]) => {
      for (const key of keys) {
        if (spec[key] === undefined)
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `${spec.platform} builds need ${String(key)}.`,
          });
      }
    };
    if (spec.platform === "ios") need(["bundle-id", "team-id", "key-id", "issuer-id", "api-key"]);
    else need(["package", "keystore", "keystore-password", "key-alias", "key-password"]);
  });
export type StoreBuildSpec = z.output<typeof storeBuildSchema>;

/**
 * `expo-build: {platform: android, profile: preview}` — an Expo app built from
 * its own eas.json and app config, the files `eas build` reads, on Zelyq's
 * machines instead of Expo's: the profile decides APK or bundle, debug or
 * release, store or internal, and its env; Zelyq keeps the build number when
 * eas.json says so. The built file lands in expo-build/<platform>. iOS runs on
 * the team's Mac. The app's own files are never changed.
 */
const expoBuildSchema = z
  .object({
    platform: z.enum(EXPO_PLATFORMS, { message: "Use android or ios." }),
    /** The build profile in eas.json. */
    profile: z
      .string()
      .trim()
      .regex(EAS_PROFILE_NAME, "Use a profile name from eas.json, such as preview.")
      .default("production"),
    /** A whole number, or auto: one above anything built before. Unset: as eas.json says. */
    "build-number": z
      .union([z.number(), z.string()])
      .transform(String)
      .refine(
        (value) =>
          value.trim() === "auto" || (/^\d{1,9}$/.test(value.trim()) && Number(value) >= 1),
        { message: "Use a whole number from 1, or auto." },
      )
      .optional(),
    /** Instead of the app config's version. */
    version: z
      .string()
      .trim()
      .regex(/^\d+(\.\d+){0,2}$/, "Use a version like 1.0 or 1.2.3.")
      .optional(),
    /** Instead of the app config's ids. */
    "bundle-id": z
      .string()
      .trim()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_-]*)+$/, "Use com.acme.shop.")
      .optional(),
    package: z
      .string()
      .trim()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/, "Use com.acme.shop.")
      .optional(),
    /** Instead of the profile's: Google Play needs an app-bundle. */
    "build-type": z.enum(ANDROID_BUILD_TYPES, { message: "Use apk or app-bundle." }).optional(),
    distribution: z
      .enum(EXPO_DISTRIBUTIONS, { message: "Use store, internal or simulator." })
      .optional(),
    /** Android: only these CPU types (faster); unset, all four as Expo builds. */
    architectures: z
      .array(z.enum(ANDROID_ARCHITECTURES, { message: `Use ${ANDROID_ARCHITECTURES.join(", ")}.` }))
      .min(1)
      .max(4)
      .optional(),
    /** iOS: Apple's team and the App Store Connect key that signs (and uploads). */
    "team-id": z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, "Apple's team id is 10 letters and digits.")
      .optional(),
    "key-id": z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, "The key id is 10 letters and digits.")
      .optional(),
    "issuer-id": z
      .string()
      .trim()
      .regex(APPLE_ISSUER_ID, "The issuer id looks like a UUID.")
      .optional(),
    "api-key": fromVault("The App Store Connect key").optional(),
    /**
     * iOS: the team's Apple Distribution certificate (the .p12 file, base64) and its password,
     * from Vault. With the App Store Connect key, Zelyq makes the app's profile at Apple and signs
     * with them: nothing is created on the Mac, and the team's own certificate signs every build.
     */
    certificate: fromVault("The certificate").optional(),
    "certificate-password": fromVault("The certificate password").optional(),
    /**
     * iOS: instead of profiles made at Apple with the key, the team's own (each .mobileprovision,
     * base64, from Vault), by the bundle id it is for: the app's, and one for each extension
     * (com.acme.shop.share). Signs with the certificate and no App Store Connect key, as an Apple
     * Enterprise account (in-house) does.
     */
    "provisioning-profiles": z
      .record(
        z
          .string()
          .trim()
          .regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_-]*)+$/, "Use com.acme.shop."),
        fromVault("A provisioning profile"),
      )
      .refine(
        (profiles) => Object.keys(profiles).length >= 1 && Object.keys(profiles).length <= 20,
        {
          message: "Give from 1 to 20 profiles, one for each bundle id.",
        },
      )
      .optional(),
    /**
     * Store builds: send the build to the store once it is built. iOS: to App Store Connect, on
     * by default. Android: to Google Play, on by default when the step has service-account.
     * false: only build and keep it, to submit later from the run's page.
     */
    upload: z.boolean().optional(),
    /**
     * Android: the Google Play service account's JSON key, from Vault (the Store page keeps it as
     * GOOGLE_PLAY_SERVICE_ACCOUNT). With it, the built .aab goes to Google Play as eas submit sends
     * it: the track and release from eas.json's submit profile of the same name.
     */
    "service-account": fromVault("The Google Play service account").optional(),
    /** Android: the Google Play track, instead of eas.json's submit profile. */
    track: z
      .enum(PLAY_SUBMIT_TRACKS, { message: `Use ${PLAY_SUBMIT_TRACKS.join(", ")}.` })
      .optional(),
    /** Android: the upload keystore (base64 of the file) and its passwords, from Vault. */
    keystore: fromVault("The keystore").optional(),
    "keystore-password": fromVault("The keystore password").optional(),
    "key-alias": z.string().trim().min(1).max(100).optional(),
    "key-password": fromVault("The key password").optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    const only = (keys: (keyof typeof spec)[], platform: string) => {
      for (const key of keys) {
        if (spec[key] !== undefined)
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `${String(key)} is for ${platform} builds.`,
          });
      }
    };
    if (spec.platform === "ios") {
      only(
        [
          "package",
          "build-type",
          "architectures",
          "keystore",
          "keystore-password",
          "key-alias",
          "key-password",
          "service-account",
          "track",
        ],
        "Android",
      );
      const profiles = spec["provisioning-profiles"] !== undefined;
      if (
        spec.certificate !== undefined ||
        spec["certificate-password"] !== undefined ||
        profiles
      ) {
        // The team's certificate signs, with the team's own profiles, or with profiles the key makes
        // at Apple (the key also uploads). The team is the certificate's own.
        const needed = profiles
          ? (["certificate", "certificate-password"] as const)
          : (["certificate", "certificate-password", "key-id", "issuer-id", "api-key"] as const);
        for (const key of needed.filter((k) => spec[k] === undefined))
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: profiles
              ? "Signing with the team's profiles needs certificate and certificate-password."
              : `Signing with the team's certificate needs ${needed.join(", ")}.`,
          });
        if (profiles) {
          // The key is optional here (it uploads), but then it is all of it.
          const apple = ["key-id", "issuer-id", "api-key"] as const;
          const given = apple.filter((key) => spec[key] !== undefined);
          if (given.length > 0 && given.length < apple.length)
            for (const key of apple.filter((k) => spec[k] === undefined))
              ctx.addIssue({
                code: "custom",
                path: [key],
                message: `The App Store Connect key needs ${apple.join(", ")}.`,
              });
        }
      } else {
        const apple = ["team-id", "key-id", "issuer-id", "api-key"] as const;
        const given = apple.filter((key) => spec[key] !== undefined);
        if (given.length > 0 && given.length < apple.length) {
          for (const key of apple.filter((k) => spec[k] === undefined))
            ctx.addIssue({
              code: "custom",
              path: [key],
              message: `Signing with the App Store Connect key needs ${apple.join(", ")}.`,
            });
        }
      }
    } else {
      only(
        [
          "bundle-id",
          "team-id",
          "key-id",
          "issuer-id",
          "api-key",
          "certificate",
          "certificate-password",
          "provisioning-profiles",
        ],
        "iOS",
      );
      if (spec.track !== undefined && spec["service-account"] === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["track"],
          message: "track is where Google Play puts the build: give the step service-account too.",
        });
      if (spec.distribution === "simulator")
        ctx.addIssue({
          code: "custom",
          path: ["distribution"],
          message: "Android has no simulator builds: use internal or store.",
        });
      const keys = ["keystore", "keystore-password", "key-password"] as const;
      const given = keys.filter((key) => spec[key] !== undefined);
      if (given.length > 0 && given.length < keys.length) {
        for (const key of keys.filter((k) => spec[k] === undefined))
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `Signing with an upload key needs ${keys.join(", ")}.`,
          });
      }
    }
  });
export type ExpoBuildSpec = z.output<typeof expoBuildSchema>;

export const APPROVERS = ["admins", "editors"] as const;
export type Approvers = (typeof APPROVERS)[number];
const MAX_APPROVAL_SECONDS = 7 * 24 * 60 * 60;

/** `approval: Deploy?` or `approval: {message, approvers, timeout, allow-self}`. */
const approvalSchema = z
  .preprocess(
    // The short form is just the question.
    (value) => (typeof value === "string" ? { message: value } : value),
    z
      .object({
        message: z.string().trim().min(1, "Say what is being approved.").max(500),
        approvers: z.enum(APPROVERS, { message: "Use admins or editors." }).optional(),
        timeout: z
          .union([z.string(), z.number()])
          .transform((value, ctx) => {
            const seconds = parseDuration(value);
            if (seconds === null || seconds > MAX_APPROVAL_SECONDS) {
              ctx.addIssue({
                code: "custom",
                message: "Use a duration like 4h or 2d, at most 7d.",
              });
              return z.NEVER;
            }
            return seconds;
          })
          .optional(),
        "allow-self": z.boolean().optional(),
      })
      .strict(),
  )
  .transform((form) => ({
    message: form.message,
    approvers: form.approvers ?? ("admins" as Approvers),
    timeout: form.timeout ?? 24 * 60 * 60,
    allowSelf: form["allow-self"] ?? true,
  }));

/** Environment names: staging, production, eu-1 … */
export const environmentNameSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, "Use lower-case letters, digits and '-' (staging, production).");

/**
 * A host name people type in a browser: shop.example.com. Lower-case letters,
 * digits, '-' and dots, at least two parts; checked part by part, never by a
 * pattern that could run slow, and safe to write into the proxy's config.
 */
export const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253, "Keep the name under 253 characters.")
  .refine((name) => {
    const parts = name.split(".");
    return (
      parts.length >= 2 &&
      parts.every(
        (part) =>
          part.length >= 1 &&
          part.length <= 63 &&
          /^[a-z0-9-]+$/.test(part) &&
          !part.startsWith("-") &&
          !part.endsWith("-"),
      ) &&
      /^[a-z]/.test(parts[parts.length - 1] ?? "")
    );
  }, "Use a name like shop.example.com.");

const oneLine = (what: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((value) => !/[\r\n]/.test(value), `Keep the ${what} on one line.`);

const deployNameSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{0,29}$/, "Use lower-case letters, digits and '-' (uploads).");

/**
 * What a deploy keeps and runs beside the app. Stored on every deployment, so
 * a roll back or a promote sets the app up exactly as it was.
 */
export interface DeployOptions {
  /** Folders that survive every new version: kept on the machine, per app and environment. */
  volumes: { name: string; path: string }[];
  /** Other processes from the same image: a worker, a scheduler. Only the web one gets the address. */
  processes: Record<string, string>;
  /** Run in the new version before it takes traffic: the app's database update. */
  migrate: string | null;
  /** Memory for each container, as Docker writes it (512m, 2g); null: a share of the machine. */
  memory: string | null;
  /** A database beside the app, its data kept, DATABASE_URL given to the app. */
  database: "postgres" | null;
  /**
   * No address of its own: no name on the proxy, no port on the machine. Other
   * apps on the machine's private network reach it at <app>.<environment>.
   */
  private: boolean;
}

export const NO_DEPLOY_OPTIONS: DeployOptions = {
  volumes: [],
  processes: {},
  migrate: null,
  memory: null,
  database: null,
  private: false,
};

/** A stored deployment's options, whatever an older row holds. */
export function deployOptionsOf(json: string | null | undefined): DeployOptions {
  try {
    const value = JSON.parse(json ?? "{}") as Partial<DeployOptions>;
    return {
      volumes: Array.isArray(value.volumes) ? value.volumes : [],
      processes: value.processes && typeof value.processes === "object" ? value.processes : {},
      migrate: typeof value.migrate === "string" ? value.migrate : null,
      memory: typeof value.memory === "string" ? value.memory : null,
      database: value.database === "postgres" ? "postgres" : null,
      // Rows from before private apps have none: they keep the address they had.
      private: value.private === true,
    };
  } catch {
    return { ...NO_DEPLOY_OPTIONS };
  }
}

/** `deploy: {to: production, port: 3000, …}` — see docs/deploy-plan.md. */
const deploySchema = z
  .object({
    to: environmentNameSchema,
    app: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use lower-case letters, digits and '-' (shop).")
      .optional(),
    port: z.number().int().min(1).max(65535),
    "host-port": z.number().int().min(1).max(65535).optional(),
    health: z
      .string()
      .trim()
      .regex(/^\/[^\s]*$/, "A path on the app, like / or /health.")
      .default("/"),
    "health-timeout": durationSchema.optional(),
    url: z.string().url("Use the full address, like https://shop.example.com.").optional(),
    /** The app's own name on an environment with a domain, instead of <app>.<domain>. */
    domain: domainSchema.optional(),
    /** How the app starts, when it has no Dockerfile: `node server.js`, `gunicorn app:app`. */
    start: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((value) => !/[\r\n]/.test(value), "Keep the start command on one line.")
      .optional(),
    /** Folders kept across versions: `[{name: uploads, path: /app/uploads}]`, or `[uploads:/app/uploads]`. */
    volumes: z
      .array(
        z.preprocess(
          // The short form people know from Docker: name:/path.
          (value) => {
            if (typeof value !== "string") return value;
            const colon = value.indexOf(":");
            return colon > 0
              ? { name: value.slice(0, colon).trim(), path: value.slice(colon + 1).trim() }
              : { name: value.trim(), path: "" };
          },
          z
            .object({
              name: deployNameSchema,
              path: z
                .string()
                .trim()
                .regex(
                  /^\/[A-Za-z0-9._/-]*$/,
                  "Use the folder's full path in the app, like /app/uploads (uploads:/app/uploads).",
                ),
            })
            .strict(),
        ),
      )
      .max(10)
      .optional(),
    /** Other processes from the same image: `{worker: node worker.js}`. */
    processes: z
      .record(deployNameSchema, oneLine("command"))
      .refine((value) => Object.keys(value).length <= 5, "At most 5 processes.")
      .refine((value) => !("web" in value), "web is the app itself; name the others.")
      .optional(),
    /** The database update, run in the new version before it takes traffic: `npm run migrate`. */
    migrate: oneLine("database update command").optional(),
    /** Memory for each container: 512m, 2g. */
    memory: z
      .string()
      .trim()
      .regex(/^[1-9][0-9]{0,5}[mg]$/, "Use a size like 512m or 2g.")
      .optional(),
    /** A database beside the app: DATABASE_URL is given to it, its data kept. */
    database: z.enum(["postgres"]).optional(),
    /** No public address: reached only by other apps on the machine's private network. */
    private: z.boolean().optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.private) {
      for (const key of ["domain", "url", "host-port"] as const) {
        if (spec[key] !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `A private app has no address: remove ${key}:, or private: true.`,
          });
        }
      }
    }
    const names = new Set<string>();
    for (const [index, volume] of (spec.volumes ?? []).entries()) {
      if (names.has(volume.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["volumes", index, "name"],
          message: `Two folders are called ${volume.name}.`,
        });
      }
      names.add(volume.name);
    }
  });

/** The options of a `deploy:` step, as a deploy stores them. */
export function deployOptionsFrom(spec: {
  volumes?: { name: string; path: string }[] | undefined;
  processes?: Record<string, string> | undefined;
  migrate?: string | undefined;
  memory?: string | undefined;
  database?: "postgres" | undefined;
  private?: boolean | undefined;
}): DeployOptions {
  return {
    volumes: spec.volumes ?? [],
    processes: spec.processes ?? {},
    migrate: spec.migrate ?? null,
    memory: spec.memory ?? null,
    database: spec.database ?? null,
    private: spec.private ?? false,
  };
}

/** `pipeline: {run: Shop deploy, wait: true, with: {…}}` — start a downstream pipeline. */
const pipelineStepSchema = z
  .object({
    run: z.string().trim().min(1).max(100),
    wait: z.boolean().default(true),
    with: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]).transform(String))
      .default({}),
  })
  .strict();

/** `download: {artifact: dist, from: upstream}` — files another run kept. */
const downloadSchema = z
  .object({
    artifact: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]{1,100}$/, "Use the artifact's name, like dist."),
    from: z.string().trim().min(1).max(100).default("upstream"),
    path: relativePathSchema.optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Plugins: a packaged set of steps, installed for a team, used with `plugin:`
// ---------------------------------------------------------------------------

/** acme/slack-notify@1.2.0 — a publisher, a name and an exact version. */
const PLUGIN_REF =
  /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9][a-z0-9-]{0,62})@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9-]{0,62}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A `plugin:` value's parts, or null when it is not publisher/name@version. */
export function parsePluginRef(ref: string): { pluginId: string; version: string } | null {
  const match = PLUGIN_REF.exec(ref.trim());
  return match ? { pluginId: `${match[1]}/${match[2]}`, version: match[3] ?? "" } : null;
}

export const PLUGIN_CATEGORIES = [
  "notifications",
  "deploy",
  "cloud",
  "testing",
  "security",
  "build",
  "other",
] as const;

const pluginInputNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "Use letters, digits and underscores.");

const pluginInputSchema = z
  .object({
    description: z.string().trim().max(300).optional(),
    required: z.boolean().default(false),
    default: z.union([z.string(), z.number(), z.boolean()]).transform(String).optional(),
    /** Must be given as vault://NAME; masked in the log. */
    secret: z.boolean().default(false),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.secret && input.default !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["default"],
        message: "A secret input has no default.",
      });
    }
  });

const pluginStepSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    run: z.string().min(1).max(100_000).optional(),
    setup: setupSchema.optional(),
    cache: cacheSchema.optional(),
    shell: z
      .enum(PIPELINE_SHELLS, { message: `Use one of: ${PIPELINE_SHELLS.join(", ")}.` })
      .optional(),
    env: z
      .record(
        envNameSchema,
        z.string().refine((value) => vaultReferenceName(value) === null, {
          message: "A plugin takes secrets as inputs, never vault:// in its own file.",
        }),
      )
      .optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    const kinds = (["run", "setup", "cache"] as const).filter((kind) => step[kind] !== undefined);
    if (kinds.length !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          kinds.length === 0
            ? "A plugin's step is one of: run, setup, cache."
            : `A step is one thing; this one has ${kinds.join(" and ")}.`,
      });
    }
  });

/** zelyq-plugin.yml: what a plugin is, what it takes, and the steps it runs. */
export const pluginManifestSchema = z
  .object({
    id: z.string().regex(PLUGIN_ID, "Use publisher/name, in lower-case letters, digits and '-'."),
    version: z.string().regex(SEMVER, "Use a version like 1.2.0."),
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(500),
    category: z
      .enum(PLUGIN_CATEGORIES, { message: `Use one of: ${PLUGIN_CATEGORIES.join(", ")}.` })
      .default("other"),
    "runs-on": z
      .object({
        os: z
          .array(z.enum(["linux", "macos", "windows"]))
          .min(1)
          .optional(),
        /** Tools the machine must have, as a reminder for whoever installs it. */
        needs: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
      })
      .strict()
      .optional(),
    inputs: z.record(pluginInputNameSchema, pluginInputSchema).default({}),
    outputs: z.record(pluginInputNameSchema, z.string().trim().max(300)).default({}),
    steps: z.array(pluginStepSchema).min(1, "A plugin needs at least one step.").max(30),
  })
  .strict();
export type PluginManifest = z.output<typeof pluginManifestSchema>;
export type PluginStep = PluginManifest["steps"][number];

/** Reads a zelyq-plugin.yml: the manifest, or what is wrong with it. */
export function parsePluginManifest(
  text: string,
): { ok: true; manifest: PluginManifest } | { ok: false; message: string } {
  const document = parseDocument(text, { prettyErrors: false, uniqueKeys: true });
  if (document.errors.length > 0) {
    return {
      ok: false,
      message: `not valid YAML: ${document.errors[0]?.message.split("\n")[0] ?? ""}`,
    };
  }
  const parsed = pluginManifestSchema.safeParse(document.toJS());
  if (parsed.success) return { ok: true, manifest: parsed.data };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    message: `${issue?.path.length ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "not valid"}`,
  };
}

/**
 * What a `plugin:` step gives a plugin, against what the plugin takes:
 * unknown names, missing required inputs, and secrets typed instead of
 * taken from Vault. Empty when it is right.
 */
export function pluginInputProblems(
  manifest: Pick<PluginManifest, "id" | "inputs">,
  given: Record<string, string>,
): string[] {
  const problems: string[] = [];
  for (const name of Object.keys(given)) {
    if (!(name in manifest.inputs)) problems.push(`${manifest.id} has no input called ${name}.`);
  }
  for (const [name, input] of Object.entries(manifest.inputs)) {
    const value = given[name];
    if (value === undefined) {
      if (input.required && input.default === undefined) {
        problems.push(`${manifest.id} needs with: ${name}.`);
      }
      continue;
    }
    if (input.secret && vaultReferenceName(value) === null) {
      problems.push(`${manifest.id}'s ${name} is a secret: give it as vault://NAME.`);
    }
  }
  return problems;
}

/** A plugin installed for a team, as the Plugins page and the API show it. */
export interface PipelinePluginSummary {
  id: string;
  pluginId: string;
  version: string;
  name: string;
  description: string;
  category: string;
  os: string[] | null;
  needs: string[];
  inputs: {
    name: string;
    description: string | null;
    required: boolean;
    default: string | null;
    secret: boolean;
  }[];
  outputs: { name: string; description: string }[];
  steps: string[];
  sha256: string;
  sizeBytes: number;
  installedBy: { id: string; name: string } | null;
  installedAt: string;
  /** Pipelines of the team whose file uses this version. */
  usedBy: { id: string; name: string }[];
}

export const STEP_KINDS = [
  "run",
  "checkout",
  "setup",
  "cache",
  "docker",
  "approval",
  "deploy",
  "pipeline",
  "download",
  "plugin",
  "store-build",
  "expo-build",
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

const stepSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    /** For `${{ steps.ID.outputs.NAME }}` in later steps. */
    id: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,39}$/, "Use lower-case letters, digits, '_' or '-' (meta).")
      .optional(),
    /** JUnit XML file(s) the step writes, read after it ends. */
    tests: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .refine((value) => !value.startsWith("/") && !value.split(/[\\/]/).includes(".."), {
        message: "Use a path inside the run's folder, like reports/*.xml.",
      })
      .optional(),
    run: z.string().min(1).max(100_000).optional(),
    checkout: z.literal(true).optional(),
    setup: setupSchema.optional(),
    cache: cacheSchema.optional(),
    docker: dockerSchema.optional(),
    approval: approvalSchema.optional(),
    deploy: deploySchema.optional(),
    pipeline: pipelineStepSchema.optional(),
    download: downloadSchema.optional(),
    "store-build": storeBuildSchema.optional(),
    "expo-build": expoBuildSchema.optional(),
    /** An installed plugin, at an exact version: acme/slack-notify@1.2.0. */
    plugin: z
      .string()
      .trim()
      .refine((value) => parsePluginRef(value) !== null, {
        message: "Name a plugin and its exact version: acme/slack-notify@1.2.0.",
      })
      .optional(),
    /** A plugin's inputs. */
    with: z
      .record(
        pluginInputNameSchema,
        z.union([z.string(), z.number(), z.boolean()]).transform(String),
      )
      .optional(),
    retry: z.number().int().min(0).max(5).optional(),
    shell: z
      .enum(PIPELINE_SHELLS, { message: `Use one of: ${PIPELINE_SHELLS.join(", ")}.` })
      .optional(),
    timeout: durationSchema.optional(),
    "continue-on-error": z.boolean().optional(),
    "working-directory": relativePathSchema.optional(),
    env: envSchema.optional(),
    if: conditionSchema.optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    if (
      step.retry !== undefined &&
      (step.deploy ||
        step.approval ||
        step.pipeline ||
        step.download ||
        step.plugin ||
        step["store-build"] ||
        step["expo-build"])
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["retry"],
        message: "retry is for run, checkout, setup and docker steps.",
      });
    }
    if (step.with !== undefined && step.plugin === undefined) {
      ctx.addIssue({ code: "custom", path: ["with"], message: "with: is for a plugin: step." });
    }
    const kinds = STEP_KINDS.filter((kind) => step[kind] !== undefined);
    if (kinds.length !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          kinds.length === 0
            ? `A step needs one of: ${STEP_KINDS.join(", ")}.`
            : `A step is one thing; this one has ${kinds.join(" and ")}. Make them separate steps.`,
      });
    }
  });

/** Which kind a (valid) step is. */
export function stepKind(step: { [K in StepKind]?: unknown }): StepKind {
  return STEP_KINDS.find((kind) => step[kind] !== undefined) ?? "run";
}

/** What a step is called in the run's list, when the file does not name it. */
export function stepLabel(step: PipelineStep): string {
  if (step.name) return step.name;
  switch (stepKind(step)) {
    case "checkout":
      return "Checkout";
    case "setup":
      return `Set up ${TOOL_NAMES[step.setup?.tool ?? "node"]}${step.setup?.version ? ` ${step.setup.version}` : ""}`;
    case "cache":
      return `Cache ${step.cache?.path ?? ""}`;
    case "docker":
      return `Docker: ${step.docker?.image.split("/").pop() ?? ""}${step.docker?.push ? " (push)" : ""}`;
    case "approval":
      return "Approval";
    case "deploy":
      return `Deploy to ${step.deploy?.to ?? ""}`;
    case "pipeline":
      return `Run ${step.pipeline?.run ?? ""}`;
    case "download":
      return `Download ${step.download?.artifact ?? ""}`;
    case "plugin":
      return `Plugin ${parsePluginRef(step.plugin ?? "")?.pluginId ?? step.plugin ?? ""}`;
    case "store-build":
      return step["store-build"]?.platform === "ios"
        ? `Build for the App Store (${step["store-build"].version} (${step["store-build"].build}))`
        : `Build for Google Play (${step["store-build"]?.version ?? ""} (${step["store-build"]?.build ?? ""}))`;
    case "expo-build":
      return `Build ${step["expo-build"]?.platform === "ios" ? "iOS" : "Android"} with eas.json (${step["expo-build"]?.profile ?? "production"})`;
    default: {
      const first = (step.run ?? "").trim().split("\n")[0] ?? "";
      return first.length > 60 ? `${first.slice(0, 57)}…` : first || "Run";
    }
  }
}

const runsOnSchema = z.union([
  z.string().trim().min(1).max(100),
  z.array(z.string().trim().min(1).max(50)).min(1).max(20),
]);

const stageSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    if: conditionSchema.optional(),
    /** A machine of its own for this stage, instead of the run's. */
    "runs-on": runsOnSchema.optional(),
    /** Runs at the same time as the stage above it. */
    parallel: z.boolean().optional(),
    /**
     * The stages above it this one waits for, by name. Once any stage says
     * what it waits for, every stage starts as soon as its own are done.
     */
    needs: z
      .union([
        z.string().trim().min(1).max(100),
        z.array(z.string().trim().min(1).max(100)).max(50),
      ])
      .optional(),
    /** One copy's values, once a `matrix:` stage is split into copies. */
    matrix: z.record(z.string(), z.string()).optional(),
    steps: z.array(stepSchema).min(1, "A stage needs at least one step.").max(100),
  })
  .strict();

const sourceSchema = z
  .object({
    app: z.string().trim().min(1).max(200).optional(),
    repo: z.string().url("Use the repository's https:// address.").optional(),
    ref: z.string().trim().min(1).max(200).optional(),
    token: envValueSchema.optional(),
    /** Tell GitHub / GitLab how a run for a commit went (✓ / ✗ on the commit). */
    "report-status": z.boolean().optional(),
  })
  .strict()
  .superRefine((source, ctx) => {
    if ((source.app === undefined) === (source.repo === undefined)) {
      ctx.addIssue({ code: "custom", message: "A source is either app: or repo: — one of them." });
    }
    if (source.repo && !source.repo.startsWith("https://")) {
      ctx.addIssue({
        code: "custom",
        path: ["repo"],
        message: "Use the repository's https:// address.",
      });
    }
    if (source.token !== undefined && vaultReferenceName(source.token) === null) {
      ctx.addIssue({
        code: "custom",
        path: ["token"],
        message: "A token must come from Vault: vault://NAME, never typed into the file.",
      });
    }
  });

const artifactSchema = z
  .object({
    name: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]{1,100}$/, "Use letters, digits, '.', '_' or '-'."),
    path: relativePathSchema,
  })
  .strict();

const notifySchema = z
  .object({
    webhook: envValueSchema.refine((value) => vaultReferenceName(value) !== null, {
      message: "A notification address must come from Vault: vault://NAME.",
    }),
    on: z
      .array(z.enum(["passed", "failed", "cancelled", "timed_out", "waiting"]))
      .min(1)
      .optional(),
  })
  .strict();

export const CONCURRENCY_MODES = ["one-at-a-time", "newest-wins"] as const;
export type ConcurrencyMode = (typeof CONCURRENCY_MODES)[number];

const inputNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "Use letters, digits and underscores (environment).");
const inputSchema = z
  .object({
    description: z.string().trim().max(300).optional(),
    choices: z
      .array(z.union([z.string(), z.number()]).transform(String))
      .min(1)
      .max(50)
      .optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).transform(String).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.choices && input.default !== undefined && !input.choices.includes(input.default)) {
      ctx.addIssue({
        code: "custom",
        path: ["default"],
        message: "The default must be one of the choices.",
      });
    }
  });
export type PipelineInput = z.output<typeof inputSchema>;

export const pipelineFileSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    "runs-on": runsOnSchema,
    source: sourceSchema.optional(),
    env: envSchema.optional(),
    timeout: durationSchema.optional(),
    stages: z.array(stageSchema).min(1, "A pipeline needs at least one stage.").max(50),
    artifacts: z.array(artifactSchema).max(20).optional(),
    notify: notifySchema.optional(),
    inputs: z.record(inputNameSchema, inputSchema).optional(),
    services: z
      .record(
        z
          .string()
          .regex(/^[a-z][a-z0-9_]{0,30}$/, "Use lower-case letters, digits and '_' (postgres)."),
        z
          .object({
            image: z.string().trim().min(1).max(300),
            env: envSchema.optional(),
            port: z.number().int().min(1).max(65535),
          })
          .strict(),
      )
      .refine((services) => Object.keys(services).length <= 5, { message: "At most 5 services." })
      .optional(),
    concurrency: z
      .enum(CONCURRENCY_MODES, { message: "Use one-at-a-time or newest-wins." })
      .optional(),
    keep: z
      .object({
        runs: z.number().int().min(1).max(10_000).optional(),
        artifacts: z
          .union([z.string(), z.number()])
          .transform((value, ctx) => {
            const seconds = parseDuration(value);
            if (seconds === null || seconds > 3650 * 86_400) {
              ctx.addIssue({ code: "custom", message: "Use a duration like 14d." });
              return z.NEVER;
            }
            return seconds;
          })
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((file, ctx) => {
    const names = new Set<string>();
    file.stages.forEach((stage, index) => {
      if (names.has(stage.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["stages", index, "name"],
          message: `Two stages are called "${stage.name}".`,
        });
      }
      names.add(stage.name);
    });
    // Copies of one matrix stage share their steps' ids.
    const ids = new Map<string, string>();
    for (const [stageIndex, stage] of file.stages.entries()) {
      const family = stage.matrix ? matrixFamily(stage.name) : null;
      const own = new Set<string>();
      for (const [stepIndex, step] of stage.steps.entries()) {
        if (!step.id) continue;
        const seen = ids.get(step.id);
        if (own.has(step.id) || (seen !== undefined && (family === null || seen !== family))) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", stageIndex, "steps", stepIndex, "id"],
            message: `Two steps have the id ${step.id}.`,
          });
        }
        own.add(step.id);
        ids.set(step.id, family ?? "");
      }
    }
    const plan = stagePlan(file);
    file.stages.forEach((stage, index) => {
      if (plan.graph) {
        if (stage.parallel) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", index, "parallel"],
            message:
              "This pipeline uses needs:, so say what the stage waits for with needs: instead of parallel:.",
          });
        }
        for (const name of needsOf(stage)) {
          const found = findStages(file.stages, name, file.stages.length);
          const above = found.filter((other) => other < index);
          if (above.length === 0) {
            ctx.addIssue({
              code: "custom",
              path: ["stages", index, "needs"],
              message: found.some((other) => other >= index)
                ? `${name} is not above ${stage.name}; a stage can only wait for stages above it.`
                : `${stage.name} waits for ${name}, but no stage above it is called that.`,
            });
          }
        }
      }
      if (stage.parallel && index === 0 && !plan.graph) {
        ctx.addIssue({
          code: "custom",
          path: ["stages", 0, "parallel"],
          message: "The first stage has no stage above it to run beside.",
        });
      }
      // A stage on a machine of its own cannot stop and wait for a person or another run.
      if (!plan.own[index]) return;
      stage.steps.forEach((step, stepIndex) => {
        if (step.approval || step.pipeline?.wait) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", index, "steps", stepIndex],
            message: step.approval
              ? "An approval needs a stage on the run's own machine (no runs-on, and not at the same time as another stage)."
              : "A pipeline step that waits needs a stage on the run's own machine; add wait: false.",
          });
        }
      });
    });
    if (plan.levels.some((level) => level.length > MAX_PARALLEL)) {
      ctx.addIssue({
        code: "custom",
        path: ["stages"],
        message: `At most ${MAX_PARALLEL} stages run at the same time.`,
      });
    }
    const checkouts = file.stages.flatMap((stage) => stage.steps).filter((step) => step.checkout);
    if (checkouts.length > 0 && !file.source) {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message: "checkout: true needs a source: (an app or a repo).",
      });
    }
  });

export type PipelineFile = z.output<typeof pipelineFileSchema>;

/** Stages (and matrix copies) that run at the same time, at most. */
export const MAX_PARALLEL = 20;

/** The stage a matrix copy came from: "Test (20, linux)" → "Test". */
function matrixFamily(name: string): string {
  return name.replace(/ \([^()]*\)$/, "");
}

/** What a stage plan needs to know of each stage. */
interface PlanStage {
  name: string;
  "runs-on"?: unknown;
  parallel?: boolean;
  needs?: string | string[];
  matrix?: unknown;
}

/** How a run's stages follow each other. */
export interface StagePlan {
  /** The file says what each stage waits for (needs:), rather than going top to bottom. */
  graph: boolean;
  /** Per stage, the stages it waits for directly, by index (always above it). */
  needs: number[][];
  /** Columns for the picture: a stage stands one column after the last it waits for. */
  levels: number[][];
  /** Per stage: on a machine of its own (it names one, or may run beside another stage). */
  own: boolean[];
}

/** The names a stage waits for, as a list. */
export function needsOf(stage: { needs?: string | string[] }): string[] {
  if (stage.needs === undefined) return [];
  return (Array.isArray(stage.needs) ? stage.needs : [stage.needs]).map((name) => name.trim());
}

/**
 * The stages a name in needs: means, among the first `before`: the stage of
 * that name, every copy of a matrix stage, or every stage a uses: stage of
 * that name copied in ("Checks" → "Checks › Lint", "Checks › Test").
 */
function findStages(stages: PlanStage[], name: string, before: number): number[] {
  const found: number[] = [];
  for (let index = 0; index < before; index += 1) {
    const stage = stages[index] as PlanStage;
    if (
      stage.name === name ||
      (stage.matrix !== undefined && matrixFamily(stage.name) === name) ||
      stage.name.startsWith(`${name} › `)
    ) {
      found.push(index);
    }
  }
  return found;
}

/**
 * Works out which stage waits for which, which may run together, and which
 * need a machine of their own. Without needs: the stages go top to bottom,
 * a `parallel: true` stage beside the one above it. With needs: a stage
 * starts once the stages it names are done; one without needs: starts at once.
 */
export function stagePlan(file: { stages: PlanStage[] }): StagePlan {
  const stages = file.stages;
  const graph = stages.some((stage) => stage.needs !== undefined);
  const needs: number[][] = [];
  if (graph) {
    stages.forEach((stage, index) => {
      const direct = new Set<number>();
      for (const name of needsOf(stage)) {
        for (const other of findStages(stages, name, index)) direct.add(other);
      }
      needs.push([...direct].sort((a, b) => a - b));
    });
  } else {
    let previous: number[] = [];
    let current: number[] = [];
    stages.forEach((stage, index) => {
      if (!(stage.parallel && current.length > 0)) {
        previous = current;
        current = [];
      }
      current.push(index);
      needs.push([...previous]);
    });
  }
  // Everything a stage waits for, directly or not.
  const before: Set<number>[] = [];
  const level: number[] = [];
  for (const direct of needs) {
    const all = new Set<number>();
    let depth = 0;
    for (const other of direct) {
      all.add(other);
      for (const further of before[other] ?? []) all.add(further);
      depth = Math.max(depth, (level[other] ?? 0) + 1);
    }
    before.push(all);
    level.push(depth);
  }
  const levels: number[][] = [];
  level.forEach((depth, index) => {
    while (levels.length <= depth) levels.push([]);
    levels[depth]?.push(index);
  });
  // Two stages may run at the same time when neither waits, however
  // indirectly, for the other; each of those needs a machine of its own.
  const own = stages.map((stage, index) => {
    if (stage["runs-on"] !== undefined) return true;
    return stages.some(
      (_, other) => other !== index && !before[index]?.has(other) && !before[other]?.has(index),
    );
  });
  return { graph, needs, levels: levels.filter((column) => column.length > 0), own };
}

/**
 * Whether a stage runs on a machine of its own: it names one, or it may run
 * at the same time as another stage. Every other stage shares the run's machine.
 */
export function onOwnMachine(file: { stages: PlanStage[] }, index: number): boolean {
  return stagePlan(file).own[index] === true;
}

/** Stages that run at the same time, as columns: [[0], [1, 2, 3], [4]]. */
export function stageGroups(file: { stages: PlanStage[] }): number[][] {
  return stagePlan(file).levels;
}
export type PipelineStage = PipelineFile["stages"][number];
export type PipelineStep = PipelineStage["steps"][number];

export interface PipelineFileIssue {
  /** Where, as YAML keys: "stages.1.steps.0.run". Empty for the whole file. */
  path: string;
  /** 1-based line in the file, when it can be found. */
  line: number | null;
  /** Where in the text, as character offsets, when it can be found: what an editor underlines. */
  from?: number;
  to?: number;
  message: string;
}

export type ParsedPipelineFile =
  | { ok: true; file: PipelineFile; issues: [] }
  | { ok: false; file: null; issues: PipelineFileIssue[] };

/**
 * Reads a pipeline file and says, in plain words and with a line number, what
 * is wrong with it. The same function runs in the editor and on the server.
 */
export function parsePipelineFile(
  text: string,
  /** The values a run was started with; without them, defaults (or a stand-in) are used. */
  inputs?: Record<string, string>,
): ParsedPipelineFile {
  if (text.length > 200_000) {
    return {
      ok: false,
      file: null,
      issues: [{ path: "", line: null, message: "The file is too large (200 KB at most)." }],
    };
  }
  const document = parseDocument(text, { prettyErrors: false, uniqueKeys: true });
  if (document.errors.length > 0) {
    return {
      ok: false,
      file: null,
      issues: document.errors.map((error) => ({
        path: "",
        line: error.linePos?.[0]?.line ?? lineOf(text.split("\n"), error.pos[0]),
        from: error.pos[0],
        to: Math.max(error.pos[1], error.pos[0]),
        message: `Not valid YAML: ${error.message.split("\n")[0]}`,
      })),
    };
  }
  const raw = document.toJS() as unknown;
  const unknown: string[] = [];
  const values = inputValues(raw, inputs);
  const filled = fillInputs(raw, values, unknown);
  if (unknown.length > 0) {
    return {
      ok: false,
      file: null,
      issues: [...new Set(unknown)].map((name) => ({
        path: "inputs",
        line: null,
        message: `\${{ inputs.${name} }} is used, but there is no input called ${name} under inputs:.`,
      })),
    };
  }
  const expanded = expandMatrix(filled);
  if ("issues" in expanded) {
    return {
      ok: false,
      file: null,
      issues: expanded.issues.map((issue) => {
        const range = rangeAt(document, text, issue.path);
        return {
          path: issue.path.join("."),
          line: range ? lineOf(text.split("\n"), range[0]) : null,
          ...(range ? { from: range[0], to: range[1] } : {}),
          message: issue.message,
        };
      }),
    };
  }
  const parsed = pipelineFileSchema.safeParse(expanded.raw);
  if (parsed.success) return { ok: true, file: parsed.data, issues: [] };
  const lineCounter = text.split("\n");
  return {
    ok: false,
    file: null,
    issues: parsed.error.issues.map((issue) => {
      // A matrix copy's issue is shown at the stage it came from.
      if (issue.path[0] === "stages" && typeof issue.path[1] === "number") {
        issue.path[1] = expanded.origin[issue.path[1]] ?? issue.path[1];
      }
      const path = issue.path.map(String);
      // A key that does not belong is shown at the key itself, not at the whole block.
      const unknownKey = issue.code === "unrecognized_keys" ? issue.keys[0] : undefined;
      const range =
        unknownKey !== undefined
          ? keyRangeAt(document, issue.path as (string | number)[], unknownKey)
          : path.length > 0
            ? rangeAt(document, text, issue.path as (string | number)[])
            : null;
      return {
        path: unknownKey !== undefined ? [...path, unknownKey].join(".") : path.join("."),
        line: range ? lineOf(lineCounter, range[0]) : null,
        ...(range ? { from: range[0], to: range[1] } : {}),
        message: issue.message,
      };
    }),
  };
}

type Ranged = { range?: [number, number, number] | null } | null | undefined;

/** Where a value is in the text: its first line only, so a whole stage is not underlined. */
function rangeAt(
  document: ReturnType<typeof parseDocument>,
  text: string,
  path: (string | number)[],
): [number, number] | null {
  const node = document.getIn(path, true) as Ranged;
  if (node?.range) return firstLine(text, node.range[0], node.range[1]);
  // A key with no value (`name:`) has no node; show the key instead.
  const key = path[path.length - 1];
  return key === undefined ? null : keyRangeAt(document, path.slice(0, -1), key);
}

/** Where a key of the map at `path` is written. */
function keyRangeAt(
  document: ReturnType<typeof parseDocument>,
  path: (string | number)[],
  key: string | number,
): [number, number] | null {
  const parent = (path.length > 0 ? document.getIn(path, true) : document.contents) as unknown;
  if (!isMap(parent)) return null;
  for (const pair of parent.items) {
    const keyNode = pair.key as Ranged & { value?: unknown };
    if (keyNode?.range && String(keyNode.value) === String(key)) {
      return [keyNode.range[0], keyNode.range[1]];
    }
  }
  return null;
}

/** A range cut at the end of its first line: a whole stage is not underlined, its start is. */
function firstLine(text: string, from: number, to: number): [number, number] {
  const end = text.indexOf("\n", from);
  const cut = end === -1 ? to : Math.min(to, end);
  return [from, Math.max(from, text.slice(from, cut).trimEnd().length + from)];
}

function lineOf(lines: string[], offset: number): number {
  let total = 0;
  for (let index = 0; index < lines.length; index++) {
    total += (lines[index]?.length ?? 0) + 1;
    if (offset < total) return index + 1;
  }
  return lines.length;
}

/** Every `vault://NAME` a pipeline file uses, once each. */
export function pipelineVaultNames(file: PipelineFile): string[] {
  const names = new Set<string>();
  const add = (value: string | undefined) => {
    const name = value === undefined ? null : vaultReferenceName(value);
    if (name) names.add(name);
  };
  for (const value of Object.values(file.env ?? {})) add(value);
  add(file.source?.token);
  add(file.notify?.webhook);
  for (const stage of file.stages) {
    for (const step of stage.steps) {
      for (const value of Object.values(step.env ?? {})) add(value);
      for (const value of Object.values(step.with ?? {})) add(value);
      add(step.docker?.login?.password);
      const store = step["store-build"];
      add(store?.["api-key"]);
      add(store?.keystore);
      add(store?.["keystore-password"]);
      add(store?.["key-password"]);
      const expo = step["expo-build"];
      add(expo?.["api-key"]);
      add(expo?.certificate);
      add(expo?.["certificate-password"]);
      for (const profile of Object.values(expo?.["provisioning-profiles"] ?? {})) add(profile);
      add(expo?.["service-account"]);
      add(expo?.keystore);
      add(expo?.["keystore-password"]);
      add(expo?.["key-password"]);
    }
  }
  for (const service of Object.values(file.services ?? {})) {
    for (const value of Object.values(service.env ?? {})) add(value);
  }
  return [...names].sort();
}

/** The labels a pipeline asks for, or the one runner it names, or the local runner. */
export function pipelineTarget(file: {
  "runs-on": string | string[];
}): { kind: "local" } | { kind: "name"; name: string } | { kind: "labels"; labels: string[] } {
  const target = file["runs-on"];
  if (Array.isArray(target)) return { kind: "labels", labels: target };
  return target === "local" ? { kind: "local" } : { kind: "name", name: target };
}

export const PIPELINE_TEMPLATES: { id: string; label: string; source: string }[] = [
  {
    id: "node",
    label: "Node app",
    source: `name: Node app
runs-on: local
source:
  app: My app
stages:
  - name: Get
    steps:
      - checkout: true
      - setup: node@22
      - cache: node_modules
  - name: Check
    steps:
      - run: npm ci
      - run: npm test
  - name: Build
    steps:
      - run: npm run build
`,
  },
  {
    id: "python",
    label: "Python app",
    source: `name: Python app
runs-on: local
source:
  app: My app
stages:
  - name: Get
    steps:
      - checkout: true
      - setup: python@3.12
      - cache: .venv
  - name: Check
    steps:
      - run: |
          python -m venv .venv
          . .venv/bin/activate
          pip install -r requirements.txt
          python -m pytest
`,
  },
  {
    id: "docker",
    label: "Docker image",
    source: `name: Docker image
runs-on: [linux, docker]
source:
  repo: https://github.com/you/your-app
  token: vault://GITHUB_TOKEN
stages:
  - name: Get
    steps:
      - checkout: true
  - name: Build and push
    steps:
      - docker:
          image: registry.example.com/you/app
          tags: [latest, "$ZELYQ_RUN_NUMBER"]
          push: true
          login:
            username: you
            password: vault://REGISTRY_PASSWORD
`,
  },
  {
    id: "deploy",
    label: "Deploy an app",
    source: `name: Deploy
runs-on: local
source:
  app: My app
stages:
  - name: Test
    steps:
      - checkout: true
      - setup: node@22
      - run: npm ci && npm test
  - name: Staging
    steps:
      - deploy:
          to: staging
          port: 3000
          host-port: 8080
  - name: Production
    steps:
      - deploy:
          to: production
          port: 3000
          host-port: 80
  - name: Tell someone
    if: failure()
    steps:
      - run: echo "The deploy did not go through."
`,
  },
  {
    id: "expo",
    label: "Expo app",
    source: `name: Android test build
runs-on: local
source:
  app: My app
stages:
  - name: Build
    steps:
      - checkout: true
      # Reads the app's own eas.json and app config, as eas build does.
      - expo-build:
          platform: android
          profile: preview
artifacts:
  - name: android-build
    path: expo-build/android
`,
  },
  {
    id: "empty",
    label: "Empty",
    source: `name: My pipeline
runs-on: local
stages:
  - name: Hello
    steps:
      - run: echo "Hello from Zelyq"
`,
  },
];

// ---------------------------------------------------------------------------
// What the API returns
// ---------------------------------------------------------------------------

export const RUN_STATUSES = [
  "queued",
  "running",
  "waiting",
  "passed",
  "failed",
  "cancelled",
  "timed_out",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const STEP_STATUSES = [
  "pending",
  "running",
  "waiting",
  "passed",
  "failed",
  "skipped",
  "cancelled",
  "timed_out",
] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];
export type RunTrigger =
  | "manual"
  | "rerun"
  | "push"
  | "pull_request"
  | "schedule"
  | "api"
  | "app"
  | "pipeline";

export interface PipelineActor {
  id: string;
  name: string;
}

export interface PipelineSummary {
  id: string;
  teamId: string;
  name: string;
  /** What the file asks for, for the list ("build-01", "linux, docker", "local"). */
  runsOn: string;
  lastRun: {
    id: string;
    number: number;
    status: RunStatus;
    createdAt: string;
    stages: RunStageSummary[];
  } | null;
  updatedAt: string;
  updatedBy: PipelineActor | null;
  /** Starred by the person asking: listed first. */
  favorite: boolean;
  /** Where the file lives in the repository (each run reads it there); null: only in Zelyq. */
  repoPath: string | null;
}

/** The team's pipelines over a period, for the overview. */
export interface PipelineStats {
  days: number;
  totals: {
    runs: number;
    passed: number;
    failed: number;
    /** Passed out of passed and failed (cancelled runs do not count); null without either. */
    successRate: number | null;
    /** The middle duration of the finished runs, in milliseconds. */
    medianMs: number | null;
    /** Pipelines whose newest run failed. */
    failingNow: number;
  };
  /** One entry per day, oldest first, in UTC. */
  daily: { day: string; passed: number; failed: number; other: number }[];
  pipelines: {
    id: string;
    name: string;
    runs: number;
    passed: number;
    failed: number;
    successRate: number | null;
    averageMs: number | null;
    last: { id: string; number: number; status: RunStatus; createdAt: string } | null;
  }[];
  /** The stages that take longest on average, slowest first. */
  slowStages: {
    pipelineId: string;
    pipelineName: string;
    stage: string;
    averageMs: number;
    runs: number;
  }[];
}

export interface PipelineDetail extends PipelineSummary {
  source: string;
  createdAt: string;
  createdBy: PipelineActor | null;
}

export interface RunStep {
  id: string;
  stageIndex: number;
  stepIndex: number;
  stage: string;
  name: string;
  kind: StepKind;
  /** Which attempt this is (above 1 after a retry). */
  attempt: number;
  /** For a `pipeline` step: the run it started. */
  child: { id: string; pipelineId: string; number: number } | null;
  /** Values it wrote to $ZELYQ_OUTPUT. */
  outputs: Record<string, string>;
  /** What its JUnit report said, when it has `tests:`. */
  tests: TestSummary | null;
  status: StepStatus;
  exitCode: number | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RunLogLine {
  seq: number;
  stepId: string | null;
  stream: "out" | "err" | "system";
  text: string;
  at: string;
}

export interface PipelineRunSummary {
  id: string;
  pipelineId: string;
  pipelineName: string;
  number: number;
  status: RunStatus;
  trigger: RunTrigger;
  triggeredBy: PipelineActor | null;
  runner: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** One entry per stage, in order: what the stage picture shows. */
  stages: RunStageSummary[];
  /** The values it was started with. */
  inputs: Record<string, string>;
  /** The run that started it, if another pipeline did. */
  upstream: { id: string; pipelineId: string; pipelineName: string; number: number } | null;
  /** The branch it is for (a push's, or a pull request's own branch). */
  branch: string | null;
  /** The commit it checked out, when it was started for one. */
  commit: string | null;
  /** That commit's message, first line. */
  commitMessage: string | null;
  /** The pull or merge request it is for. */
  pullRequest: RunPullRequest | null;
  /** While it is queued: why it has not started, and roughly when it will. */
  queue: RunQueueInfo | null;
}

/** Why a queued run has not started yet. */
export interface RunQueueInfo {
  /**
   * "machine": every place on the machine it runs on is taken.
   * "earlier": the pipeline runs one at a time, and an earlier run goes first.
   * "update": Zelyq is being updated; runs already going finish first, and
   * this one starts once the update is done.
   * "plan": the team's plan runs this many at a time ("places"), and that
   * many are going.
   */
  reason: "machine" | "earlier" | "update" | "plan";
  /** The machine it waits for: "the local runner" or a runner's name. */
  machine: string | null;
  /** How many runs that machine (or, for "plan", the team's plan) takes at once. */
  places: number | null;
  /** Its place in line for that machine (or that pipeline): 1 is next. */
  position: number;
  /** The runs holding what it waits for. */
  blockers: { id: string; pipelineId: string; pipelineName: string; number: number }[];
  /** Roughly when it starts, from how long those runs usually take; null when nobody can tell. */
  startsAt: string | null;
}

export interface RunPullRequest {
  number: number;
  title: string;
  url: string | null;
  /** The branch it would merge into. */
  base: string;
}

/** A stage of a run, worked out from its steps. */
export interface RunStageSummary {
  index: number;
  name: string;
  status: StepStatus;
  /** Steps that have finished (passed, failed, skipped…) out of all of them. */
  done: number;
  total: number;
  startedAt: string | null;
  finishedAt: string | null;
}

/**
 * A stage's status from its steps: running while any step runs; failed,
 * timed out or cancelled if any step was; skipped when every step was;
 * passed when the rest passed.
 */
export function summariseStages(
  steps: Pick<RunStep, "stageIndex" | "stage" | "status" | "startedAt" | "finishedAt">[],
): RunStageSummary[] {
  const byStage = new Map<number, typeof steps>();
  for (const step of steps)
    byStage.set(step.stageIndex, [...(byStage.get(step.stageIndex) ?? []), step]);
  return [...byStage.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, list]) => {
      const has = (status: StepStatus) => list.some((step) => step.status === status);
      const finished = list.filter(
        (step) => step.status !== "pending" && step.status !== "running",
      );
      const status: StepStatus = has("waiting")
        ? "waiting"
        : has("running")
          ? "running"
          : has("timed_out")
            ? "timed_out"
            : has("failed")
              ? "failed"
              : has("cancelled")
                ? "cancelled"
                : list.every((step) => step.status === "skipped")
                  ? "skipped"
                  : list.every((step) => step.status === "pending")
                    ? "pending"
                    : finished.length < list.length
                      ? "running"
                      : "passed";
      const starts = list
        .map((step) => step.startedAt)
        .filter((at): at is string => Boolean(at))
        .sort();
      const ends = list
        .map((step) => step.finishedAt)
        .filter((at): at is string => Boolean(at))
        .sort();
      return {
        index,
        name: list[0]?.stage ?? "",
        status,
        done: finished.length,
        total: list.length,
        startedAt: starts[0] ?? null,
        finishedAt: finished.length === list.length ? (ends[ends.length - 1] ?? null) : null,
      };
    });
}

export interface PipelineRunDetail extends PipelineRunSummary {
  steps: RunStep[];
  /** The pipeline file exactly as it was when this run started. */
  source: string;
  /** The stages as columns: a stage stands one column after the last it waits for. [[0], [1, 2], [3]] */
  stageGroups: number[][];
  /** Per stage, the stages it waits for by index, when the file says so with needs:; else null. */
  stageNeeds: number[][] | null;
  artifacts: {
    id: string;
    name: string;
    sizeBytes: number;
    /** The apps (`.apk` files) in it a phone can install from an install link. */
    installable: string[];
  }[];
  approvals: RunApproval[];
  /** Apps the run built for a store, and whether each was sent. */
  storeBuilds: RunStoreBuild[];
}

/** An app a run built for a store: sent by the pipeline, sent by a person, or not yet. */
export interface RunStoreBuild {
  id: string;
  store: "googleplay";
  /** The built file's name. */
  file: string;
  appId: string;
  version: string;
  buildNumber: string;
  /** The artifact that holds the file; null: no artifact kept it, so it cannot be sent now. */
  artifactId: string | null;
  /** Where Submit sends it, unless the person picks another track. */
  track: PlaySubmitTrack;
  /** The Vault entry Submit signs in to the store with. */
  keyName: string;
  sent: {
    at: string;
    /** null: the pipeline itself. */
    by: { id: string; name: string } | null;
    /** null while it is being sent. */
    track: string | null;
    versionCode: number | null;
    draft: boolean;
  } | null;
  /** This person may press Submit now (the run passed, it is not sent, an artifact holds it). */
  canSubmit: boolean;
}

/** An approval step's question, and its answer once there is one. */
export interface RunApproval {
  id: string;
  stepId: string;
  message: string;
  approvers: Approvers;
  allowSelf: boolean;
  deadline: string;
  decision: "approved" | "rejected" | "timed_out" | null;
  decidedBy: PipelineActor | null;
  comment: string | null;
  decidedAt: string | null;
  /** Whether the person asking may answer it now. */
  canDecide: boolean;
}

export const approvalDecisionSchema = z
  .object({
    decision: z.enum(["approved", "rejected"]),
    comment: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Runners
// ---------------------------------------------------------------------------

export const RUNNER_OS = ["linux", "macos", "windows"] as const;
export type RunnerOs = (typeof RUNNER_OS)[number];

const labelSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9._-]{0,49}$/, "Labels are lower-case letters, digits, '.', '_' or '-'.");

export const sshRunnerInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/,
        "Use letters, digits, '.', '_' or '-' (build-01).",
      ),
    host: z
      .string()
      .trim()
      .min(1)
      .max(253)
      .regex(/^[A-Za-z0-9.:[\]-]+$/, "Use a host name or an IP address."),
    port: z.number().int().min(1).max(65535).default(22),
    username: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._\\-]{1,64}$/, "Use the SSH user name on that machine."),
    labels: z.array(labelSchema).max(20).default([]),
    description: z.string().trim().max(500).nullable().optional(),
    /** Runs at the same time; 0 lets Zelyq choose from the machine's processors and memory. */
    maxConcurrent: z.number().int().min(0).max(20).default(0),
  })
  .strict();
export type SshRunnerInput = z.input<typeof sshRunnerInputSchema>;

// Only what is sent changes: no defaults here, or turning a runner off would
// also put its port, labels and runs at once back to their defaults.
export const sshRunnerUpdateSchema = z
  .object({
    ...Object.fromEntries(
      Object.entries(sshRunnerInputSchema.shape).map(([key, schema]) => [
        key,
        (schema instanceof z.ZodDefault ? schema.unwrap() : schema).optional(),
      ]),
    ),
    enabled: z.boolean().optional(),
  } as {
    [K in keyof typeof sshRunnerInputSchema.shape]: z.ZodOptional<
      (typeof sshRunnerInputSchema.shape)[K] extends z.ZodDefault<infer Inner>
        ? Inner
        : (typeof sshRunnerInputSchema.shape)[K]
    >;
  } & { enabled: z.ZodOptional<z.ZodBoolean> })
  .strict();
export type SshRunnerUpdate = z.input<typeof sshRunnerUpdateSchema>;

/**
 * A runner that connects out to Zelyq (kind "agent"): nothing on the machine is open, it keeps one
 * HTTPS connection to Zelyq and is sent its commands down it, like GitHub Actions' and GitLab's.
 */
export const agentRunnerInputSchema = z
  .object({
    name: sshRunnerInputSchema.shape.name,
    labels: sshRunnerInputSchema.shape.labels,
    description: sshRunnerInputSchema.shape.description,
    maxConcurrent: sshRunnerInputSchema.shape.maxConcurrent,
  })
  .strict();
export type AgentRunnerInput = z.input<typeof agentRunnerInputSchema>;

/** What the install command needs, given once when it is made (the code is never shown again). */
export interface RunnerAgentInstall {
  /** One-time: it registers the machine's own key, then it is spent. */
  code: string;
  expiresAt: string;
  /** Zelyq's address, as the machine will reach it. */
  url: string;
  /** SHA-256 of the runner program the machine downloads; the install command checks it. */
  agentSha256: string;
}

export interface RunnerSummary {
  id: string;
  teamId: string;
  /** "ssh": Zelyq connects to the machine. "agent": the machine connects to Zelyq. */
  kind: "ssh" | "agent";
  /** An agent: connected to Zelyq now. Always false for SSH (Zelyq connects only when it needs to). */
  online: boolean;
  /** An agent: when it was last connected; its version; and whether an install code is waiting. */
  lastSeenAt: string | null;
  agentVersion: string | null;
  installPending: boolean;
  name: string;
  host: string;
  port: number;
  username: string;
  labels: string[];
  description: string | null;
  enabled: boolean;
  /** As set: 0 is automatic. */
  maxConcurrent: number;
  /** What is used: the number set, or the automatic one. */
  concurrency: number;
  /** What its last test found; null until it is tested. */
  cpus: number | null;
  memoryMb: number | null;
  os: RunnerOs | null;
  shells: string[];
  tools: string[];
  /** "SHA256:…" — pinned once confirmed. */
  hostKeyFingerprint: string | null;
  lastTest: { at: string; ok: boolean; latencyMs: number | null; message: string | null } | null;
  /** Fingerprint of the team key this runner last accepted. */
  acceptedKeyFingerprint: string | null;
  busyRuns: number;
  createdAt: string;
}

/**
 * How many runs a machine takes at once when nobody has said: one per two
 * processors, with at least 2 GB of memory each, between 1 and 8. A machine
 * Zelyq knows nothing about yet takes one.
 */
export function automaticConcurrency(cpus: number | null, memoryMb: number | null): number {
  if (!cpus || cpus < 1) return 1;
  const byCpu = Math.ceil(cpus / 2);
  const byMemory = memoryMb && memoryMb > 0 ? Math.floor(memoryMb / 2048) : byCpu;
  return Math.max(1, Math.min(8, byCpu, byMemory));
}

/** The built-in local runner, as the Runners page shows it. */
export interface LocalRunnerStatus {
  /** Turned off on this instance (Settings → Pipelines). */
  off: boolean;
  /** Runs it takes at once, and whether Zelyq chose that from the server's size. */
  places: number;
  automatic: boolean;
  /** Runs (and stages of their own) on it now. */
  busy: number;
}

export interface RunnerTestResult {
  ok: boolean;
  /** Present when the machine answered: what it says its key is. */
  hostKeyFingerprint: string | null;
  /** True when that differs from the pinned one, or none is pinned yet. */
  needsConfirmation: boolean;
  latencyMs: number | null;
  os: RunnerOs | null;
  shells: string[];
  tools: string[];
  message: string;
}

/** What Zelyq keeps on a runner, and how much room is left. */
export interface RunnerDisk {
  toolsBytes: number;
  cacheBytes: number;
  /** Free space where the runner's home folder is; null when not known. */
  freeBytes: number | null;
  totalBytes: number | null;
}

export interface TeamSshKeySummary {
  id: string;
  algorithm: "ed25519" | "rsa";
  publicKey: string;
  fingerprint: string;
  createdAt: string;
  /** When set, this older key still works until then (rotation grace period). */
  retiresAt: string | null;
}

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

export const triggerInputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("push"),
      branches: z.array(z.string().trim().min(1).max(200)).min(1).max(20).default(["main"]),
      /** Only when the push changed a file matching one of these (empty: any change). */
      paths: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
      /** Also on pull/merge requests (never from forks). */
      pullRequests: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      kind: z.literal("schedule"),
      cron: z
        .string()
        .trim()
        .refine((value) => parseCron(value) !== null, {
          message: "Use five fields: minute hour day month weekday (0 3 * * * is 03:00 every day).",
        }),
    })
    .strict(),
  // When the agent changes the pipeline's source app.
  z.object({ kind: z.literal("app") }).strict(),
  // After another pipeline of the team ends (by default: when it passes).
  z
    .object({
      kind: z.literal("pipeline"),
      pipelineId: z.string().min(1),
      on: z
        .array(z.enum(["passed", "failed"]))
        .min(1)
        .default(["passed"]),
    })
    .strict(),
]);
export type TriggerInput = z.input<typeof triggerInputSchema>;

/** One saved version of a pipeline's file, for its history. */
export interface PipelineVersionSummary {
  version: number;
  name: string;
  /** How it came about: "Restored version 3", "By Claude Code (agent)", … */
  note: string | null;
  by: { id: string; name: string } | null;
  createdAt: string;
  /** The version the pipeline has now. */
  current: boolean;
}

/** A push or pull request a trigger got and started no run for. */
export interface PipelineTriggerSkip {
  at: string;
  /** "off": turned off; "branch": another branch; "paths": none of its paths changed;
   * "fork": a pull request from a fork; "base": a pull request into another branch. */
  reason: "off" | "branch" | "paths" | "fork" | "base";
  /** The branch it was about, when known. */
  branch: string | null;
}

export interface PipelineTriggerSummary {
  id: string;
  kind: "push" | "schedule" | "app" | "pipeline";
  /** After another pipeline: which one, and on which endings. */
  upstream: { id: string; name: string; on: ("passed" | "failed")[] } | null;
  branches: string[] | null;
  paths: string[];
  pullRequests: boolean;
  cron: string | null;
  enabled: boolean;
  lastFiredAt: string | null;
  /** Push only: the last push skipped, unless a run started since or the trigger was changed. */
  lastSkip: PipelineTriggerSkip | null;
  /** Push only: the address to give GitHub or GitLab. */
  webhookUrl: string | null;
  /**
   * Push only: whether Zelyq also reads the repository for new pushes (for a server
   * GitHub cannot reach), when it last did, and when a webhook last arrived.
   */
  repoCheck: { on: boolean; readAt: string | null; hookAt: string | null } | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Cron (five fields, UTC) — small enough not to need a dependency
// ---------------------------------------------------------------------------

export interface CronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** Cron's rule: when both day fields are restricted, either may match. */
  dayOrWeekday: boolean;
}

export function parseCron(expression: string): CronSchedule | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const ranges: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  const sets: Set<number>[] = [];
  for (const [index, field] of fields.entries()) {
    const [min, max] = ranges[index] as [number, number];
    const set = parseCronField(field as string, min, max);
    if (!set) return null;
    sets.push(set);
  }
  const weekdays = sets[4] as Set<number>;
  if (weekdays.has(7)) weekdays.add(0);
  weekdays.delete(7);
  return {
    minutes: sets[0] as Set<number>,
    hours: sets[1] as Set<number>,
    days: sets[2] as Set<number>,
    months: sets[3] as Set<number>,
    weekdays,
    dayOrWeekday: fields[2] !== "*" && fields[4] !== "*",
  };
}

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const [, range, stepText] = match;
    const step = stepText ? Number(stepText) : 1;
    if (step < 1) return null;
    let from = min;
    let to = max;
    if (range !== "*") {
      const [a, b] = (range as string).split("-").map(Number);
      from = a as number;
      to = b ?? (stepText ? max : (a as number));
    }
    if (from < min || to > max || from > to) return null;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

/** Whether a schedule fires in the UTC minute that `date` falls in. */
export function cronMatches(schedule: CronSchedule, date: Date): boolean {
  if (!schedule.minutes.has(date.getUTCMinutes()) || !schedule.hours.has(date.getUTCHours()))
    return false;
  if (!schedule.months.has(date.getUTCMonth() + 1)) return false;
  const day = schedule.days.has(date.getUTCDate());
  const weekday = schedule.weekdays.has(date.getUTCDay());
  return schedule.dayOrWeekday ? day || weekday : day && weekday;
}

// ---------------------------------------------------------------------------
// Setting up a machine as a runner
// ---------------------------------------------------------------------------

/** A user name every one of Linux, macOS and Windows accepts. */
export const RUNNER_USER = /^[a-z_][a-z0-9_-]{0,30}$/;

/**
 * The one command an admin pastes on a machine to make it a runner: it
 * creates the runner's user (or reuses it), lets the team's key in with the
 * permissions SSH insists on, joins the docker group when there is one, and —
 * only when asked — gives the user admin rights. Running it twice is safe.
 */
export function runnerSetupScript(input: {
  os: RunnerOs;
  user: string;
  publicKey: string;
  admin: boolean;
}): string {
  if (!RUNNER_USER.test(input.user)) {
    throw new Error("Use lower-case letters, digits, '_' or '-' for the user (zelyq).");
  }
  const key = input.publicKey.trim();
  if (!/^[A-Za-z0-9@._+/=: -]+$/.test(key)) throw new Error("That is not an SSH public key.");
  const { user, admin } = input;

  if (input.os === "windows") {
    return [
      "# In PowerShell, opened with Run as administrator.",
      `$U = '${user}'`,
      `$Key = '${key}'`,
      "$ErrorActionPreference = 'Stop'",
      "if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {",
      "  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null",
      "}",
      "Start-Service sshd; Set-Service sshd -StartupType Automatic",
      "# A long random password nobody needs: the runner signs in with the key.",
      "$Pw = ConvertTo-SecureString ((-join ((33..126) | Get-Random -Count 24 | ForEach-Object { [char]$_ })) + 'Aa1!') -AsPlainText -Force",
      "if (Get-LocalUser -Name $U -ErrorAction SilentlyContinue) { Set-LocalUser -Name $U -Password $Pw }",
      "else { New-LocalUser -Name $U -Password $Pw -PasswordNeverExpires -AccountNeverExpires -Description 'Zelyq pipeline runner' | Out-Null }",
      "Add-LocalGroupMember -Group 'Users' -Member $U -ErrorAction SilentlyContinue",
      "Add-LocalGroupMember -Group 'docker-users' -Member $U -ErrorAction SilentlyContinue",
      "# Windows makes a user's folder at their first sign-in: sign in once now.",
      '$Cred = New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\\$U", $Pw)',
      // A sign-in that ends at once can make Start-Process -Wait fail with "the process has exited":
      // it lasts a moment, and only the folder it leaves behind matters.
      "try { Start-Process -FilePath cmd.exe -ArgumentList '/c', 'ping -n 2 127.0.0.1 >nul' -Credential $Cred -LoadUserProfile -WindowStyle Hidden -Wait } catch { }",
      ...(admin
        ? [
            "Add-LocalGroupMember -Group 'Administrators' -Member $U -ErrorAction SilentlyContinue",
            "# For administrators, Windows reads keys from this one shared file.",
            "$File = 'C:\\ProgramData\\ssh\\administrators_authorized_keys'",
            "if (-not (Test-Path $File) -or -not (Select-String -Path $File -SimpleMatch $Key -Quiet)) { Add-Content -Path $File -Value $Key -Encoding ascii }",
            "icacls $File /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null",
          ]
        : [
            "$Sid = (Get-LocalUser -Name $U).SID.Value",
            "$UserHome = (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $Sid }).LocalPath",
            'if (-not $UserHome) { throw "Windows did not make a folder for $U. Sign in as $U once, then run this again." }',
            'New-Item -ItemType Directory -Force -Path "$UserHome\\.ssh" | Out-Null',
            '$File = "$UserHome\\.ssh\\authorized_keys"',
            "if (-not (Test-Path $File) -or -not (Select-String -Path $File -SimpleMatch $Key -Quiet)) { Add-Content -Path $File -Value $Key -Encoding ascii }",
            "icacls $File /inheritance:r /grant \"${U}:F\" /grant 'SYSTEM:F' /grant 'Administrators:F' | Out-Null",
          ]),
      'Write-Host "Done. In Zelyq, add a runner with SSH user: $U"',
      "",
    ].join("\n");
  }

  const sshDir = [
    'mkdir -p "$H/.ssh"',
    'touch "$H/.ssh/authorized_keys"',
    'grep -qxF "$KEY" "$H/.ssh/authorized_keys" || echo "$KEY" >> "$H/.ssh/authorized_keys"',
    'chown -R "$U:$(id -gn "$U")" "$H/.ssh"',
    'chmod 700 "$H/.ssh"',
    'chmod 600 "$H/.ssh/authorized_keys"',
  ];
  const sudoers = [
    `echo "$U ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/zelyq-$U"`,
    `chmod 440 "/etc/sudoers.d/zelyq-$U"`,
  ];

  if (input.os === "macos") {
    return [
      "sudo sh -s <<'ZELYQ'",
      "set -e",
      `U='${user}'`,
      `KEY='${key}'`,
      'if ! id "$U" >/dev/null 2>&1; then',
      '  sysadminctl -addUser "$U" -fullName "Zelyq runner" -shell /bin/zsh -home "/Users/$U" -password "$(openssl rand -base64 24)"',
      '  createhomedir -c -u "$U" >/dev/null',
      "fi",
      `H=$(dscl . -read "/Users/$U" NFSHomeDirectory | awk '{print $2}')`,
      ...sshDir,
      "# When Remote Login is limited to some users, add this one.",
      'if dseditgroup -o read com.apple.access_ssh >/dev/null 2>&1; then dseditgroup -o edit -a "$U" -t user com.apple.access_ssh; fi',
      'if dseditgroup -o read docker >/dev/null 2>&1; then dseditgroup -o edit -a "$U" -t user docker; fi',
      ...(admin ? ['dseditgroup -o edit -a "$U" -t user admin', ...sudoers] : []),
      'systemsetup -getremotelogin 2>/dev/null | grep -q On || echo "Now turn on System Settings > General > Sharing > Remote Login."',
      'echo "Done. In Zelyq, add a runner with SSH user: $U"',
      "ZELYQ",
      "",
    ].join("\n");
  }

  return [
    "sudo sh -s <<'ZELYQ'",
    "set -e",
    `U='${user}'`,
    `KEY='${key}'`,
    'if ! id "$U" >/dev/null 2>&1; then',
    '  if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/bash "$U" 2>/dev/null || useradd -m "$U"',
    '  else adduser -D "$U"; fi',
    "fi",
    "# A locked password makes some SSH servers refuse the user even with the key.",
    `usermod -p '*' "$U" 2>/dev/null || echo "$U:*" | chpasswd -e 2>/dev/null || true`,
    'H=$(eval echo "~$U")',
    ...sshDir,
    'if grep -q \'^docker:\' /etc/group; then usermod -aG docker "$U" 2>/dev/null || addgroup "$U" docker; fi',
    ...(admin ? ["mkdir -p /etc/sudoers.d", ...sudoers] : []),
    "if command -v sshd >/dev/null 2>&1 && sshd -T 2>/dev/null | grep -qiE '^(allowusers|allowgroups) '; then",
    '  echo "Note: this SSH server only lets in listed users (AllowUsers/AllowGroups in sshd_config). Add $U there."',
    "fi",
    'echo "Done. In Zelyq, add a runner with SSH user: $U"',
    "ZELYQ",
    "",
  ].join("\n");
}

/** The text without slashes at its end (a loop, not a regex: no slow cases on many slashes). */
function trimSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end--;
  return text.slice(0, end);
}

/** Where the runner keeps its program, its Node and its service, on each kind of machine. */
export const RUNNER_AGENT_SERVICE: Record<RunnerOs, { status: string; log: string }> = {
  linux: {
    status: "systemctl status zelyq-runner",
    log: "journalctl -u zelyq-runner",
  },
  macos: {
    status: "sudo launchctl print system/dev.zelyq.runner",
    log: "~zelyq/.zelyq-runner/runner.log",
  },
  windows: {
    status: "Get-ScheduledTask -TaskName 'Zelyq runner' | Get-ScheduledTaskInfo",
    log: "%USERPROFILE%\\.zelyq-runner\\runner.log (the runner user's folder)",
  },
};

const DOWNLOAD_HELP =
  "If it is your Zelyq, check this machine may reach it (a firewall, or a gate in front of Zelyq, must let /runner-agent/, /api/runner-agent/ and /ws/runner-agent through).";

/**
 * The command that makes a machine a runner that connects out to Zelyq: pasted once, as a user
 * who can use sudo (on Windows: PowerShell, Run as administrator). It makes the runner's user,
 * gives it a Node of its own (checked against nodejs.org's checksums) and the runner program
 * (checked against `agentSha256`), registers the machine's key with the one-time code, and starts
 * the runner as a service that comes back after every restart: systemd on Linux, launchd on macOS,
 * a scheduled task on Windows. Running it again (with a new code) reinstalls it with a new key.
 */
export function runnerAgentSetupScript(input: {
  os?: RunnerOs;
  user: string;
  admin: boolean;
  install: RunnerAgentInstall;
}): string {
  if (!RUNNER_USER.test(input.user)) {
    throw new Error("Use lower-case letters, digits, '_' or '-' for the user (zelyq).");
  }
  const { url, code, agentSha256 } = input.install;
  if (!/^https?:\/\/[A-Za-z0-9.:[\]/_-]+$/.test(url))
    throw new Error("That is not Zelyq's address.");
  if (!/^[A-Za-z0-9_-]+$/.test(code)) throw new Error("That is not an install code.");
  if (!/^[a-f0-9]{64}$/.test(agentSha256)) throw new Error("That is not a checksum.");
  const checked = {
    user: input.user,
    admin: input.admin,
    url: trimSlashes(url),
    code,
    sum: agentSha256,
  };
  if (input.os === "macos") return macAgentScript(checked);
  if (input.os === "windows") return windowsAgentScript(checked);
  return [
    "sudo bash -s <<'ZELYQ'",
    "set -euo pipefail",
    `U='${input.user}'`,
    `URL='${trimSlashes(url)}'`,
    `CODE='${code}'`,
    `SUM='${agentSha256}'`,
    "D=/opt/zelyq-runner",
    'command -v systemctl >/dev/null 2>&1 || { echo "This needs a Linux machine with systemd."; exit 1; }',
    `fetch() { if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"; else wget -qO "$2" "$1"; fi || { echo "Could not download $1. ${DOWNLOAD_HELP}"; exit 1; }; }`,
    'if ! id "$U" >/dev/null 2>&1; then',
    '  if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/bash "$U" 2>/dev/null || useradd -m "$U"',
    '  else adduser -D "$U"; fi',
    "fi",
    'if grep -q \'^docker:\' /etc/group; then usermod -aG docker "$U" 2>/dev/null || addgroup "$U" docker; fi',
    ...(input.admin
      ? [
          "mkdir -p /etc/sudoers.d",
          'echo "$U ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/zelyq-$U"',
          'chmod 440 "/etc/sudoers.d/zelyq-$U"',
        ]
      : []),
    'case "$(uname -m)" in x86_64) A=x64 ;; aarch64|arm64) A=arm64 ;; *) echo "This processor ($(uname -m)) is not supported yet."; exit 1 ;; esac',
    "T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT",
    'mkdir -p "$D"',
    "# A Node of its own, from nodejs.org, checked against its published checksums.",
    'fetch https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt "$T/sums"',
    'F=$(grep -oE "node-v22\\.[0-9]+\\.[0-9]+-linux-$A\\.tar\\.gz" "$T/sums" | head -1 || true)',
    '[ -n "$F" ] || { echo "nodejs.org lists no Node 22 for this machine ($A)."; exit 1; }',
    'if [ "$(cat "$D/node/.file" 2>/dev/null || true)" != "$F" ]; then',
    '  fetch "https://nodejs.org/dist/latest-v22.x/$F" "$T/$F"',
    '  (cd "$T" && grep " $F$" sums | sha256sum -c - >/dev/null)',
    '  rm -rf "$D/node" && mkdir -p "$D/node" && tar -xzf "$T/$F" -C "$D/node" --strip-components=1',
    '  echo "$F" > "$D/node/.file"',
    "fi",
    "# The runner program, from your Zelyq, checked against the checksum Zelyq gave with this command.",
    'fetch "$URL/runner-agent/zelyq-runner.mjs" "$T/zelyq-runner.mjs"',
    'echo "$SUM  $T/zelyq-runner.mjs" | sha256sum -c - >/dev/null',
    'install -m 755 "$T/zelyq-runner.mjs" "$D/zelyq-runner.mjs"',
    'chown -R root:root "$D"',
    'H=$(eval echo "~$U")',
    'if command -v runuser >/dev/null 2>&1; then AS="runuser -u $U --"; else AS="sudo -u $U"; fi',
    '$AS env HOME="$H" "$D/node/bin/node" "$D/zelyq-runner.mjs" register --url "$URL" --code "$CODE"',
    "cat > /etc/systemd/system/zelyq-runner.service <<UNIT",
    "[Unit]",
    "Description=Zelyq runner (connects out to Zelyq; nothing listens on this machine)",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "User=$U",
    "WorkingDirectory=$H",
    "ExecStart=$D/node/bin/node $D/zelyq-runner.mjs run",
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "UNIT",
    "systemctl daemon-reload",
    "systemctl enable zelyq-runner >/dev/null 2>&1",
    "# Registered before this: a code that no longer works leaves a runner already here running.",
    "systemctl restart zelyq-runner",
    'echo "Done. The runner is connecting to Zelyq: it shows as Online in Pipelines → Runners."',
    "ZELYQ",
    "",
  ].join("\n");
}

interface CheckedAgentInstall {
  user: string;
  admin: boolean;
  url: string;
  code: string;
  sum: string;
}

/** macOS: a hidden user of its own, and a launchd daemon that runs as that user. */
function macAgentScript(input: CheckedAgentInstall): string {
  return [
    "sudo bash -s <<'ZELYQ'",
    "set -euo pipefail",
    `U='${input.user}'`,
    `URL='${input.url}'`,
    `CODE='${input.code}'`,
    `SUM='${input.sum}'`,
    "D=/opt/zelyq-runner",
    "L=dev.zelyq.runner",
    '[ "$(uname -s)" = Darwin ] || { echo "This command is for macOS."; exit 1; }',
    `fetch() { curl -fsSL "$1" -o "$2" || { echo "Could not download $1. ${DOWNLOAD_HELP}"; exit 1; }; }`,
    'if ! id "$U" >/dev/null 2>&1; then',
    '  sysadminctl -addUser "$U" -fullName "Zelyq runner" -shell /bin/zsh -home "/Users/$U" -password "$(openssl rand -base64 24)"',
    '  createhomedir -c -u "$U" >/dev/null',
    "  # Not one of the people who sign in to this Mac: keep it off the login window.",
    '  dscl . -create "/Users/$U" IsHidden 1',
    "fi",
    'if dseditgroup -o read docker >/dev/null 2>&1; then dseditgroup -o edit -a "$U" -t user docker; fi',
    ...(input.admin
      ? [
          'dseditgroup -o edit -a "$U" -t user admin',
          "mkdir -p /etc/sudoers.d",
          'echo "$U ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/zelyq-$U"',
          'chmod 440 "/etc/sudoers.d/zelyq-$U"',
        ]
      : []),
    "H=$(dscl . -read \"/Users/$U\" NFSHomeDirectory | awk '{print $2}')",
    'case "$(uname -m)" in x86_64) A=x64 ;; arm64) A=arm64 ;; *) echo "This processor ($(uname -m)) is not supported yet."; exit 1 ;; esac',
    "T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT",
    'mkdir -p "$D"',
    "# A Node of its own, from nodejs.org, checked against its published checksums.",
    'fetch https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt "$T/sums"',
    'F=$(grep -oE "node-v22\\.[0-9]+\\.[0-9]+-darwin-$A\\.tar\\.gz" "$T/sums" | head -1 || true)',
    '[ -n "$F" ] || { echo "nodejs.org lists no Node 22 for this Mac ($A)."; exit 1; }',
    'if [ "$(cat "$D/node/.file" 2>/dev/null || true)" != "$F" ]; then',
    '  fetch "https://nodejs.org/dist/latest-v22.x/$F" "$T/$F"',
    '  (cd "$T" && grep " $F$" sums | shasum -a 256 -c - >/dev/null)',
    '  rm -rf "$D/node" && mkdir -p "$D/node" && tar -xzf "$T/$F" -C "$D/node" --strip-components=1',
    '  echo "$F" > "$D/node/.file"',
    "fi",
    "# The runner program, from your Zelyq, checked against the checksum Zelyq gave with this command.",
    'fetch "$URL/runner-agent/zelyq-runner.mjs" "$T/zelyq-runner.mjs"',
    'echo "$SUM  $T/zelyq-runner.mjs" | shasum -a 256 -c - >/dev/null',
    'install -m 755 "$T/zelyq-runner.mjs" "$D/zelyq-runner.mjs"',
    'chown -R root:wheel "$D"',
    '(cd "$H" && sudo -u "$U" env HOME="$H" "$D/node/bin/node" "$D/zelyq-runner.mjs" register --url "$URL" --code "$CODE")',
    'cat > "/Library/LaunchDaemons/$L.plist" <<PLIST',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "  <key>Label</key><string>$L</string>",
    "  <key>UserName</key><string>$U</string>",
    // A daemon runs in the system's security session, where macOS ignores the user's keychain
    // list: a build's keychain is then invisible to Xcode and codesign. A session of its own
    // makes the user's list count, as it does for someone signed in.
    "  <key>SessionCreate</key><true/>",
    "  <key>ProgramArguments</key><array>",
    "    <string>$D/node/bin/node</string><string>$D/zelyq-runner.mjs</string><string>run</string>",
    "    <string>--log</string><string>$H/.zelyq-runner/runner.log</string>",
    "  </array>",
    "  <key>WorkingDirectory</key><string>$H</string>",
    "  <key>EnvironmentVariables</key><dict>",
    "    <key>HOME</key><string>$H</string>",
    "    <key>USER</key><string>$U</string>",
    "    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>",
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "  <key>ThrottleInterval</key><integer>5</integer>",
    "</dict></plist>",
    "PLIST",
    'chown root:wheel "/Library/LaunchDaemons/$L.plist"',
    'chmod 644 "/Library/LaunchDaemons/$L.plist"',
    "# Registered before this: a code that no longer works leaves a runner already here running.",
    'launchctl bootout "system/$L" 2>/dev/null || true',
    'launchctl bootstrap system "/Library/LaunchDaemons/$L.plist"',
    'launchctl enable "system/$L"',
    'echo "Done. The runner is connecting to Zelyq: it shows as Online in Pipelines → Runners."',
    "ZELYQ",
    "",
  ].join("\n");
}

/**
 * Windows: a local user of its own with a long random password nobody sees, and a scheduled task
 * that starts the runner as that user when the machine starts and restarts it if it stops. All of
 * it inside one script block, so the first error stops the rest.
 */
function windowsAgentScript(input: CheckedAgentInstall): string {
  return [
    "# In PowerShell, opened with Run as administrator.",
    "& {",
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12",
    `$U = '${input.user}'`,
    `$URL = '${input.url}'`,
    `$CODE = '${input.code}'`,
    `$SUM = '${input.sum}'`,
    "$D = Join-Path $env:ProgramFiles 'Zelyq Runner'",
    "$Task = 'Zelyq runner'",
    `function Fetch($From, $To) { try { Invoke-WebRequest -UseBasicParsing -Uri $From -OutFile $To } catch { throw "Could not download $From. ${DOWNLOAD_HELP}" } }`,
    "$A = switch ($env:PROCESSOR_ARCHITECTURE) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw \"This processor ($env:PROCESSOR_ARCHITECTURE) is not supported yet.\" } }",
    "$T = Join-Path $env:TEMP ('zelyq-runner-' + [guid]::NewGuid())",
    "New-Item -ItemType Directory -Force -Path $T | Out-Null",
    "try {",
    "  # A long random password nobody needs to know: only the task signs in with it.",
    "  $PwText = (-join ((33..126) | Get-Random -Count 24 | ForEach-Object { [char]$_ })) + 'Aa1!'",
    "  $Pw = ConvertTo-SecureString $PwText -AsPlainText -Force",
    "  if (Get-LocalUser -Name $U -ErrorAction SilentlyContinue) { Set-LocalUser -Name $U -Password $Pw }",
    "  else { New-LocalUser -Name $U -Password $Pw -PasswordNeverExpires -AccountNeverExpires -Description 'Zelyq pipeline runner' | Out-Null }",
    "  Add-LocalGroupMember -Group 'Users' -Member $U -ErrorAction SilentlyContinue",
    "  Add-LocalGroupMember -Group 'docker-users' -Member $U -ErrorAction SilentlyContinue",
    ...(input.admin
      ? ["  Add-LocalGroupMember -Group 'Administrators' -Member $U -ErrorAction SilentlyContinue"]
      : []),
    '  $Cred = New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\\$U", $Pw)',
    "  # Windows makes a user's folder at their first sign-in: sign in once now.",
    "  try { Start-Process -FilePath cmd.exe -ArgumentList '/c', 'ping -n 2 127.0.0.1 >nul' -Credential $Cred -LoadUserProfile -WindowStyle Hidden -Wait } catch { }",
    "  $Sid = (Get-LocalUser -Name $U).SID.Value",
    "  $UserHome = (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $Sid }).LocalPath",
    '  if (-not $UserHome) { throw "Windows did not make a folder for $U. Sign in as $U once, then run this again." }',
    "  # A runner already here stops while its files are replaced.",
    "  if (Get-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $Task }",
    '  Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$D\\*" } | Stop-Process -Force',
    "  New-Item -ItemType Directory -Force -Path $D | Out-Null",
    "  # A Node of its own, from nodejs.org, checked against its published checksums.",
    "  Fetch 'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt' \"$T\\sums\"",
    '  $Line = Select-String -Path "$T\\sums" -Pattern "^([a-f0-9]{64})\\s+(node-v22\\.\\d+\\.\\d+-win-$A\\.zip)$" | Select-Object -First 1',
    '  if (-not $Line) { throw "nodejs.org lists no Node 22 for this machine ($A)." }',
    "  $F = $Line.Matches[0].Groups[2].Value",
    "  $Want = $Line.Matches[0].Groups[1].Value",
    '  if ((Get-Content "$D\\node\\.file" -ErrorAction SilentlyContinue) -ne $F) {',
    '    Fetch "https://nodejs.org/dist/latest-v22.x/$F" "$T\\$F"',
    '    if ((Get-FileHash -Algorithm SHA256 "$T\\$F").Hash -ne $Want) { throw "$F does not match nodejs.org\'s checksum." }',
    '    Expand-Archive -Path "$T\\$F" -DestinationPath "$T\\node"',
    '    if (Test-Path "$D\\node") { Remove-Item -Recurse -Force "$D\\node" }',
    "    Move-Item (Join-Path \"$T\\node\" ($F -replace '\\.zip$', '')) \"$D\\node\"",
    '    Set-Content -Path "$D\\node\\.file" -Value $F',
    "  }",
    "  # The runner program, from your Zelyq, checked against the checksum Zelyq gave with this command.",
    '  Fetch "$URL/runner-agent/zelyq-runner.mjs" "$T\\zelyq-runner.mjs"',
    '  if ((Get-FileHash -Algorithm SHA256 "$T\\zelyq-runner.mjs").Hash -ne $SUM) { throw "The runner program does not match the checksum in this command." }',
    '  Copy-Item -Force "$T\\zelyq-runner.mjs" "$D\\zelyq-runner.mjs"',
    "  # Moved files keep the permissions of the folder they came from (this administrator's own): give",
    "  # them Program Files' usual ones instead, which let every user read and run them.",
    "  icacls $D /reset /T /Q | Out-Null",
    "  # The machine's key is made in the runner user's own folder, then handed to that user alone.",
    "  $State = Join-Path $UserHome '.zelyq-runner'",
    "  New-Item -ItemType Directory -Force -Path $State | Out-Null",
    "  $env:ZELYQ_RUNNER_HOME = $State",
    '  & "$D\\node\\node.exe" "$D\\zelyq-runner.mjs" register --url $URL --code $CODE',
    "  $Registered = $LASTEXITCODE",
    "  Remove-Item Env:ZELYQ_RUNNER_HOME",
    '  if ($Registered -ne 0) { throw "The runner could not register with Zelyq." }',
    "  icacls $State /inheritance:r /grant \"${U}:(OI)(CI)F\" /grant 'SYSTEM:(OI)(CI)F' /grant 'Administrators:(OI)(CI)F' | Out-Null",
    "  icacls $State /setowner $U /T | Out-Null",
    '  $Action = New-ScheduledTaskAction -Execute "$D\\node\\node.exe" -Argument "`"$D\\zelyq-runner.mjs`" run --log `"$UserHome\\.zelyq-runner\\runner.log`"" -WorkingDirectory $UserHome',
    "  # Windows runs a task as a user only if that user may log on as a batch job: allow this one.",
    "  $Inf = Join-Path $T 'rights.inf'",
    "  secedit /export /cfg $Inf /areas USER_RIGHTS | Out-Null",
    "  $Rights = Get-Content -Path $Inf",
    "  $Batch = $Rights | Where-Object { $_ -like 'SeBatchLogonRight*' } | Select-Object -First 1",
    '  if (-not $Batch -or $Batch -notlike "*$Sid*") {',
    '    if ($Batch) { $Rights = $Rights | ForEach-Object { if ($_ -eq $Batch) { "$Batch,*$Sid" } else { $_ } } }',
    "    else { $Rights = $Rights | ForEach-Object { $_; if ($_ -eq '[Privilege Rights]') { \"SeBatchLogonRight = *$Sid\" } } }",
    "    Set-Content -Path $Inf -Value $Rights -Encoding Unicode",
    "    secedit /configure /db (Join-Path $T 'rights.sdb') /cfg $Inf /areas USER_RIGHTS | Out-Null",
    "  }",
    "  $Trigger = New-ScheduledTaskTrigger -AtStartup",
    "  $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew",
    `  Register-ScheduledTask -TaskName $Task -Description 'Zelyq runner (connects out to Zelyq; nothing listens on this machine)' -Action $Action -Trigger $Trigger -Settings $Settings -User "$env:COMPUTERNAME\\$U" -Password $PwText -RunLevel ${input.admin ? "Highest" : "Limited"} -Force | Out-Null`,
    "  Start-ScheduledTask -TaskName $Task",
    '  Write-Host "Done. The runner is connecting to Zelyq: it shows as Online in Pipelines → Runners."',
    "} finally {",
    "  Remove-Item -Recurse -Force $T -ErrorAction SilentlyContinue",
    "}",
    "}",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Deploy (see docs/deploy-plan.md)
// ---------------------------------------------------------------------------

const variableValueSchema = z
  .string()
  .max(10_000)
  .refine((value) => !value.startsWith("vault://") || vaultReferenceName(value) !== null, {
    message: "A Vault reference is vault://NAME, with the secret's name.",
  });

/** An environment's fields, without defaults: an update changes only what it names. */
const environmentFields = z.object({
  name: environmentNameSchema,
  runnerId: z.string().min(1),
  address: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9.:[\]-]{1,253}$/, "Use the machine's address: an IP or a host name.")
    .nullable()
    .optional(),
  /** Apps are reached at <app>.<domain> through the machine's Zelyq proxy. */
  domain: domainSchema.nullable().optional(),
  https: z.enum(["auto", "internal", "off", "external"]),
  httpPort: z.number().int().min(1).max(65535),
  httpsPort: z.number().int().min(1).max(65535),
  protected: z.boolean(),
  variables: z.record(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Use letters, digits and underscores."),
    variableValueSchema,
  ),
});

export const environmentInputSchema = environmentFields
  .extend({
    https: environmentFields.shape.https.default("auto"),
    httpPort: environmentFields.shape.httpPort.default(80),
    httpsPort: environmentFields.shape.httpsPort.default(443),
    protected: environmentFields.shape.protected.default(false),
    variables: environmentFields.shape.variables.default({}),
  })
  .strict();
export type EnvironmentInput = z.input<typeof environmentInputSchema>;
export const environmentUpdateSchema = environmentFields
  .partial()
  .extend({
    frozen: z.boolean().optional(),
    frozenReason: z.string().trim().max(300).nullable().optional(),
  })
  .strict();
export type EnvironmentUpdate = z.input<typeof environmentUpdateSchema>;

export const DEPLOYMENT_STATUSES = [
  "deploying",
  "live",
  "failed",
  "rolled_back",
  "replaced",
  "removed",
] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export interface DeploymentSummary {
  id: string;
  environmentId: string;
  app: string;
  number: number;
  status: DeploymentStatus;
  kind: "deploy" | "rollback" | "promote";
  url: string | null;
  /** No public address: other apps on the machine's private network reach it, nothing else does. */
  private: boolean;
  /** The pipeline run it came from, if any. */
  run: { id: string; pipelineId: string; number: number; ref: string | null } | null;
  /** For a roll back: the deploy it went back to. */
  rolledBackTo: number | null;
  /** For a promote: the tested deploy whose image it shipped. */
  promotedFrom: { environment: string; number: number } | null;
  by: PipelineActor | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** Whether its image is still on the machine, so it can be rolled back to. */
  canRollBackTo: boolean;
}

/** One deploy with what happened, line by line. */
export interface DeploymentDetail extends DeploymentSummary {
  log: { stream: "out" | "err" | "system"; text: string }[];
}

/** What a live app's container is doing on its machine right now. */
export interface AppStatus {
  app: string;
  environmentId: string;
  /** The deploy that is live; null when nothing is. */
  deployment: DeploymentSummary | null;
  /** The address set on the app's page, if any. */
  address: { domain: string | null; www: boolean };
  /** running, stopped, restarting, or missing (the container is gone from the machine). */
  state: "running" | "stopped" | "restarting" | "missing";
  startedAt: string | null;
  /** Times Docker started it again after it stopped by itself. */
  restarts: number;
  cpuPercent: number | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
  /** The app's own output, oldest first, its variables' values masked. */
  logs: { at: string; stream: "out" | "err"; text: string }[];
  /** Passed back as `since` to get only newer lines. */
  cursor: string | null;
}

export const APP_ACTIONS = ["restart", "stop", "start"] as const;
export type AppAction = (typeof APP_ACTIONS)[number];
export const appActionSchema = z.object({ action: z.enum(APP_ACTIONS) }).strict();
export const promoteSchema = z.object({ environmentId: z.string().min(1).max(100) }).strict();

/**
 * auto: Let's Encrypt; internal: the proxy's own certificate; off: plain HTTP;
 * external: the machine's own web server (nginx, Apache) is in front and
 * handles HTTPS, and sends the app's name on to Zelyq's proxy.
 */
export type EnvironmentHttps = "auto" | "internal" | "off" | "external";

/** Where people open an app reached by its name through the machine's proxy. */
export function appAddress(
  environment: { https: EnvironmentHttps; httpPort: number; httpsPort: number },
  host: string,
): string {
  // Behind the machine's own web server, people use its usual ports.
  if (environment.https === "external") return `https://${host}`;
  if (environment.https === "off") {
    return `http://${host}${environment.httpPort === 80 ? "" : `:${environment.httpPort}`}`;
  }
  return `https://${host}${environment.httpsPort === 443 ? "" : `:${environment.httpsPort}`}`;
}

/** An app's own address in an environment, set on its page. */
export const appAddressSchema = z
  .object({
    /** The exact name: example.com, www.example.com, shop.example.com. null: the usual one. */
    domain: domainSchema.nullable(),
    /** Also answer at www.<domain>, sending people to <domain>. */
    www: z.boolean().default(false),
  })
  .strict();
export type AppAddressInput = z.input<typeof appAddressSchema>;

export interface EnvironmentSummary {
  id: string;
  name: string;
  runner: { id: string; name: string; host: string } | null;
  address: string | null;
  /** Apps without an address of their own are reached at <app>.<domain>; null: at a port. */
  domain: string | null;
  https: EnvironmentHttps;
  httpPort: number;
  httpsPort: number;
  protected: boolean;
  frozen: boolean;
  frozenReason: string | null;
  /** Names only; values never leave the server. */
  variables: { name: string; fromVault: boolean }[];
  /** The live deploy of each app here. */
  live: DeploymentSummary[];
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Inputs: ${{ inputs.NAME }}
// ---------------------------------------------------------------------------

const USES_KEYS = new Set(["uses", "with", "name", "if", "runs-on", "parallel", "needs"]);

function isUses(stage: unknown): stage is Record<string, unknown> & { uses: unknown } {
  return Boolean(stage && typeof stage === "object" && "uses" in stage);
}

/** Whether a file's raw stages say what they wait for (needs:). */
function usesNeeds(stages: unknown[]): boolean {
  return stages.some((stage) => Boolean(stage && typeof stage === "object" && "needs" in stage));
}

/**
 * Copies other pipelines' stages in where a stage says `uses: NAME`, with
 * that pipeline's inputs filled from `with:` and its `env:` given to each of
 * its steps. A file without `uses:` comes back exactly as it was. The result
 * is what a run stores: re-running it does the same, whatever the template
 * becomes later.
 */
export function expandTemplates(
  text: string,
  /** The team's pipelines, by name. */
  templates: Record<string, string>,
): { ok: true; text: string } | { ok: false; issues: PipelineFileIssue[] } {
  const document = parseDocument(text, { prettyErrors: false, uniqueKeys: true });
  if (document.errors.length > 0) return { ok: true, text };
  const raw = document.toJS() as { stages?: unknown } | null;
  if (!raw || !Array.isArray(raw.stages) || !raw.stages.some(isUses)) return { ok: true, text };
  const lines = text.split("\n");
  const issues: PipelineFileIssue[] = [];
  const issue = (path: (string | number)[], message: string) => {
    const node = document.getIn(path, true) ?? document.getIn(path.slice(0, 2), true);
    const offset = (node as { range?: [number, number] } | null)?.range?.[0];
    issues.push({
      path: path.join("."),
      line: offset === undefined ? null : lineOf(lines, offset),
      message,
    });
  };
  const byName = new Map(
    Object.entries(templates).map(([name, source]) => [name.toLowerCase(), source]),
  );
  const stages: unknown[] = [];
  const graph = usesNeeds(raw.stages);
  raw.stages.forEach((stage: unknown, index) => {
    if (!isUses(stage)) {
      stages.push(stage);
      return;
    }
    const at = ["stages", index];
    const extra = Object.keys(stage).filter((key) => !USES_KEYS.has(key));
    if (extra.length > 0) {
      issue(
        [...at, extra[0] ?? ""],
        "A uses: stage takes only name, with, if, runs-on, parallel and needs.",
      );
      return;
    }
    const name = typeof stage.uses === "string" ? stage.uses.trim() : "";
    const source = byName.get(name.toLowerCase());
    if (source === undefined) {
      issue(
        [...at, "uses"],
        `There is no pipeline called ${name || "(empty)"} in this team to use.`,
      );
      return;
    }
    const template = parseDocument(source, { prettyErrors: false }).toJS() as {
      stages?: unknown;
      env?: unknown;
      inputs?: Record<string, { default?: unknown; choices?: unknown[] } | null>;
    } | null;
    if (!template || !Array.isArray(template.stages)) {
      issue([...at, "uses"], `${name} is not a valid pipeline file.`);
      return;
    }
    if (template.stages.some(isUses)) {
      issue([...at, "uses"], `${name} uses another pipeline itself; templates go one level deep.`);
      return;
    }
    if (usesNeeds(template.stages)) {
      issue(
        [...at, "uses"],
        `${name} uses needs:; a template's stages go top to bottom, with parallel: where they run together.`,
      );
      return;
    }
    const given =
      stage.with && typeof stage.with === "object" ? (stage.with as Record<string, unknown>) : {};
    const declared = template.inputs && typeof template.inputs === "object" ? template.inputs : {};
    const values: Record<string, string> = {};
    for (const [input, spec] of Object.entries(declared)) {
      const value = given[input] ?? spec?.default;
      if (value === undefined || value === null) {
        issue([...at, "with"], `${name} needs with: ${input}.`);
        return;
      }
      values[input] = String(value);
    }
    const unexpected = Object.keys(given).find((key) => !(key in declared));
    if (unexpected) {
      issue([...at, "with", unexpected], `${name} has no input called ${unexpected}.`);
      return;
    }
    const unknown: string[] = [];
    const copied = fillInputs(template.stages, values, unknown) as Record<string, unknown>[];
    if (unknown.length > 0) {
      issue([...at, "uses"], `${name} uses \${{ inputs.${unknown[0]} }} without declaring it.`);
      return;
    }
    const env =
      template.env && typeof template.env === "object"
        ? (template.env as Record<string, unknown>)
        : {};
    // In a file with needs:, the template's top-to-bottom order is said with
    // needs: too: each copied stage waits for the group above it, the first
    // group for what the uses: stage waits for.
    const finalName = (copy: Record<string, unknown>) =>
      typeof stage.name === "string" && stage.name.trim()
        ? `${stage.name.trim()} › ${String(copy.name ?? "")}`.slice(0, 100)
        : copy.name;
    const groupNeeds: unknown[] = [];
    if (graph) {
      let previous: unknown[] | undefined = Array.isArray(stage.needs)
        ? stage.needs
        : stage.needs === undefined
          ? undefined
          : [stage.needs];
      let current: unknown[] = [];
      copied.forEach((copy) => {
        if (!(copy.parallel === true && current.length > 0)) {
          if (current.length > 0) previous = current;
          current = [];
        }
        current.push(finalName(copy));
        groupNeeds.push(previous);
      });
    }
    copied.forEach((copy, position) => {
      const steps = Array.isArray(copy.steps)
        ? copy.steps.map((step: unknown) =>
            Object.keys(env).length > 0 && step && typeof step === "object"
              ? {
                  ...step,
                  env: { ...env, ...((step as { env?: Record<string, unknown> }).env ?? {}) },
                }
              : step,
          )
        : copy.steps;
      const { parallel: _parallel, ...rest } = copy;
      const needs = groupNeeds[position];
      stages.push({
        ...(graph ? rest : copy),
        name: finalName(copy),
        ...(stage.if !== undefined && copy.if === undefined ? { if: stage.if } : {}),
        ...(stage["runs-on"] !== undefined && copy["runs-on"] === undefined
          ? { "runs-on": stage["runs-on"] }
          : {}),
        ...(position === 0 && stage.parallel === true ? { parallel: true } : {}),
        ...(graph && needs !== undefined ? { needs } : {}),
        steps,
      });
    });
  });
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, text: stringify({ ...raw, stages }, { lineWidth: 0 }) };
}

const MATRIX_REFERENCE = /\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * Splits each stage with a `matrix:` into one copy per combination of its
 * values, all running at the same time, with `${{ matrix.NAME }}` filled in.
 * `origin` says which stage of the file each resulting stage came from.
 */
function expandMatrix(
  raw: unknown,
):
  | { raw: unknown; origin: number[] }
  | { issues: { path: (string | number)[]; message: string }[] } {
  const stages = (raw as { stages?: unknown } | null)?.stages;
  if (!Array.isArray(stages)) return { raw, origin: [] };
  const issues: { path: (string | number)[]; message: string }[] = [];
  const out: unknown[] = [];
  const origin: number[] = [];
  // With needs:, copies run together because nothing makes them wait for each other.
  const graph = usesNeeds(stages);
  stages.forEach((stage: unknown, index) => {
    // A `uses:` stage not copied in yet (only the server can): one stand-in
    // step, so the rest of the file can still be read and checked.
    if (isUses(stage)) {
      const name = String(stage.uses);
      out.push({
        name: typeof stage.name === "string" ? stage.name : `Uses ${name}`,
        ...(stage.if !== undefined ? { if: stage.if } : {}),
        ...(stage["runs-on"] !== undefined ? { "runs-on": stage["runs-on"] } : {}),
        ...(stage.parallel !== undefined ? { parallel: stage.parallel } : {}),
        ...(stage.needs !== undefined ? { needs: stage.needs } : {}),
        steps: [{ name: `Stages of ${name}`, run: "true" }],
      });
      origin.push(index);
      return;
    }
    const record = stage && typeof stage === "object" ? (stage as Record<string, unknown>) : null;
    const matrix = record?.matrix;
    if (!record || matrix === undefined) {
      if (record) {
        const unknown = new Set<string>();
        collectMatrixNames(record, unknown);
        if (unknown.size > 0) {
          issues.push({
            path: ["stages", index],
            message: `\${{ matrix.${[...unknown][0]} }} is used, but this stage has no matrix:.`,
          });
        }
      }
      out.push(stage);
      origin.push(index);
      return;
    }
    const at = ["stages", index, "matrix"];
    if (!matrix || typeof matrix !== "object" || Array.isArray(matrix)) {
      issues.push({ path: at, message: "Give each name its values: node: [20, 22]." });
      return;
    }
    const axes: [string, string[]][] = [];
    for (const [name, value] of Object.entries(matrix)) {
      const list = (Array.isArray(value) ? value : [value]).filter((item) =>
        ["string", "number", "boolean"].includes(typeof item),
      );
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,30}$/.test(name) || list.length === 0) {
        issues.push({
          path: [...at, name],
          message: "Use a name of letters, digits and '_', with a list of values.",
        });
        return;
      }
      axes.push([name, [...new Set(list.map(String))]]);
    }
    let combinations: Record<string, string>[] = [{}];
    for (const [name, values] of axes) {
      combinations = combinations.flatMap((done) =>
        values.map((value) => ({ ...done, [name]: value })),
      );
    }
    if (axes.length === 0 || combinations.length > MAX_PARALLEL) {
      issues.push({
        path: at,
        message:
          axes.length === 0
            ? "A matrix needs at least one name with values."
            : `This matrix makes ${combinations.length} copies; at most ${MAX_PARALLEL}.`,
      });
      return;
    }
    const used = new Set<string>();
    collectMatrixNames(record, used);
    const missing = [...used].filter((name) => !axes.some(([axis]) => axis === name));
    if (missing.length > 0) {
      issues.push({
        path: at,
        message: `\${{ matrix.${missing[0]} }} is used, but the matrix has no ${missing[0]}.`,
      });
      return;
    }
    const { matrix: _matrix, ...rest } = record;
    combinations.forEach((values, copy) => {
      const filled = fillMatrix(rest, values) as Record<string, unknown>;
      const base = typeof rest.name === "string" ? rest.name.trim() : "Stage";
      const label = ` (${Object.values(values).join(", ")})`;
      out.push({
        ...filled,
        name: `${base.slice(0, Math.max(1, 100 - label.length))}${label}`,
        matrix: values,
        // Every copy runs beside the others; the first keeps the stage's own choice.
        ...(copy > 0 && !graph ? { parallel: true } : {}),
      });
      origin.push(index);
    });
  });
  if (issues.length > 0) return { issues };
  return { raw: { ...(raw as object), stages: out }, origin };
}

function collectMatrixNames(value: unknown, names: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(MATRIX_REFERENCE)) names.add(match[1] ?? "");
  } else if (Array.isArray(value)) {
    for (const item of value) collectMatrixNames(item, names);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectMatrixNames(item, names);
  }
}

function fillMatrix(value: unknown, values: Record<string, string>): unknown {
  if (typeof value === "string") {
    return value.replaceAll(MATRIX_REFERENCE, (_match, name: string) => values[name] ?? "");
  }
  if (Array.isArray(value)) return value.map((item) => fillMatrix(item, values));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fillMatrix(item, values)]),
    );
  }
  return value;
}

const INPUT_REFERENCE = /\$\{\{\s*inputs\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The value for each input: what the run was given, else its default, else a stand-in to check the file. */
function inputValues(
  raw: unknown,
  given: Record<string, string> | undefined,
): Record<string, string> {
  const declared =
    raw &&
    typeof raw === "object" &&
    "inputs" in raw &&
    typeof (raw as { inputs: unknown }).inputs === "object"
      ? ((raw as { inputs: Record<string, { default?: unknown; choices?: unknown[] }> | null })
          .inputs ?? {})
      : {};
  const values: Record<string, string> = {};
  for (const [name, input] of Object.entries(declared)) {
    const fallback =
      input?.default !== undefined
        ? String(input.default)
        : Array.isArray(input?.choices) && input.choices.length > 0
          ? String(input.choices[0])
          : "value";
    values[name] = given?.[name] ?? fallback;
  }
  return values;
}

/** Puts input values into every text of the file (never into keys). */
function fillInputs(value: unknown, values: Record<string, string>, unknown: string[]): unknown {
  if (typeof value === "string") {
    return value.replaceAll(INPUT_REFERENCE, (_match, name: string) => {
      if (!(name in values)) {
        unknown.push(name);
        return "";
      }
      return values[name] ?? "";
    });
  }
  if (Array.isArray(value)) return value.map((item) => fillInputs(item, values, unknown));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "inputs" ? item : fillInputs(item, values, unknown),
      ]),
    );
  }
  return value;
}

/**
 * Checks the values a run is started with against the file's inputs: every
 * required one given, choices respected, no unknown names. Returns the full
 * set (defaults filled in), or what is wrong.
 */
export function resolveRunInputs(
  file: PipelineFile,
  given: Record<string, string>,
): { values: Record<string, string> } | { error: string } {
  const declared = file.inputs ?? {};
  for (const name of Object.keys(given)) {
    if (!(name in declared)) return { error: `This pipeline has no input called ${name}.` };
  }
  const values: Record<string, string> = {};
  for (const [name, input] of Object.entries(declared)) {
    const value = given[name] ?? input.default;
    if (value === undefined) return { error: `${name} is needed to start this pipeline.` };
    if (input.choices && !input.choices.includes(value)) {
      return { error: `${name} must be one of: ${input.choices.join(", ")}.` };
    }
    values[name] = value;
  }
  return { values };
}

export const runStartSchema = z
  .object({
    ref: z.string().trim().min(1).max(200).nullable().optional(),
    inputs: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]).transform(String))
      .optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Test reports, and values filled in while a run goes
// ---------------------------------------------------------------------------

export interface TestSummary {
  passed: number;
  failed: number;
  skipped: number;
  /** The failing tests (at most 100). */
  failures: { name: string; suite: string; message: string; details: string }[];
}

const RUNTIME_REFERENCE =
  /\$\{\{\s*(steps\.([a-z][a-z0-9_-]*)\.outputs\.([A-Za-z_][A-Za-z0-9_]*)|services\.([a-z][a-z0-9_]*)\.(host|port))\s*\}\}/g;

/**
 * Fills `${{ steps.ID.outputs.NAME }}` and `${{ services.NAME.host|port }}`
 * into a step (or any value) just before it runs. What is not known yet is
 * left empty and reported, so a step never runs with the text of a reference.
 */
export function fillRunValues<T>(
  value: T,
  known: {
    outputs: Record<string, Record<string, string>>;
    services: Record<string, { host: string; port: number }>;
  },
  missing: string[] = [],
): T {
  if (typeof value === "string") {
    return value.replaceAll(RUNTIME_REFERENCE, (match, _all, stepId, output, service, field) => {
      if (stepId) {
        const found = known.outputs[stepId]?.[output];
        if (found === undefined) missing.push(match);
        return found ?? "";
      }
      const entry = known.services[service];
      if (!entry) {
        missing.push(match);
        return "";
      }
      return field === "host" ? entry.host : String(entry.port);
    }) as T;
  }
  if (Array.isArray(value)) return value.map((item) => fillRunValues(item, known, missing)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fillRunValues(item, known, missing)]),
    ) as T;
  }
  return value;
}

/**
 * A pipeline file's place in its repository: a relative path to a .yml or
 * .yaml file, such as .zelyq/pipelines/build.yml. Nothing outside the
 * repository, nothing a command line could take for an option.
 */
export const repoPathSchema = z
  .string()
  .trim()
  .max(200, "Keep the path under 200 characters.")
  .regex(/^[A-Za-z0-9._][A-Za-z0-9._/-]*\.ya?ml$/, "Use a path like .zelyq/pipelines/build.yml.")
  .refine(
    (path) => !path.split("/").some((part) => part === "" || part === "." || part === ".."),
    "Use a path inside the repository, like .zelyq/pipelines/build.yml.",
  );

/** Where a pipeline's file goes in its repository when nobody says: .zelyq/pipelines/<name>.yml. */
export function defaultRepoPath(name: string): string {
  // Words joined by "-", built word by word: no pattern that could run slow on a long name.
  const slug = name
    .toLowerCase()
    .split(/[^a-z0-9]/)
    .filter(Boolean)
    .join("-")
    .slice(0, 60);
  return `.zelyq/pipelines/${slug || "pipeline"}.yml`;
}
