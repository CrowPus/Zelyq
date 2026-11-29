import type { Brand } from "../components/brand-shapes";
import { t } from "./i18n";

/**
 * What Zelyq knows about each service a team or a person can connect, for the Integrations
 * pages: its logo and colour, its kind, and in plain words where Zelyq uses it. GitHub,
 * Supabase and Figma have their own flows; the rest are the connectors.
 */

export type IntegrationCategory =
  | "code"
  | "backend"
  | "design"
  | "payments"
  | "email"
  | "monitoring"
  | "hosting"
  | "issues"
  | "messages";

export const CATEGORY_WORDS: Record<IntegrationCategory, string> = {
  code: t("Code"),
  backend: t("Database & backend"),
  design: t("Design"),
  payments: t("Payments"),
  email: t("Email"),
  monitoring: t("Monitoring"),
  hosting: t("Hosting & domains"),
  issues: t("Issues"),
  messages: t("Messages & alerts"),
};

/** Who uses a connection: the build agent, Ops, pipelines, the app's Git panel. */
export type IntegrationUser = "build" | "ops" | "pipelines" | "git";

export const USER_WORDS: Record<IntegrationUser, string> = {
  build: t("Build agent"),
  ops: t("Ops"),
  pipelines: t("Pipelines"),
  git: t("Git panel"),
};

export interface IntegrationInfo {
  id: string;
  name: string;
  brand: Brand;
  /** The brand's own colour (Simple Icons), for its logo. */
  color: string;
  /** Near black: drawn in the text colour so it shows on a dark page. */
  dark?: true;
  category: IntegrationCategory;
  usedBy: IntegrationUser[];
  /** Where Zelyq uses it, in a few sentences. */
  how: string;
  /** Whose connection it is. */
  owner: "team" | "person";
}

