import type { OAuthAppEvent, OAuthAppScope } from "@zelyq/core";
import { t } from "./i18n";

/** What each scope lets an outside tool do, as people read it. */
export const SCOPE_WORDS: Record<OAuthAppScope, string> = {
  profile: t("See your name and email address, and the team you choose"),
  "apps:read": t("See the team’s apps"),
  "apps:write": t("Create apps in the team"),
  "pipelines:read": t("See the team’s pipelines, their runs and run logs"),
  "pipelines:run": t("Start and cancel pipeline runs"),
  "deployments:read": t("See the team’s environments, deploys and how deployed apps are doing"),
  "deployments:write": t("Restart, stop and start deployed apps"),
};

/** Short names for the chips on a connection. */
export const SCOPE_SHORT: Record<OAuthAppScope, string> = {
  profile: t("Profile"),
  "apps:read": t("See apps"),
  "apps:write": t("Create apps"),
  "pipelines:read": t("See pipelines"),
  "pipelines:run": t("Run pipelines"),
  "deployments:read": t("See deployments"),
  "deployments:write": t("Manage deployed apps"),
};

export const EVENT_WORDS: Record<OAuthAppEvent, string> = {
  "app.created": t("An app was created"),
  "app.deleted": t("An app was deleted"),
  "pipeline_run.finished": t("A pipeline run finished"),
  "deployment.finished": t("A deploy finished"),
};
