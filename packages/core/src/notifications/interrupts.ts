import type { OpenEnum } from '../public-api/response-enum.ts';
import { isBrainSubjectKind, type NotificationEventName } from './registry.ts';

interface InterruptCandidate {
  readonly eventName: OpenEnum<NotificationEventName>;
  readonly subject: { readonly kind: string };
}

export function notificationInterrupts(event: InterruptCandidate): boolean {
  switch (event.eventName) {
    case 'comment_mention':
    case 'comment_reply':
    case 'document_shared':
      return true;
    case 'membership_added':
      return isBrainSubjectKind(event.subject.kind);
    default:
      return false;
  }
}
