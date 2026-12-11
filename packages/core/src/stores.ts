import { z } from "zod";

/**
 * App stores: what Ops needs to put a mobile app on the Apple App Store and
 * Google Play. The rules here are the stores' own (sizes, lengths, counts),
 * written once so the server, the agent that draws the screenshots and the
 * Store page all check the same things.
 *
 * Everything about one app's listing lives in its *store kit*: Zelyq's own
 * record, beside the app and never inside its code (Ops never changes an
 * app's code). The kit holds the text of each listing, the screens to show
 * and how they are drawn, the details App Review needs, and the screenshots
 * once they are drawn.
 */

/** Apple's issuer ids are 8-4-4-4-12 hex, but not always RFC 4122 UUIDs: a strict UUID check refuses real ones. */
export const APPLE_ISSUER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STORE_IDS = ["appstore", "googleplay"] as const;
export type StoreId = (typeof STORE_IDS)[number];

export const STORE_NAMES: Record<StoreId, string> = {
  appstore: "App Store",
  googleplay: "Google Play",
};

/** The secrets each store's work reads from the team's Vault, by name. */
export const STORE_SECRETS = {
  /** App Store Connect API key (.p8 file's text). The key's id and issuer are not secrets. */
  appstoreKey: "APPSTORE_CONNECT_API_KEY",
  /** Google Play service account (the JSON file's text). */
  playServiceAccount: "GOOGLE_PLAY_SERVICE_ACCOUNT",
  /** Android upload keystore, base64 of the .jks/.keystore file. */
  androidKeystore: "ANDROID_UPLOAD_KEYSTORE",
  androidKeystorePassword: "ANDROID_UPLOAD_KEYSTORE_PASSWORD",
  androidKeyPassword: "ANDROID_UPLOAD_KEY_PASSWORD",
  /** The password of the demo account App Review signs in with, when the app has sign-in. */
  reviewDemoPassword: "STORE_REVIEW_DEMO_PASSWORD",
} as const;

// ------------------------------------------------------------------ screenshots

/**
 * One set of images a store takes. `width` × `height` is the exact file the
 * store receives; `viewport` is the phone the app is opened on to capture the
 * screen that goes inside the design (CSS pixels at `scale`).
 */
export interface ShotSpec {
  id: string;
  store: StoreId;
  label: string;
  /** "screens": screenshots of the app. "feature": Google Play's feature graphic. */
  kind: "screens" | "feature";
  width: number;
  height: number;
  viewport: { width: number; height: number; scale: number };
  /** The device drawn around the screen. */
  device: "iphone" | "ipad" | "android-phone" | null;
  /** Whether the store refuses a submission without it. `tablet`: only when the app runs on tablets. */
  required: boolean | "tablet";
  min: number;
  max: number;
  /** App Store Connect's name for the display size. */
  appleDisplayType?: string;
  /** Google Play's image type. */
  playImageType?: string;
}

export const SHOT_SPECS: readonly ShotSpec[] = [
  {
    // Apple's largest iPhone size is the one it requires; it scales it down for the others.
    id: "iphone-6.9",
    store: "appstore",
    label: 'iPhone 6.9"',
    kind: "screens",
    width: 1290,
    height: 2796,
    viewport: { width: 430, height: 932, scale: 3 },
    device: "iphone",
    required: true,
    min: 1,
    max: 10,
    appleDisplayType: "APP_IPHONE_67",
  },
  {
    id: "ipad-13",
    store: "appstore",
    label: 'iPad 13"',
    kind: "screens",
    width: 2048,
    height: 2732,
    viewport: { width: 1024, height: 1366, scale: 2 },
    device: "ipad",
    required: "tablet",
    min: 1,
    max: 10,
    appleDisplayType: "APP_IPAD_PRO_3GEN_129",
  },
  {
    id: "android-phone",
    store: "googleplay",
    label: "Android phone",
    kind: "screens",
    width: 1080,
    height: 1920,
    viewport: { width: 360, height: 800, scale: 3 },
    device: "android-phone",
    required: true,
    min: 2,
    max: 8,
    playImageType: "phoneScreenshots",
  },
  {
    id: "android-feature",
    store: "googleplay",
    label: "Feature graphic",
    kind: "feature",
    width: 1024,
    height: 500,
    viewport: { width: 360, height: 800, scale: 3 },
    device: null,
    required: true,
    min: 1,
    max: 1,
    playImageType: "featureGraphic",
  },
];

