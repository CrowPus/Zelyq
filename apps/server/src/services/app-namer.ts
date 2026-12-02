import type { Project } from "@zelyq/core";
import type { AgentClient } from "./agent-client.js";
import type { ProjectService } from "./projects.js";
import type { SettingsService } from "./settings.js";

/**
 * Names an app from what was asked for, the way other builders do: a model reads the request and
 * says what the app *is* ("Salon Booking"), instead of the first words of the request ("Build me a
 * booking"). It uses the model the app builds with, so it needs no key of its own.
 *
 * Best effort: the app already has a name taken from the words, and keeps it if the model cannot
 * be reached, answers with nothing usable, or the person renamed the app in the meantime.
 */

const SYSTEM_PROMPT = [
  "You name software apps from the request that started them.",
  "Answer with the name only: 2 to 4 words, Title Case, no quotes, no punctuation at the end.",
  "Say what the app is or does (for example: Salon Booking, Recipe Sharing Hub, Bakery Order Tracker).",
  "Never start with the request's own filler (Build, Create, Make, I want, Please) and never use",
  "the words App or Application unless they are needed. Write it in the language of the request.",
].join(" ");

/** The model's answer as a name, or null when it is not one. */
export function cleanName(answer: string): string | null {
  const line =
    answer
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  const name = line
    .replace(/^(?:name|app name|title)\s*[:：-]\s*/i, "")
    .replace(/^[\s"'“”‘’`*#_-]+|[\s"'“”‘’`*#_.!?,;:-]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!name || name.length > 48 || name.split(" ").length > 6) return null;
  if (!/\p{L}/u.test(name)) return null;
  return name;
}

export class AppNamer {
  constructor(
    private readonly deps: {
      settings: SettingsService;
      agent: Pick<AgentClient, "oneShot">;
      projects: Pick<ProjectService, "get" | "update">;
    },
  ) {}

  /**
   * Renames the app from its request, if its name is still the one it was given (`provisional`).
   * Returns the app as it ends up.
   */
  async name(project: Project, request: string, provisional: string): Promise<Project> {
    const text = request.trim().slice(0, 6_000);
    if (!text || text.startsWith("/")) return project;
    const answer = await this.deps.settings.forTeam(project.teamId, async () => {
      const credentials = await this.credentials(project);
      if (!credentials) return null;
      return this.deps.agent.oneShot({
        ...credentials,
        systemPrompt: SYSTEM_PROMPT,
        message: `The request:\n\n${text}`,
        maxChars: 80,
        // Three words do not need the strongest model.
        cheap: true,
      });
    });
    const name = answer ? cleanName(answer.text) : null;
    if (!name) return project;
    // Renamed by the person while the model thought: theirs wins.
    const now = await this.deps.projects.get(project.id);
    if (now.name !== provisional || name.toLowerCase() === now.name.toLowerCase()) return now;
    for (const candidate of [name, `${name} 2`, `${name} 3`]) {
      try {
        return await this.deps.projects.update(project.id, { name: candidate });
      } catch {
        // Taken in this team: try the next.
      }
    }
    return now;
  }

  /** The app's own model when its provider has a key here; otherwise the team's main model. */
  private credentials(project: Project) {
    return modelCredentials(this.deps.settings, project.teamId, project);
  }
}

/**
 * The model a small job beside the build runs on: the app's own model when its provider has a key
 * here, otherwise the team's main model. Null when the team has no model it may use.
 */
export async function modelCredentials(
  settings: SettingsService,
  teamId: string | null,
  project?: Pick<Project, "modelProvider" | "model">,
) {
  const main = await settings.value("provider");
  const mayUseServer = teamId ? await settings.serverKeysFor(teamId) : true;
  const usable = async (provider: string) =>
    Boolean(await settings.apiKeyFor(provider as typeof main, teamId)) || mayUseServer;
  const own = project?.modelProvider && (await usable(project.modelProvider));
  const provider = (own ? project?.modelProvider : main) as typeof main;
  if (!(await usable(provider))) return null;
  const requested = own ? (project?.model ?? "") : await settings.modelFor(provider);
  const model =
    provider === "openai"
      ? await settings.resolveOpenAIModel(requested)
      : provider === "anthropic"
        ? await settings.resolveAnthropicModel(requested)
        : provider === "google"
          ? await settings.resolveGoogleModel(requested)
          : requested;
  const baseUrl =
    provider === "openai"
      ? await settings.openAIBaseUrl()
      : provider === "anthropic"
        ? await settings.anthropicBaseUrl()
        : provider === "google"
          ? await settings.googleBaseUrl()
          : provider === main
            ? await settings.value("modelBaseUrl")
            : "";
  const workspace = provider === "anthropic" ? await settings.value("anthropicWorkspaceId") : "";
  return {
    provider,
    model,
    apiKey: await settings.apiKeyFor(provider, teamId),
    // A key the team pasted is an API key, whatever sign-in the server itself uses.
    authMode: "api_key",
    ...(baseUrl ? { baseUrl } : {}),
    ...(workspace ? { anthropicWorkspaceId: workspace } : {}),
  };
}

/**
 * The credentials for exactly the provider and model given, with the team's own key for it (the
 * one on Team settings → AI keys): never the server's key, never another provider. Null when the
 * team has no key of its own for that provider.
 */
export async function chosenModelCredentials(
  settings: SettingsService,
  teamId: string,
  choice: { provider: string; model: string },
) {
  const provider = choice.provider as Awaited<ReturnType<SettingsService["value"]>>;
  const apiKey = (await settings.teamKey(teamId, provider)).trim();
  if (!apiKey) return null;
  const baseUrl =
    provider === "openai"
      ? await settings.openAIBaseUrl()
      : provider === "anthropic"
        ? await settings.anthropicBaseUrl()
        : provider === "google"
          ? await settings.googleBaseUrl()
          : "";
  const workspace = provider === "anthropic" ? await settings.value("anthropicWorkspaceId") : "";
  return {
    provider,
    model: choice.model,
    apiKey,
    authMode: await settings.authModeFor(provider),
    ...(baseUrl ? { baseUrl } : {}),
    ...(workspace ? { anthropicWorkspaceId: workspace } : {}),
  };
}
