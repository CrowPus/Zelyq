import { z } from "zod";
import {
  action,
  type ConnectorAction,
  type ConnectorApi,
  type ConnectorDefinition,
} from "../types.js";

/**
 * Stripe: products, prices and payment links for the app, its webhooks, and
 * how payments are going. The Connect button installs Zelyq's Stripe App
 * (marketplace.stripe.com/oauth/v2/authorize); the code is exchanged at
 * api.stripe.com/v1/oauth/token with the app owner's secret key as the Basic username
 * (no password), and access tokens are refreshed. A pasted key is a restricted key
 * (rk_…) or a secret key. Stripe takes forms, not JSON.
 *
 * Test mode is the default way of working: anything that changes a live
 * account needs `confirm_live: true`, which the agent sets only when the
 * person said so.
 */

// biome-ignore lint/suspicious/noExplicitAny: Stripe answers are untyped
type Json = any;

const live = (api: ConnectorApi) => api.credential.extra?.live === "true";

function guardLive(api: ConnectorApi, confirmed: boolean | undefined) {
  if (live(api) && !confirmed) {
    throw new Error(
      "This Stripe connection is in live mode (real money). Do this only when the person said to, with confirm_live: true; otherwise use a test-mode connection.",
    );
  }
}

const money = (amount: number | null | undefined, currency: string | null | undefined) =>
  amount === null || amount === undefined
    ? null
    : `${(amount / 100).toFixed(2)} ${String(currency ?? "").toUpperCase()}`;

const confirmLive = z
  .boolean()
  .optional()
  .describe("Only when the person said to change the live account");

const actions: ConnectorAction[] = [
  action({
    name: "account",
    description:
      "The connected Stripe account: its name, country, whether it can take payments, and test or live mode.",
    input: z.object({}),
    level: "read",
    ops: true,
    words: () => "Look at the Stripe account",
    async run(api) {
      const a = (await api.get("/v1/account")) as Json;
      return {
        name: a.settings?.dashboard?.display_name ?? a.business_profile?.name ?? null,
        country: a.country,
        currency: a.default_currency,
        chargesEnabled: a.charges_enabled,
        payoutsEnabled: a.payouts_enabled,
        mode: live(api) ? "live" : "test",
      };
    },
  }),
  action({
    name: "list_products",
    description: "Products and their prices.",
    input: z.object({}),
    level: "read",
    ops: true,
    words: () => "List the Stripe products and prices",
    async run(api) {
      const products = (await api.get("/v1/products?limit=50&active=true")) as Json;
      const prices = (await api.get("/v1/prices?limit=100&active=true")) as Json;
      return {
        mode: live(api) ? "live" : "test",
        products: (products.data ?? []).map((p: Json) => ({
          id: p.id,
          name: p.name,
          prices: (prices.data ?? [])
            .filter((price: Json) => price.product === p.id)
            .map((price: Json) => ({
              id: price.id,
              amount: money(price.unit_amount, price.currency),
              every: price.recurring?.interval ?? null,
            })),
        })),
      };
    },
  }),
  action({
    name: "create_product",
    description:
      "Make a product with one price (amount in the currency's smallest unit: 900 = 9.00). interval makes it a subscription.",
    input: z.object({
      name: z.string().trim().min(1).max(250),
      description: z.string().max(1000).optional(),
      amount: z.number().int().min(0).max(99_999_999),
      currency: z.string().trim().length(3).toLowerCase(),
      interval: z.enum(["day", "week", "month", "year"]).optional(),
      confirm_live: confirmLive,
    }),
    level: "write",
    ops: false,
    words: (i) =>
      `Make the Stripe product ${i.name} at ${money(i.amount, i.currency)}${i.interval ? ` a ${i.interval}` : ""}`,
    async run(api, input) {
      guardLive(api, input.confirm_live);
      const product = (await api.post("/v1/products", {
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
      })) as Json;
      const price = (await api.post("/v1/prices", {
        product: product.id,
        unit_amount: input.amount,
        currency: input.currency,
        ...(input.interval ? { recurring: { interval: input.interval } } : {}),
      })) as Json;
      return { mode: live(api) ? "live" : "test", product: product.id, price: price.id };
    },
  }),
  action({
    name: "create_payment_link",
    description: "A Stripe-hosted checkout page for a price: a link the app can send people to.",
    input: z.object({
      price: z.string().regex(/^price_[A-Za-z0-9]+$/),
      quantity: z.number().int().min(1).max(100).optional(),
      after_payment_url: z
        .string()
        .url()
        .optional()
        .describe("Where Stripe sends people after paying"),
      confirm_live: confirmLive,
    }),
    level: "write",
    ops: false,
    words: (i) => `Make a Stripe payment link for ${i.price}`,
    async run(api, input) {
      guardLive(api, input.confirm_live);
      const link = (await api.post("/v1/payment_links", {
        line_items: [{ price: input.price, quantity: input.quantity ?? 1 }],
        ...(input.after_payment_url
          ? { after_completion: { type: "redirect", redirect: { url: input.after_payment_url } } }
          : {}),
      })) as Json;
      return { mode: live(api) ? "live" : "test", url: link.url, id: link.id };
    },
  }),
  action({
    name: "list_webhooks",
    description:
      "Where Stripe sends events (webhook endpoints), whether they are on, and which events.",
    input: z.object({}),
    level: "read",
    ops: true,
    words: () => "List Stripe's webhooks",
    async run(api) {
      const hooks = (await api.get("/v1/webhook_endpoints?limit=50")) as Json;
      return {
        webhooks: (hooks.data ?? []).map((h: Json) => ({
          id: h.id,
          url: h.url,
          status: h.status,
          events: h.enabled_events,
        })),
      };
    },
  }),
  action({
    name: "create_webhook",
    description:
      "Have Stripe send events to the app (an https address). Its signing secret is saved as STRIPE_WEBHOOK_SECRET in this app's variables, never shown. Works only on a pasted-key connection: Stripe doesn't let a connected app make webhooks.",
    input: z.object({
      url: z.string().url().startsWith("https://"),
      events: z
        .array(z.string().regex(/^[a-z_.*]+$/))
        .min(1)
        .max(30)
        .describe("Like checkout.session.completed"),
      confirm_live: confirmLive,
    }),
    level: "write",
    ops: false,
    words: (i) => `Have Stripe send ${i.events.join(", ")} to ${i.url}`,
    async run(api, input) {
      if (api.credential.extra?.mode === "oauth") {
        // Stripe Apps may not hold webhook_write, so a Connect-button connection can't do this.
        throw new Error(
          "Stripe doesn't let a connected app create webhooks. Ask the person to add it in Stripe (Developers → Webhooks → Add endpoint) with this address and these events, then paste its signing secret as STRIPE_WEBHOOK_SECRET in the app's variables. A pasted restricted key with Webhook Endpoints: Write can do it instead.",
        );
      }
      guardLive(api, input.confirm_live);
      const hook = (await api.post("/v1/webhook_endpoints", {
        url: input.url,
        enabled_events: input.events,
      })) as Json;
      return {
        mode: live(api) ? "live" : "test",
        webhook: hook.id,
        url: hook.url,
        forApp: hook.secret ? { STRIPE_WEBHOOK_SECRET: String(hook.secret) } : {},
      };
    },
  }),
  action({
    name: "recent_payments",
    description: "The latest payments: amount, status and, for a failed one, why.",
    input: z.object({ failed_only: z.boolean().optional() }),
    level: "read",
    ops: true,
    words: () => "Look at Stripe's latest payments",
    async run(api, input) {
      const list = (await api.get("/v1/payment_intents?limit=30")) as Json;
      const rows = (list.data ?? [])
        .map((p: Json) => ({
          id: p.id,
          amount: money(p.amount, p.currency),
          status: p.status,
          at: new Date(Number(p.created) * 1000).toISOString(),
          failure: p.last_payment_error?.message ?? null,
        }))
        .filter(
          (p: Json) => !input.failed_only || p.failure || p.status === "requires_payment_method",
        );
      return { mode: live(api) ? "live" : "test", payments: rows };
    },
  }),
];