export function shotSpec(id: string): ShotSpec | null {
  return SHOT_SPECS.find((spec) => spec.id === id) ?? null;
}

/** The sets a store needs for this app. */
export function shotSpecsFor(store: StoreId, tablet: boolean): ShotSpec[] {
  return SHOT_SPECS.filter(
    (spec) =>
      spec.store === store && (spec.required === true || (spec.required === "tablet" && tablet)),
  );
}

// ------------------------------------------------------------------ listing text

/** The stores' limits, in characters. */
export const LISTING_LIMITS = {
  appstore: {
    name: 30,
    subtitle: 30,
    promotionalText: 170,
    description: 4000,
    keywords: 100,
    whatsNew: 4000,
  },
  googleplay: {
    title: 30,
    shortDescription: 80,
    fullDescription: 4000,
    releaseNotes: 500,
  },
} as const;

/** Locales both stores take, as they spell them. Apple and Google agree on these. */
export const STORE_LOCALES = [
  "en-US",
  "en-GB",
  "fr-FR",
  "de-DE",
  "es-ES",
  "es-MX",
  "pt-BR",
  "it",
  "ja",
  "ko",
  "zh-Hans",
  "zh-Hant",
  "nl-NL",
  "sv",
  "da",
  "fi",
  "no",
  "pl",
  "tr",
  "ru",
  "ar-SA",
  "hi",
] as const;

/** Google Play's spelling of a locale, where it differs from Apple's. */
export function playLocale(locale: string): string {
  const map: Record<string, string> = {
    it: "it-IT",
    ja: "ja-JP",
    ko: "ko-KR",
    "zh-Hans": "zh-CN",
    "zh-Hant": "zh-TW",
    sv: "sv-SE",
    da: "da-DK",
    fi: "fi-FI",
    no: "no-NO",
    pl: "pl-PL",
    tr: "tr-TR",
    ru: "ru-RU",
    "ar-SA": "ar",
    hi: "hi-IN",
  };
  return map[locale] ?? locale;
}

export const APPLE_CATEGORIES = [
  "BOOKS",
  "BUSINESS",
  "DEVELOPER_TOOLS",
  "EDUCATION",
  "ENTERTAINMENT",
  "FINANCE",
  "FOOD_AND_DRINK",
  "GAMES",
  "GRAPHICS_AND_DESIGN",
  "HEALTH_AND_FITNESS",
  "LIFESTYLE",
  "MAGAZINES_AND_NEWSPAPERS",
  "MEDICAL",
  "MUSIC",
  "NAVIGATION",
  "NEWS",
  "PHOTO_AND_VIDEO",
  "PRODUCTIVITY",
  "REFERENCE",
  "SHOPPING",
  "SOCIAL_NETWORKING",
  "SPORTS",
  "TRAVEL",
  "UTILITIES",
  "WEATHER",
] as const;

const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .refine((value) => /^https?:\/\/[^\s]+\.[^\s]+/.test(value), "Use a full address: https://…");

const listingSchema = z
  .object({
    // App Store
    name: z.string().trim().max(LISTING_LIMITS.appstore.name).optional(),
    subtitle: z.string().trim().max(LISTING_LIMITS.appstore.subtitle).optional(),
    promotionalText: z.string().trim().max(LISTING_LIMITS.appstore.promotionalText).optional(),
    description: z.string().trim().max(LISTING_LIMITS.appstore.description).optional(),
    keywords: z.string().trim().max(LISTING_LIMITS.appstore.keywords).optional(),
    whatsNew: z.string().trim().max(LISTING_LIMITS.appstore.whatsNew).optional(),
    // Google Play
    title: z.string().trim().max(LISTING_LIMITS.googleplay.title).optional(),
    shortDescription: z.string().trim().max(LISTING_LIMITS.googleplay.shortDescription).optional(),
    fullDescription: z.string().trim().max(LISTING_LIMITS.googleplay.fullDescription).optional(),
    releaseNotes: z.string().trim().max(LISTING_LIMITS.googleplay.releaseNotes).optional(),
  })
  .strict();
