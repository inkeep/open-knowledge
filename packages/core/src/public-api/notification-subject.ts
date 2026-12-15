import type { NotificationSubject } from '../notifications/ids.ts';
import type { NotificationItem } from './schemas.ts';

export function notificationSubject({ subject }: NotificationItem): NotificationSubject | null {
  switch (subject.kind) {
    case 'comment_thread':
      return { kind: subject.kind, id: subject.threadId };
    case 'document':
      return { kind: subject.kind, id: subject.documentId };
    case 'brain':
      return { kind: subject.kind, id: subject.brainId };
    case 'workspace':
      return { kind: subject.kind, id: subject.workspaceId };
    case 'invitation':
      return { kind: subject.kind, id: subject.invitationId };
    case 'member':
      return { kind: subject.kind, id: subject.userId };
    case 'unknown':
      return null;
    default:
      subject satisfies never;
      return null;
  }
}
