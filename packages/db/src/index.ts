import { createDatabase, type DatabaseHandle } from "./client.js";
import { adminKeyRepository } from "./repositories/admin-keys.js";
import { agentRepository } from "./repositories/agents.js";
import { auditLogRepository } from "./repositories/audit-log.js";
import { authSessionRepository } from "./repositories/auth-sessions.js";
import { deployRepository } from "./repositories/deploy.js";
import { emailLinkRepository } from "./repositories/email-links.js";
import { errorRepository } from "./repositories/errors.js";
import { imageRepository } from "./repositories/images.js";
import { messageRepository } from "./repositories/messages.js";
import { messagesToPeopleRepository } from "./repositories/messages-to-people.js";
import { oauthAppRepository } from "./repositories/oauth-apps.js";
import { oidcIdentityRepository } from "./repositories/oidc-identities.js";
import { opsRepository } from "./repositories/ops.js";
import { outboxRepository } from "./repositories/outbox.js";
import { pipelineRepository } from "./repositories/pipelines.js";
import { productEventRepository } from "./repositories/product-events.js";
import { projectRepository } from "./repositories/projects.js";
import { providerConnectionRepository } from "./repositories/provider-connections.js";
import { sessionRepository } from "./repositories/sessions.js";
import { settingsRepository } from "./repositories/settings.js";
import { snapshotRepository } from "./repositories/snapshots.js";
import { teamRepository } from "./repositories/teams.js";
import { userRepository } from "./repositories/users.js";
import { vaultRepository } from "./repositories/vault.js";
import { videoRepository } from "./repositories/videos.js";

export * from "./client.js";
export { runMigrations } from "./migrate.js";
export type { AuditLogRepository } from "./repositories/audit-log.js";
export type { AuthSessionRepository } from "./repositories/auth-sessions.js";
export type {
  EmailLinkPurpose,
  EmailLinkRepository,
  EmailLinkRow,
  PendingInviteRow,
} from "./repositories/email-links.js";
export type { ImageJobRow } from "./repositories/images.js";
export type { MessageRepository } from "./repositories/messages.js";
export type { OidcIdentityRepository } from "./repositories/oidc-identities.js";
export type {
  OpsAccessRow,
  OpsAlertRow,
  OpsAttemptRow,
  OpsChannelLinkRow,
  OpsChannelRow,
  OpsCheckHourRow,
  OpsCheckRow,
  OpsEngineerRow,
  OpsGuardRow,
  OpsJobRow,
  OpsLessonRow,
  OpsLinkCodeRow,
  OpsMessageRow,
  OpsNotifyPrefsRow,
  OpsPlanStepRow,
  OpsPreferenceRow,
  OpsProofRow,
  OpsRepository,
  OpsRunGrantRow,
  OpsSheetRow,
  OpsSheetVersionRow,
} from "./repositories/ops.js";
export type {
  PipelineApprovalRow,
  PipelineArtifactRow,
  PipelineLogRow,
  PipelinePluginRow,
  PipelineRepository,
  PipelineRow,
  PipelineRunRow,
  PipelineStepRow,
  PipelineStoreBuildRow,
  PipelineTriggerRow,
  PipelineVersionRow,
  RunnerRow,
  TeamSshKeyRow,
} from "./repositories/pipelines.js";
export type { ProjectRepository } from "./repositories/projects.js";
export type { ProviderConnectionRepository } from "./repositories/provider-connections.js";
export type { SessionRepository } from "./repositories/sessions.js";
export type { SettingsRepository } from "./repositories/settings.js";
export type { SnapshotRepository } from "./repositories/snapshots.js";
export type { TeamRepository } from "./repositories/teams.js";
export type { UserRepository } from "./repositories/users.js";
export type {
  ProjectVariableRow,
  ProjectVariableSummaryRow,
  VaultEntryRow,
  VaultEntrySummaryRow,
  VaultRepository,
  VaultServiceKeyRow,
  VersionRow,
} from "./repositories/vault.js";
export type { VideoJobRow, VideoReferenceRow } from "./repositories/videos.js";
export * from "./schema/index.js";
export { resolveSetting, type SettingsReader } from "./settings-resolver.js";