export type StoreListing = z.infer<typeof listingSchema>;

// ------------------------------------------------------------------ design

export const SHOT_LAYOUTS = ["caption-top", "caption-bottom", "full-bleed", "split-tilt"] as const;
export type ShotLayout = (typeof SHOT_LAYOUTS)[number];
export const SHOT_FONTS = ["sans", "serif", "rounded"] as const;

const color = z
  .string()
  .trim()
  .regex(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i, "Use a colour like #1a2b3c.");

export const storeDesignSchema = z
  .object({
    layout: z.enum(SHOT_LAYOUTS).default("caption-top"),
    /** The background: one colour, or a gradient from one to the other. */
    background: color.default("#0f172a"),
    backgroundTo: color.optional(),
    /** Gradient direction in degrees. */
    angle: z.number().int().min(0).max(360).default(160),
    textColor: color.default("#ffffff"),
    /** Words in the title wrapped in *stars* are drawn in this colour. */
    accent: color.optional(),
    font: z.enum(SHOT_FONTS).default("sans"),
    /** Soft light shapes behind the device. */
    glow: z.boolean().default(true),
  })
  .strict();
export type StoreDesign = z.infer<typeof storeDesignSchema>;

/** One step to reach a screen, the way drive_preview takes them. */
const screenStepSchema = z
  .object({
    action: z.enum(["click", "fill", "press", "wait", "goto", "scroll"]),
    /** Visible text, a label or a role+name of the element. */
    text: z.string().trim().max(200).optional(),
    role: z.string().trim().max(40).optional(),
    name: z.string().trim().max(200).optional(),
    value: z.string().max(500).optional(),
    path: z.string().trim().max(500).optional(),
    ms: z.number().int().min(0).max(15_000).optional(),
    y: z.number().int().min(0).max(20_000).optional(),
  })
  .strict();
export type StoreScreenStep = z.infer<typeof screenStepSchema>;

const captionSchema = z
  .object({
    title: z.string().trim().min(1).max(60),
    subtitle: z.string().trim().max(120).optional(),
  })
  .strict();

export const storeScreenSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use lower-case letters, digits and '-'."),
    /** The page inside the app, like /, /cart or /settings?store-demo=1. */
    path: z
      .string()
      .trim()
      .max(500)
      .refine((value) => value.startsWith("/") && !value.startsWith("//"), "Start with /."),
    steps: z.array(screenStepSchema).max(15).default([]),
    /** The words on the screenshot, per locale. The primary locale is required. */
    caption: z.record(z.string(), captionSchema),
  })
  .strict();
export type StoreScreen = z.infer<typeof storeScreenSchema>;

/**
 * How the screenshots get past the app's sign-in: Zelyq signs in once with the demo account
 * (review.demoUser) and its password from Vault (STORE_REVIEW_DEMO_PASSWORD), then takes every
 * screen signed in. Each field names what the person sees: a label or placeholder, the button's
 * words. Left out, Zelyq finds the email and password boxes itself and presses Enter.
 */
export const storeSignInSchema = z
  .object({
    /** The sign-in page inside the app. */
    path: z
      .string()
      .trim()
      .max(500)
      .refine((value) => value.startsWith("/") && !value.startsWith("//"), "Start with /.")
      .default("/"),
    /** The email box's label or placeholder, such as "Email" or "name@example.com". */
    userField: z.string().trim().max(200).optional(),
    /** The password box's label or placeholder. */
    passwordField: z.string().trim().max(200).optional(),
    /** The sign-in button's words, such as "Sign in" or "Anmelden". */
    submit: z.string().trim().max(200).optional(),
    /** Words that show once signed in: Zelyq waits for them. */
    done: z.string().trim().max(200).optional(),
  })
  .strict();
