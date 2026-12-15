import {
  knownNotificationSubject,
  workspacePathById,
  workspaceSettingsPathById,
} from '@inkeep/openknowledge-core/notifications-api';
export function notificationWorkspacePath(entry: {
  readonly subject: { readonly kind: string; readonly id: string } | null;
  readonly workspaceId: string;
}): string | null {
  const subject = entry.subject === null ? null : knownNotificationSubject(entry.subject);
  if (subject === null) return null;
  switch (subject.kind) {
    case 'workspace':
      return workspacePathById(subject.id);
    case 'invitation':
    case 'member':
      return workspaceSettingsPathById(entry.workspaceId, 'members');
    case 'comment_thread':
    case 'project':
    case 'brain':
    case 'document':
      return null;
    default:
      return subject.kind satisfies never;
  }
}