export interface Store extends DatabaseHandle {
  videos: ReturnType<typeof videoRepository>;
  images: ReturnType<typeof imageRepository>;
  users: ReturnType<typeof userRepository>;
  teams: ReturnType<typeof teamRepository>;
  authSessions: ReturnType<typeof authSessionRepository>;
  emailLinks: ReturnType<typeof emailLinkRepository>;
  oidcIdentities: ReturnType<typeof oidcIdentityRepository>;
  projects: ReturnType<typeof projectRepository>;
  sessions: ReturnType<typeof sessionRepository>;
  messages: ReturnType<typeof messageRepository>;
  snapshots: ReturnType<typeof snapshotRepository>;
  settings: ReturnType<typeof settingsRepository>;
  auditLog: ReturnType<typeof auditLogRepository>;
  providerConnections: ReturnType<typeof providerConnectionRepository>;
  vault: ReturnType<typeof vaultRepository>;
  pipelines: ReturnType<typeof pipelineRepository>;
  deploy: ReturnType<typeof deployRepository>;
  agents: ReturnType<typeof agentRepository>;
  ops: ReturnType<typeof opsRepository>;
  adminKeys: ReturnType<typeof adminKeyRepository>;
  productEvents: ReturnType<typeof productEventRepository>;
  errors: ReturnType<typeof errorRepository>;
  outbox: ReturnType<typeof outboxRepository>;
  messagesToPeople: ReturnType<typeof messagesToPeopleRepository>;
  oauthApps: ReturnType<typeof oauthAppRepository>;
}

/**
 * The application's entire persistence surface. Handing services a `Store`
 * rather than a Drizzle client keeps SQL in this package, where the dialect
 * difference is already handled.
 */
export function createStore(url: string): Store {
  const handle = createDatabase(url);
  return {
    ...handle,
    images: imageRepository(handle.db),
    videos: videoRepository(handle.db),
    users: userRepository(handle.db),
    teams: teamRepository(handle.db),
    authSessions: authSessionRepository(handle.db),
    emailLinks: emailLinkRepository(handle.db),
    oidcIdentities: oidcIdentityRepository(handle.db),
    projects: projectRepository(handle.db),
    sessions: sessionRepository(handle.db),
    messages: messageRepository(handle.db),
    snapshots: snapshotRepository(handle.db),
    settings: settingsRepository(handle.db),
    auditLog: auditLogRepository(handle.db),
    providerConnections: providerConnectionRepository(handle.db),
    vault: vaultRepository(handle.db),
    pipelines: pipelineRepository(handle.db),
    deploy: deployRepository(handle.db),
    agents: agentRepository(handle.db),
    ops: opsRepository(handle.db),
    adminKeys: adminKeyRepository(handle.db),
    productEvents: productEventRepository(handle.db),
    errors: errorRepository(handle.db),
    outbox: outboxRepository(handle.db),
    messagesToPeople: messagesToPeopleRepository(handle.db),
    oauthApps: oauthAppRepository(handle.db),
  };
}

export type { AdminIdempotencyRow, AdminKeyRow } from "./repositories/admin-keys.js";
export type {
  AgentOauthClientRow,
  AgentOauthGrantRow,
  AgentProposalRow,
  AgentReferenceRow,
  AgentRow,
} from "./repositories/agents.js";
export type { DeployAppRow, DeployEnvironmentRow, DeploymentRow } from "./repositories/deploy.js";
export type { ErrorGroupRow } from "./repositories/errors.js";
export type { AnnouncementRow, UserNotificationRow } from "./repositories/messages-to-people.js";
export type {
  OauthAppAuthorizationRow,
  OauthAppDeliveryRow,
  OauthAppRow,
  OauthAppTokenRow,
} from "./repositories/oauth-apps.js";
export type { OutboxEventRow } from "./repositories/outbox.js";
export type { DailyCount } from "./repositories/product-events.js";