export type StoreSignIn = z.infer<typeof storeSignInSchema>;

/**
 * Text that carries a password ("password: Secret1!", "Passwort ist …"). Such text never goes
 * into the kit: App Review gets the demo password from Vault, in its own field.
 */
export function carriesPassword(text: string | undefined): boolean {
  if (!text) return false;
  return /(pass(word|wort)?|pwd|kennwort|mot de passe|contrase(ñ|n)a)\s*(:|=|\bis\b|\bist\b)\s*\S*[\d@#$%!&*?]\S*/i.test(
    text,
  );
}

const NO_PASSWORD =
  "Never write a password here: App Review gets the demo account's password from Vault (STORE_REVIEW_DEMO_PASSWORD), set on the Store page.";

// ------------------------------------------------------------------ the kit

const appleTeamId = z
  .string()
  .trim()
  .regex(/^[A-Z0-9]{10}$/, "Apple's team id is 10 letters and digits (Membership details).");
const reverseDns = z
  .string()
  .trim()
  .regex(
    /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_-]*)+$/,
    "Use a reverse domain like com.acme.shop.",
  )
  .max(155);
const androidPackage = z
  .string()
  .trim()
  .regex(
    /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/,
    "Use letters, digits and '_' between dots, like com.acme.shop.",
  )
  .max(150);

export const storeAppSchema = z
  .object({
    bundleId: reverseDns.optional(),
    package: androidPackage.optional(),
    appleTeamId: appleTeamId.optional(),
    /** App Store Connect API key: its id and its issuer (not secret; the key itself is in Vault). */
    appleKeyId: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, "The key id is 10 letters and digits.")
      .optional(),
    appleIssuerId: z
      .string()
      .trim()
      .regex(APPLE_ISSUER_ID, "The issuer id looks like a UUID.")
      .optional(),
    primaryLocale: z.string().trim().min(2).max(10).default("en-US"),
    locales: z.array(z.string().trim().min(2).max(10)).max(30).default([]),
    appleCategory: z.enum(APPLE_CATEGORIES).optional(),
    appleSecondaryCategory: z.enum(APPLE_CATEGORIES).optional(),
    supportUrl: httpsUrl.optional(),
    marketingUrl: httpsUrl.optional(),
    privacyPolicyUrl: httpsUrl.optional(),
    contactEmail: z.string().trim().email().max(200).optional(),
    copyright: z.string().trim().max(200).optional(),
    /** The app runs on iPads too: Apple then needs iPad screenshots. */
    tablet: z.boolean().default(false),
    /** It uses no encryption beyond HTTPS: no export compliance documents. */
    exemptEncryption: z.boolean().default(true),
    /** The version people see (1.2.0). The build number is chosen per build. */
    version: z
      .string()
      .trim()
      .regex(/^\d+(\.\d+){0,2}$/, "Use a version like 1.0 or 1.2.3.")
      .optional(),
    /** The pipeline that builds this app for the stores, once Ops made it. */
    pipeline: z.string().trim().max(100).optional(),
  })
  .strict();
export type StoreApp = z.infer<typeof storeAppSchema>;

export const storeReviewSchema = z
  .object({
    firstName: z.string().trim().max(100).optional(),
    lastName: z.string().trim().max(100).optional(),
    phone: z.string().trim().max(40).optional(),
    email: z.string().trim().email().max(200).optional(),
    notes: z
      .string()
      .trim()
      .max(4000)
      .refine((value) => !carriesPassword(value), NO_PASSWORD)
      .optional(),
    /** The demo account App Review signs in with; its password is STORE_REVIEW_DEMO_PASSWORD in Vault. */
    demoUser: z.string().trim().max(200).optional(),
  })
  .strict();
