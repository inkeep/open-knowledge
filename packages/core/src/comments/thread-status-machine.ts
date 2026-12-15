import type { CommentThreadStatus } from './v1-contract.ts';

export type ThreadStatusState = CommentThreadStatus;

export type ThreadStatusEvent = 'resolve' | 'reopen';

export type ThreadStatusStep =
  | { readonly kind: 'move'; readonly to: ThreadStatusState }
  | { readonly kind: 'stay' };

const stay: ThreadStatusStep = { kind: 'stay' };

export const THREAD_STATUS_TRANSITIONS: Readonly<
  Record<ThreadStatusEvent, Readonly<Record<ThreadStatusState, ThreadStatusStep>>>
> = {
  resolve: { open: { kind: 'move', to: 'resolved' }, resolved: stay },
  reopen: { open: stay, resolved: { kind: 'move', to: 'open' } },
};

export function stepThreadStatus(
  state: ThreadStatusState,
  event: ThreadStatusEvent,
): ThreadStatusStep {
  return THREAD_STATUS_TRANSITIONS[event][state];
}

export function threadStatusEventFor(status: ThreadStatusState): ThreadStatusEvent {
  return status === 'resolved' ? 'resolve' : 'reopen';
}
