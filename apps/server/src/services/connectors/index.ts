import { bitbucket } from "./definitions/bitbucket.js";
import { cloudflare } from "./definitions/cloudflare.js";
import { discord } from "./definitions/discord.js";
import { gitlab } from "./definitions/gitlab.js";
import { jira } from "./definitions/jira.js";
import { linear } from "./definitions/linear.js";
import { netlify } from "./definitions/netlify.js";
import { resend } from "./definitions/resend.js";
import { sentry } from "./definitions/sentry.js";
import { slack } from "./definitions/slack.js";
import { stripe } from "./definitions/stripe.js";
import { telegram } from "./definitions/telegram.js";
import { vercel } from "./definitions/vercel.js";
import type { ConnectorDefinition } from "./types.js";

/** Every service a team can connect through the connector framework, in the order the cards show. */
export const CONNECTORS: ConnectorDefinition[] = [
  gitlab,
  bitbucket,
  stripe,
  resend,
  sentry,
  cloudflare,
  slack,
  telegram,
  discord,
  vercel,
  netlify,
  linear,
  jira,
];

export type { ConnectedService, ConnectorCard } from "./service.js";
export { ConnectorService } from "./service.js";
