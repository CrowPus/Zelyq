import { IntegrationsGallery } from "./IntegrationsGallery";

/**
 * Team settings → Integrations: outside services the team brings its own account for, shown
 * as a gallery (logo, what it is for, connected or not); each opens its own panel.
 */
export function TeamIntegrations({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  return <IntegrationsGallery teamId={teamId} canManage={canManage} />;
}