export const stripe: ConnectorDefinition = {
  id: "stripe",
  name: "Stripe",
  blurb:
    "The build agent sets up products, prices, payment links and webhooks; Ops sees how payments are going.",
  registerUrl: "https://dashboard.stripe.com/apps",
  bodyEncoding: "form",
  oauth: {
    authorizeUrl: "https://marketplace.stripe.com/oauth/v2/authorize",
    tokenUrl: "https://api.stripe.com/v1/oauth/token",
    // Permissions come from the Stripe App's manifest, not the request.
    scopes: [],
    // The developer's secret key as the Basic username (curl -u sk_…:), per Stripe's OAuth guide.
    clientAuth: "secret-basic",
    // Stripe's answer carries no expires_in: access tokens last an hour.
    defaultExpiresInSeconds: 3600,
    manageUrl: "https://dashboard.stripe.com/settings/apps",
    async fromToken(answer) {
      return {
        accessToken: String(answer.access_token ?? ""),
        refreshToken: typeof answer.refresh_token === "string" ? answer.refresh_token : null,
        extra: {
          mode: "oauth",
          live: String(answer.livemode === true),
          account: String(answer.stripe_user_id ?? ""),
        },
      };
    },
  },
  key: {
    label:
      "A restricted key (Stripe → Developers → API keys → Create restricted key), test mode to start with",
    toCredential: (key) => {
      if (!/^(rk|sk)_(test|live)_[A-Za-z0-9]+$/.test(key)) {
        throw new Error("A Stripe key starts with rk_test_, rk_live_, sk_test_ or sk_live_.");
      }
      return { accessToken: key, extra: { mode: "key", live: String(key.includes("_live_")) } };
    },
  },
  apiBase: () => "https://api.stripe.com",
  async identify(api) {
    const a = (await api.get("/v1/account")) as Json;
    const name = a.settings?.dashboard?.display_name ?? a.business_profile?.name ?? a.id;
    return `${name} (${live(api) ? "live" : "test"} mode)`;
  },
  actions,
};
