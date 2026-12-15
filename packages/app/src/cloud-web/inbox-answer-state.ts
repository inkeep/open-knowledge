import type { InvitationForYou } from '@/lib/invitations-for-you';
import type { ProseMessage } from '@/lib/named-message';

export type InboxAnswerAction = 'join' | 'decline';

export type InboxAnswer =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'answering';
      readonly invitationId: string;
      readonly action: InboxAnswerAction;
      readonly shown: readonly InvitationForYou[];
    }
  | { readonly kind: 'failed'; readonly message: ProseMessage };

export type InboxAnswerEvent =
  | {
      readonly kind: 'started';
      readonly invitationId: string;
      readonly action: InboxAnswerAction;
      readonly shown: readonly InvitationForYou[];
    }
  | { readonly kind: 'answered' }
  | { readonly kind: 'failed'; readonly message: ProseMessage | null };

export const IDLE_INBOX_ANSWER: InboxAnswer = { kind: 'idle' };

export function transitionInboxAnswer(answer: InboxAnswer, event: InboxAnswerEvent): InboxAnswer {
  switch (event.kind) {
    case 'started':
      return {
        kind: 'answering',
        invitationId: event.invitationId,
        action: event.action,
        shown: event.shown,
      };
    case 'answered':
      return answer.kind === 'answering' ? IDLE_INBOX_ANSWER : answer;
    case 'failed':
      if (answer.kind !== 'answering') return answer;
      return event.message === null
        ? IDLE_INBOX_ANSWER
        : { kind: 'failed', message: event.message };
    default:
      return assertNeverInboxAnswerEvent(event);
  }
}

export function inboxAnswerFailure(answer: InboxAnswer): ProseMessage | null {
  return answer.kind === 'failed' ? answer.message : null;
}

export function shownInvitations(
  answer: InboxAnswer,
  listed: readonly InvitationForYou[],
): readonly InvitationForYou[] {
  return answer.kind === 'answering' ? answer.shown : listed;
}

export function answeringInvitation(
  answer: InboxAnswer,
): { readonly invitationId: string; readonly action: InboxAnswerAction } | null {
  return answer.kind === 'answering' ? answer : null;
}

function assertNeverInboxAnswerEvent(event: never): never {
  throw new Error(`Unhandled inbox answer event: ${JSON.stringify(event)}`);
}
