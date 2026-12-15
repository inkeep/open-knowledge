import type { ProseMessage } from '@/lib/named-message';
export type FileInvitationOpening =
  | { readonly kind: 'idle' }
  | { readonly kind: 'opening'; readonly invitationId: string }
  | { readonly kind: 'failed'; readonly message: ProseMessage };

export type FileInvitationOpeningEvent =
  | { readonly kind: 'started'; readonly invitationId: string }
  | { readonly kind: 'opened' }
  | { readonly kind: 'failed'; readonly message: ProseMessage | null };

export const FILE_INVITATION_IDLE: FileInvitationOpening = { kind: 'idle' };

export function transitionFileInvitationOpening(
  opening: FileInvitationOpening,
  event: FileInvitationOpeningEvent,
): FileInvitationOpening {
  switch (event.kind) {
    case 'started':
      return opening.kind === 'opening'
        ? opening
        : { kind: 'opening', invitationId: event.invitationId };
    case 'opened':
      return FILE_INVITATION_IDLE;
    case 'failed':
      return event.message === null
        ? FILE_INVITATION_IDLE
        : { kind: 'failed', message: event.message };
    default:
      return assertNeverFileInvitationOpeningEvent(event);
  }
}

export function openingInvitationId(opening: FileInvitationOpening): string | null {
  return opening.kind === 'opening' ? opening.invitationId : null;
}

export function fileInvitationFailure(opening: FileInvitationOpening): ProseMessage | null {
  return opening.kind === 'failed' ? opening.message : null;
}

function assertNeverFileInvitationOpeningEvent(event: never): never {
  throw new Error(`Unhandled file invitation opening event: ${JSON.stringify(event)}`);
}