export type StoreReview = z.infer<typeof storeReviewSchema>;
/** The review as a kit already holds it, notes unchecked. */
const storeReviewAsRead = storeReviewSchema.extend({ notes: z.string().max(4000).optional() });

/** A drawn screenshot, as the kit records it. */
export interface StoreShot {
  file: string;
  screenId: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  /** A person added it themselves: kept first in its set, never redrawn or removed by Ops. */
  own?: boolean;
}

export interface StoreKit {
  version: 1;
  app: StoreApp;
  listings: Record<string, StoreListing>;
  review: StoreReview;
  /** Apple's age rating answers, by Apple's field name; anything unset is answered "none". */
  ageRating: Record<string, string | boolean>;
  screens: StoreScreen[];
  /** How the screenshots get past the app's sign-in; null when the app has none or shows a demo mode. */
  signIn: StoreSignIn | null;
  /**
   * Who makes the screenshots: "ops" draws them from the app's screens; "person": the person
   * brings their own (Store page → Screenshots), and Ops never draws them.
   */
  shotsBy: "ops" | "person";
  design: StoreDesign;
  /** Drawn screenshots: set id → locale → images in order. */
  shots: Record<string, Record<string, StoreShot[]>>;
  shotsAt: string | null;
  /** What looked wrong when they were last drawn: they are not ready while any is left. */
  shotProblems: string[];
  /** A person looked at the listing and screenshots and said they may go out. Any change clears it. */
  approved: { by: string; at: string; hash: string } | null;
  /** What was last built for each store. */
  builds: {
    appstore?: { version: string; build: number; runId: string | null; at: string };
    googleplay?: { version: string; build: number; runId: string | null; at: string };
  };
  updatedAt: string;
}

export function emptyStoreKit(now = new Date().toISOString()): StoreKit {
  return {
    version: 1,
    app: storeAppSchema.parse({}),
    listings: {},
    review: {},
    ageRating: {},
    screens: [],
    signIn: null,
    shotsBy: "ops",
    design: storeDesignSchema.parse({}),
    shots: {},
    shotsAt: null,
    shotProblems: [],
    approved: null,
    builds: {},
    updatedAt: now,
  };
}

/** A field a change may also clear, with "". */
function clearable<T extends z.ZodType>(schema: T) {
  return z.union([z.literal(""), schema]).optional();
}
const s = storeAppSchema.shape;

/** A change to the kit, as Ops or a person sends it: every part optional; "" clears a field. */
export const storeKitPatchSchema = z
  .object({
    app: storeAppSchema
      .partial()
      .extend({
        bundleId: clearable(s.bundleId.unwrap()),
        package: clearable(s.package.unwrap()),
        appleTeamId: clearable(s.appleTeamId.unwrap()),
        appleKeyId: clearable(s.appleKeyId.unwrap()),
        appleIssuerId: clearable(s.appleIssuerId.unwrap()),
        appleCategory: clearable(s.appleCategory.unwrap()),
        appleSecondaryCategory: clearable(s.appleSecondaryCategory.unwrap()),
        supportUrl: clearable(s.supportUrl.unwrap()),
        marketingUrl: clearable(s.marketingUrl.unwrap()),
        privacyPolicyUrl: clearable(s.privacyPolicyUrl.unwrap()),
        contactEmail: clearable(s.contactEmail.unwrap()),
        version: clearable(s.version.unwrap()),
      })
      .optional(),
    /** Locale → fields to set ("" clears one). */
    listings: z.record(z.string().trim().min(2).max(10), listingSchema).optional(),
    review: storeReviewSchema
      .partial()
      .extend({ email: clearable(storeReviewSchema.shape.email.unwrap()) })
      .optional(),
    ageRating: z
      .record(z.string().regex(/^[a-zA-Z]+$/), z.union([z.string().max(40), z.boolean()]))
      .optional(),
    /** Replaces the whole list of screens. */
    screens: z.array(storeScreenSchema).max(10).optional(),
    /** How the screenshots sign in; null: the app needs no sign-in for them. */
    signIn: storeSignInSchema.nullable().optional(),
    /** Who makes the screenshots: Ops draws them, or the person brings their own. */
    shotsBy: z.enum(["ops", "person"]).optional(),
    design: storeDesignSchema.partial().optional(),
  })
  .strict();
