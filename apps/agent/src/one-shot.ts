import { z } from "zod";
import {
  baseUrlFor,
  createProvider,
  defaultModelFor,
  isProviderId,
  PROVIDERS,
} from "./providers/index.js";

/**
 * One question, one short answer, no tools: what Zelyq asks a model for small jobs beside the
 * build, such as naming an app from what was asked for. Same credentials as a session.
 */
export const oneShotSchema = z.object({
  provider: z.string(),
  model: z.string().default(""),
  apiKey: z.string().default(""),
  authMode: z.enum(["api_key", "subscription"]).default("api_key"),
  baseUrl: z.string().optional(),
  anthropicWorkspaceId: z.string().optional(),
  systemPrompt: z.string().min(1).max(4_000),
  message: z.string().min(1).max(20_000),
  /** The answer is cut off here: a small job wants a small answer. */
  maxChars: z.number().int().min(1).max(2_000).default(200),
  /** A small job: the provider's cheap model when it lists one, not the one the app builds with. */
  cheap: z.boolean().default(false),
});

/** A small job is quick or not worth waiting for; fixed, so no caller can hold a timer open. */
const ONE_SHOT_TIMEOUT_MS = 20_000;

export type OneShotInput = z.infer<typeof oneShotSchema>;
type ProviderFactory = typeof createProvider;

export async function runOneShot(
  input: OneShotInput,
  /** Tests give a scripted model; normally the provider itself. */
  factory: ProviderFactory = createProvider,
): Promise<{ text: string }> {
  if (!isProviderId(input.provider)) throw new Error(`Unknown provider ${input.provider}.`);
  const provider = input.provider;
  if (!input.apiKey && !PROVIDERS[provider].apiKeyOptional) {
    throw new Error(`No ${PROVIDERS[provider].label} API key is set.`);
  }
  // A signed-in subscription may not offer every model: it keeps the one it was given.
  const small =
    input.cheap && input.authMode !== "subscription"
      ? PROVIDERS[provider].models?.find((entry) => entry.tier === "cheap")?.value
      : undefined;
  const client = factory({
    provider,
    model: small || input.model || defaultModelFor(provider),
    apiKey: input.apiKey,
    authMode: input.authMode,
    ...(baseUrlFor(provider, input.baseUrl)
      ? { baseUrl: baseUrlFor(provider, input.baseUrl) }
      : {}),
    ...(input.anthropicWorkspaceId ? { anthropicWorkspaceId: input.anthropicWorkspaceId } : {}),
  });
  const conversation = client.createConversation({
    systemPrompt: input.systemPrompt,
    tools: [],
    effort: "low",
  });
  conversation.addUserMessage(input.message);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ONE_SHOT_TIMEOUT_MS);
  let text = "";
  try {
    const stream = conversation.stream(controller.signal);
    for (let next = await stream.next(); !next.done; next = await stream.next()) {
      if (next.value.type === "text") text += next.value.text;
      if (text.length > input.maxChars * 4) {
        controller.abort();
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return { text: text.trim().slice(0, input.maxChars) };
}
