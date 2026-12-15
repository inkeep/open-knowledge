export const LAUNCHER_VIEW_PARAM = 'view';
export const LAUNCHER_INBOX_VIEW = 'inbox';

export function notificationInboxPath(): string {
  return `/?${new URLSearchParams({ [LAUNCHER_VIEW_PARAM]: LAUNCHER_INBOX_VIEW })}`;
}

export function workspaceAppBillingPath(workspaceAlias: string): string {
  return `/${encodeURIComponent(workspaceAlias)}/~/settings/billing`;
}

export function workspacePathById(workspaceId: string): string {
  return `/~/workspaces/${encodeURIComponent(workspaceId)}`;
}

export type WorkspaceSettingsSection = 'members' | 'billing' | 'storage';

export function workspaceSettingsPathById(
  workspaceId: string,
  section: WorkspaceSettingsSection,
): string {
  return `${workspacePathById(workspaceId)}/settings/${section}`;
}

export function invitationPath(invitationId: string): string {
  return `/invitations/${encodeURIComponent(invitationId)}`;
}
