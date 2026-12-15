import {
  isPublishing,
  type PublishAttempt,
  type PublishMode,
  publishRecoveryOf,
} from './publish-attempt-state';

export type LiveEdits = 'unknown' | 'pending' | 'current' | 'edited';

export type PublishPrimaryAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'publish'; readonly mode: PublishMode }
  | { readonly kind: 'publishing'; readonly mode: PublishMode }
  | { readonly kind: 'retry'; readonly mode: PublishMode }
  | { readonly kind: 'reload'; readonly mode: PublishMode };

export type UnpublishAction = 'none' | 'available' | 'blocked';

export interface PublishTabActions {
  readonly primary: PublishPrimaryAction;
  readonly unpublish: UnpublishAction;
}

const NO_PRIMARY: PublishPrimaryAction = { kind: 'none' };

function primaryOf(
  attempt: PublishAttempt,
  liveView: boolean,
  edits: LiveEdits,
): PublishPrimaryAction {
  const mode: PublishMode = liveView ? 'changes' : 'page';
  if (isPublishing(attempt)) return { kind: 'publishing', mode };
  if (attempt.kind === 'failed') {
    const recovery = publishRecoveryOf(attempt.failure);
    if (recovery === 'none') return NO_PRIMARY;
    return { kind: recovery, mode };
  }
  if (liveView && (edits === 'current' || edits === 'pending')) return NO_PRIMARY;
  return { kind: 'publish', mode };
}

export function publishTabActionsOf(input: {
  readonly attempt: PublishAttempt;
  readonly liveView: boolean;
  readonly edits: LiveEdits;
}): PublishTabActions {
  const { attempt, liveView, edits } = input;
  return {
    primary: primaryOf(attempt, liveView, edits),
    unpublish: !liveView ? 'none' : isPublishing(attempt) ? 'blocked' : 'available',
  };
}