export type StoreKitPatch = z.infer<typeof storeKitPatchSchema>;

// ------------------------------------------------------------------ checks

export interface StoreProblem {
  store: StoreId | "both";
  /** Where: "listing en-US name", "screenshots iPhone 6.9\"", "app bundleId". */
  where: string;
  message: string;
}

const charCount = (value: string | undefined) => [...(value ?? "")].length;

/**
 * Everything in the kit that a store would refuse, for one store or both.
 * Empty: the kit can go out (the app's build is checked elsewhere).
 */
export function checkStoreKit(
  kit: StoreKit,
  stores: readonly StoreId[] = STORE_IDS,
): StoreProblem[] {
  const problems: StoreProblem[] = [];
  const add = (store: StoreProblem["store"], where: string, message: string) =>
    problems.push({ store, where, message });
  const locales = [
    kit.app.primaryLocale,
    ...kit.app.locales.filter((l) => l !== kit.app.primaryLocale),
  ];
  const both = stores.length > 1;

  if (!kit.app.privacyPolicyUrl)
    add(
      both ? "both" : (stores[0] as StoreId),
      "app privacyPolicyUrl",
      "Both stores need a privacy policy address.",
    );

  if (stores.includes("appstore")) {
    if (!kit.app.bundleId)
      add("appstore", "app bundleId", "Give the app a bundle id (com.acme.shop).");
    if (!kit.app.appleTeamId)
      add(
        "appstore",
        "app appleTeamId",
        "Give Apple's team id (developer.apple.com → Membership).",
      );
    if (!kit.app.appleKeyId || !kit.app.appleIssuerId)
      add("appstore", "app appleKeyId", "Give the App Store Connect API key's id and issuer id.");
    if (!kit.app.supportUrl) add("appstore", "app supportUrl", "Apple needs a support address.");
    if (!kit.app.appleCategory)
      add("appstore", "app appleCategory", "Choose the App Store category.");
    for (const locale of locales) {
      const listing = kit.listings[locale] ?? {};
      const at = `listing ${locale}`;
      if (charCount(listing.name) < 2)
        add("appstore", `${at} name`, "The App Store name is 2 to 30 characters.");
      if (!listing.description)
        add("appstore", `${at} description`, "Write the App Store description.");
      if (!listing.keywords)
        add(
          "appstore",
          `${at} keywords`,
          "Give keywords, separated by commas (100 characters in all).",
        );
      if (listing.keywords && /,\s/.test(listing.keywords))
        add(
          "appstore",
          `${at} keywords`,
          "No spaces after the commas in keywords: they count against the 100.",
        );
    }
    if (!kit.review.firstName || !kit.review.lastName || !kit.review.phone || !kit.review.email)
      add(
        "appstore",
        "review contact",
        "App Review needs a contact: first and last name, phone and email.",
      );
  }

  if (stores.includes("googleplay")) {
    if (!kit.app.package)
      add("googleplay", "app package", "Give the Android package name (com.acme.shop).");
    if (!kit.app.contactEmail)
      add("googleplay", "app contactEmail", "Google Play shows a contact email: give one.");
    for (const locale of locales) {
      const listing = kit.listings[locale] ?? {};
      const at = `listing ${locale}`;
      if (!(listing.title ?? listing.name))
        add("googleplay", `${at} title`, "Give the Google Play title (30 characters).");
      if (!listing.shortDescription)
        add("googleplay", `${at} shortDescription`, "Write the short description (80 characters).");
      if (!(listing.fullDescription ?? listing.description))
        add("googleplay", `${at} fullDescription`, "Write the full description.");
    }
  }

  // Screens and their words: only when Ops draws the screenshots.
  const opsDraws = kit.shotsBy === "ops";
  if (opsDraws && kit.screens.length === 0)
    add(
      both ? "both" : (stores[0] as StoreId),
      "screens",
      "Choose the screens to show (3 to 6 is usual).",
    );
  for (const screen of opsDraws ? kit.screens : []) {
    for (const locale of locales) {
      if (!screen.caption[locale])
        add(
          both ? "both" : (stores[0] as StoreId),
          `screens ${screen.id}`,
          `Write its caption in ${locale}.`,
        );
    }
  }

  if (carriesPassword(kit.review.notes))
    add(
      both ? "both" : (stores[0] as StoreId),
      "review notes",
      "The notes for App Review hold a password: take it out. App Review gets it from Vault.",
    );
  if (opsDraws && kit.signIn && !kit.review.demoUser)
    add(
      both ? "both" : (stores[0] as StoreId),
      "review demoUser",
      "The screenshots sign in with the demo account: give its email.",
    );
  if (opsDraws && kit.shotProblems.length)
    add(
      both ? "both" : (stores[0] as StoreId),
      "screenshots",
      `When they were drawn, ${kit.shotProblems.length} thing(s) looked wrong: ${kit.shotProblems.slice(0, 2).join(" ")} Fix the screens and draw them again.`,
    );

  // Drawn screenshots: every set each store needs, in every locale, within its counts.
  for (const store of stores) {
    for (const spec of shotSpecsFor(store, kit.app.tablet)) {
      for (const locale of locales) {
        const shots = kit.shots[spec.id]?.[locale] ?? [];
        if (shots.length < spec.min)
          add(
            store,
            `screenshots ${spec.label} ${locale}`,
            `Needs at least ${spec.min}; there ${shots.length === 1 ? "is" : "are"} ${shots.length}. ${opsDraws ? "Draw them (make_screenshots)." : "The person adds theirs on the Store page."}`,
          );
        if (shots.length > spec.max)
          add(
            store,
            `screenshots ${spec.label} ${locale}`,
            `At most ${spec.max}; there are ${shots.length}.`,
          );
        for (const shot of shots) {
          if (shot.width !== spec.width || shot.height !== spec.height)
            add(
              store,
              `screenshots ${spec.label} ${locale}`,
              `${shot.file} is ${shot.width}×${shot.height}; it must be ${spec.width}×${spec.height}.`,
            );
        }
      }
    }
  }
  return problems;
}