export const INTEGRATIONS: IntegrationInfo[] = [
  {
    id: "github",
    name: "GitHub",
    brand: "github",
    color: "#181717",
    dark: true,
    category: "code",
    usedBy: ["git", "build", "pipelines", "ops"],
    owner: "team",
    how: t(
      "An app’s repository lives here. The Git panel and the build agent push and open pull requests with the team’s connection; pipelines check the code out; the build agent reads issues, pull requests and checks; Ops reads the repositories it was given. Nobody pastes a token.",
    ),
  },
  {
    id: "gitlab",
    name: "GitLab",
    brand: "gitlab",
    color: "#FC6D26",
    category: "code",
    usedBy: ["git", "build", "pipelines", "ops"],
    owner: "team",
    how: t(
      "A git host like GitHub: the Git panel and the build agent push and open merge requests, pipelines check the code out, and the agents read merge requests, CI pipelines and their logs.",
    ),
  },
  {
    id: "bitbucket",
    name: "Bitbucket",
    brand: "bitbucket",
    color: "#0052CC",
    category: "code",
    usedBy: ["git", "build", "pipelines", "ops"],
    owner: "team",
    how: t(
      "A git host like GitHub: the Git panel and the build agent push and open pull requests, pipelines check the code out, and the agents read pull requests, build statuses and Bitbucket Pipelines.",
    ),
  },
  {
    id: "supabase",
    name: "Supabase",
    brand: "supabase",
    color: "#3FCF8E",
    category: "backend",
    usedBy: ["build", "ops"],
    owner: "team",
    how: t(
      "An app’s database, sign-in and storage. The Backend panel links an app to a Supabase project; the build agent then applies its migrations, deploys its functions and checks the backend; Ops sees whether it is healthy.",
    ),
  },
  {
    id: "figma",
    name: "Figma",
    brand: "figma",
    color: "#F24E1E",
    category: "design",
    usedBy: ["build"],
    owner: "person",
    how: t(
      "Each person connects their own. Paste a Figma frame link in the chat (or /figma) and the build agent reads the frame and builds from it.",
    ),
  },
  {
    id: "stripe",
    name: "Stripe",
    brand: "stripe",
    color: "#635BFF",
    category: "payments",
    usedBy: ["build", "ops"],
    owner: "team",
    how: t(
      "The build agent makes products, prices and payment links for an app, in test mode unless you say otherwise; Ops sees how payments are going and why one failed.",
    ),
  },
  {
    id: "resend",
    name: "Resend",
    brand: "resend",
    color: "#000000",
    dark: true,
    category: "email",
    usedBy: ["build", "ops"],
    owner: "team",
    how: t(
      "The build agent sets up an app’s sending domain and gives the app its own sending key (kept in its variables); Ops sees what was delivered and what bounced.",
    ),
  },
  {
    id: "sentry",
    name: "Sentry",
    brand: "sentry",
    color: "#362D59",
    dark: true,
    category: "monitoring",
    usedBy: ["build", "ops"],
    owner: "team",
    how: t(
      "The live app’s errors with their stack traces: the build agent looks there when something is broken and fixes the cause; Ops watches for new errors and marks them resolved.",
    ),
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    brand: "cloudflare",
    color: "#F38020",
    category: "hosting",
    usedBy: ["ops"],
    owner: "team",
    how: t(
      "Ops puts apps on your domains (DNS records) and empties the cache after a deploy, as steps in a plan you approve.",
    ),
  },
  {
    id: "vercel",
    name: "Vercel",
    brand: "vercel",
    color: "#000000",
    dark: true,
    category: "hosting",
    usedBy: ["build", "ops"],
    owner: "team",
    how: t(
      "For apps that already deploy on Vercel: the agents see deployments and build logs, explain a failed build and redeploy when asked.",
    ),
  },
  {
    id: "netlify",
    name: "Netlify",
    brand: "netlify",
    color: "#00C7B7",
    category: "hosting",
    usedBy: ["build", "ops"],
    owner: "team",
    how: t(
      "For apps that already deploy on Netlify: the agents see sites and deploys, explain why one failed and start a new build when asked.",
    ),
  },
  {
    id: "linear",
    name: "Linear",
    brand: "linear",
    color: "#5E6AD2",
    category: "issues",
    usedBy: ["build", "ops"],
    owner: "team",
    how: t(
      "The build agent reads the issue you name before building it, and when asked opens new issues, comments with what changed and moves them along.",
    ),
  },
  {
    id: "jira",
    name: "Jira",
    brand: "jira",
    color: "#0052CC",
    category: "issues",
    usedBy: ["build", "ops"],
    owner: "team",
    how: t(
      "The build agent finds and reads the issue you name, and when asked opens new ones, comments and moves them through the workflow.",
    ),
  },
  {
    id: "slack",
    name: "Slack",
    brand: "slack",
    color: "#4A154B",
    dark: true,
    category: "messages",
    usedBy: ["ops", "build"],
    owner: "team",
    how: t(
      "Ops’ alerts and “the agent is done” reach each person’s direct messages (they link theirs in Ops → Alerts); the team channel hears what the team chose; the agents post in a channel when asked.",
    ),
  },
  {
    id: "telegram",
    name: "Telegram",
    brand: "telegram",
    color: "#26A5E4",
    category: "messages",
    usedBy: ["ops", "build"],
    owner: "team",
    how: t(
      "The team’s bot: each person links their own chat in Ops → Alerts, and Ops’ alerts, messages they ask for and “the agent is done” arrive there.",
    ),
  },
  {
    id: "discord",
    name: "Discord",
    brand: "discord",
    color: "#5865F2",
    category: "messages",
    usedBy: ["ops", "build"],
    owner: "team",
    how: t(
      "One channel of the team’s server, through a webhook: Ops’ team alerts arrive there and the agents post there when asked. Nobody is pinged.",
    ),
  },
];

export const integrationInfo = (id: string): IntegrationInfo | undefined =>
  INTEGRATIONS.find((one) => one.id === id);
