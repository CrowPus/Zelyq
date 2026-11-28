import { cloudflare } from "./definitions/cloudflare.js";
import { jira } from "./definitions/jira.js";
import { linear } from "./definitions/linear.js";
import { sentry } from "./definitions/sentry.js";
import type { ConnectorDefinition } from "./types.js";

/** Every service a team can connect through the connector framework, in the order the cards show. */
export const CONNECTORS: ConnectorDefinition[] = [linear, jira, sentry, cloudflare];

export type { ConnectedService, ConnectorCard } from "./service.js";
export { ConnectorService } from "./service.js";