/** What a person approves: the parts of the kit that go to the stores. A change after approval clears it. */
export function storeKitApprovalBasis(kit: StoreKit): string {
  return JSON.stringify({
    app: kit.app,
    listings: kit.listings,
    review: kit.review,
    ageRating: kit.ageRating,
    shots: kit.shots,
  });
}

/** Applies a change to a kit; the result is checked by the schemas. */
export function applyStoreKitPatch(
  kit: StoreKit,
  patch: StoreKitPatch,
  now = new Date().toISOString(),
): StoreKit {
  const next: StoreKit = structuredClone(kit);
  if (patch.app) {
    next.app = storeAppSchema.parse(dropEmpty({ ...next.app, ...patch.app }));
  }
  if (patch.listings) {
    for (const [locale, fields] of Object.entries(patch.listings)) {
      next.listings[locale] = listingSchema.parse(
        dropEmpty({ ...next.listings[locale], ...fields }),
      );
    }
  }
  if (patch.review) {
    // Notes already holding a password do not block other changes: checkStoreKit says to take them out.
    const schema = patch.review.notes === undefined ? storeReviewAsRead : storeReviewSchema;
    next.review = schema.parse(dropEmpty({ ...next.review, ...patch.review }));
  }
  if (patch.ageRating) next.ageRating = { ...next.ageRating, ...patch.ageRating };
  if (patch.screens) {
    next.screens = patch.screens;
    // Screens that are gone take their drawings with them.
    const ids = new Set(patch.screens.map((screen) => screen.id));
    for (const set of Object.values(next.shots)) {
      for (const locale of Object.keys(set)) {
        set[locale] = (set[locale] ?? []).filter((shot) => shot.own || ids.has(shot.screenId));
      }
    }
  }
  if (patch.shotsBy) {
    next.shotsBy = patch.shotsBy;
    // What Ops's last drawing got wrong is not the person's to fix when they bring their own.
    if (patch.shotsBy === "person") next.shotProblems = [];
  }
  if (patch.signIn !== undefined)
    next.signIn = patch.signIn === null ? null : storeSignInSchema.parse(patch.signIn);
  if (patch.design) next.design = storeDesignSchema.parse({ ...next.design, ...patch.design });
  next.updatedAt = now;
  return next;
}

/** "" means "clear this field". */
function dropEmpty<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== "" && v !== undefined),
  ) as T;
}

/** Reads a kit file, whatever an older one holds. */
export function readStoreKit(json: string | null | undefined): StoreKit {
  const base = emptyStoreKit();
  if (!json) return base;
  try {
    const raw = JSON.parse(json) as Partial<StoreKit>;
    const app = storeAppSchema.safeParse(raw.app ?? {});
    const design = storeDesignSchema.safeParse(raw.design ?? {});
    // Read as it is, a password in the notes too: checkStoreKit then says to take it out.
    const review = storeReviewAsRead.safeParse(raw.review ?? {});
    const screens = z.array(storeScreenSchema).safeParse(raw.screens ?? []);
    const signIn = storeSignInSchema.safeParse(raw.signIn);
    const listings: Record<string, StoreListing> = {};
    for (const [locale, value] of Object.entries(raw.listings ?? {})) {
      const parsed = listingSchema.safeParse(value);
      if (parsed.success) listings[locale] = parsed.data;
    }
    return {
      ...base,
      app: app.success ? app.data : base.app,
      design: design.success ? design.data : base.design,
      review: review.success ? review.data : base.review,
      screens: screens.success ? screens.data : [],
      signIn: raw.signIn && signIn.success ? signIn.data : null,
      shotsBy: raw.shotsBy === "person" ? "person" : "ops",
      listings,
      ageRating: raw.ageRating && typeof raw.ageRating === "object" ? raw.ageRating : {},
      shots: raw.shots && typeof raw.shots === "object" ? raw.shots : {},
      shotsAt: typeof raw.shotsAt === "string" ? raw.shotsAt : null,
      shotProblems: Array.isArray(raw.shotProblems)
        ? raw.shotProblems.filter((p): p is string => typeof p === "string").slice(0, 50)
        : [],
      approved: raw.approved && typeof raw.approved === "object" ? raw.approved : null,
      builds: raw.builds && typeof raw.builds === "object" ? raw.builds : {},
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : base.updatedAt,
    };
  } catch {
    return base;
  }
}

// ------------------------------------------------------------------ views

/** Where a store has the app now, in the words the Store page and Ops use. */
export interface StoreStatusView {
  store: StoreId;
  connected: boolean;
  /** The store knows the app (it was created in App Store Connect / Play Console). */
  found: boolean;
  /** Plain words: "In review", "Ready for sale", "Rejected", "Internal testing"… */
  state: string;
  /** The store's own state, for those who know it. */
  raw: string | null;
  version: string | null;
  build: string | null;
  /** Testing: the newest build testers have. */
  testing: { version: string | null; build: string | null; state: string } | null;
  /** Something the person must do that Zelyq cannot (create the app, answer privacy questions). */
  todo: string[];
  checkedAt: string;
  error: string | null;
}

export interface StoreReadiness {
  store: StoreId;
  ready: boolean;
  /** Each check, passed or not. */
  checks: {
    id: string;
    ok: boolean;
    words: string;
    fix: string | null;
    who: "ops" | "person" | "agent";
  }[];
}

export interface StorePageView {
  projectId: string;
  app: string;
  mobile: boolean;
  kit: StoreKit;
  problems: StoreProblem[];
  readiness: StoreReadiness[];
  status: StoreStatusView[];
  /** The kit can go to the stores: a person approved this exact version. */
  approvedNow: boolean;
}
