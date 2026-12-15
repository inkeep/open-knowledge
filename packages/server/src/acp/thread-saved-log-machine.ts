import type { ThreadSavedLogFailureReason } from '@inkeep/openknowledge-core/acp/thread-protocol';

export interface ThreadSavedLogFailure {
  readonly reason: ThreadSavedLogFailureReason;
  readonly since: number;
}

export type ThreadSavedLogState =
  | { readonly kind: 'open' }
  | { readonly kind: 'broken'; readonly failure: ThreadSavedLogFailure }
  | { readonly kind: 'deleting' }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'delete-failed' };

export type ThreadSavedLogStateKind = ThreadSavedLogState['kind'];

export type ThreadSavedLogEvent =
  | { readonly kind: 'append' }
  | { readonly kind: 'write-meta' }
  | { readonly kind: 'append-failed'; readonly failure: ThreadSavedLogFailure }
  | { readonly kind: 'delete' }
  | { readonly kind: 'removed' }
  | { readonly kind: 'remove-failed' };

export type ThreadSavedLogEventKind = ThreadSavedLogEvent['kind'];

export type ThreadSavedLogRefusal =
  | 'log-broken'
  | 'deleting'
  | 'deleted'
  | 'delete-failed'
  | 'not-deleting';

export type ThreadSavedLogStep =
  | { readonly kind: 'move'; readonly to: ThreadSavedLogStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: ThreadSavedLogRefusal };

const stay: ThreadSavedLogStep = { kind: 'stay' };
const move = (to: ThreadSavedLogStateKind): ThreadSavedLogStep => ({ kind: 'move', to });
const refuse = (refusal: ThreadSavedLogRefusal): ThreadSavedLogStep => ({
  kind: 'refuse',
  refusal,
});
const logBroken = refuse('log-broken');
const deleting = refuse('deleting');
const deleted = refuse('deleted');
const deleteFailed = refuse('delete-failed');
const notDeleting = refuse('not-deleting');

export const THREAD_SAVED_LOG_TRANSITIONS: Readonly<
  Record<ThreadSavedLogEventKind, Readonly<Record<ThreadSavedLogStateKind, ThreadSavedLogStep>>>
> = {
  append: {
    open: stay,
    broken: logBroken,
    deleting,
    deleted,
    'delete-failed': deleteFailed,
  },
  'write-meta': {
    open: stay,
    broken: stay,
    deleting,
    deleted,
    'delete-failed': deleteFailed,
  },
  'append-failed': {
    open: move('broken'),
    broken: stay,
    deleting: stay,
    deleted: stay,
    'delete-failed': stay,
  },
  delete: {
    open: move('deleting'),
    broken: move('deleting'),
    deleting: stay,
    deleted: stay,
    'delete-failed': move('deleting'),
  },
  removed: {
    open: notDeleting,
    broken: notDeleting,
    deleting: move('deleted'),
    deleted: notDeleting,
    'delete-failed': notDeleting,
  },
  'remove-failed': {
    open: notDeleting,
    broken: notDeleting,
    deleting: move('delete-failed'),
    deleted: notDeleting,
    'delete-failed': notDeleting,
  },
};

export const THREAD_SAVED_LOG_OPEN: ThreadSavedLogState = Object.freeze({ kind: 'open' });

function enter(state: ThreadSavedLogState, event: ThreadSavedLogEvent): ThreadSavedLogState {
  switch (event.kind) {
    case 'append-failed':
      return { kind: 'broken', failure: event.failure };
    case 'delete':
      return { kind: 'deleting' };
    case 'removed':
      return { kind: 'deleted' };
    case 'remove-failed':
      return { kind: 'delete-failed' };
    case 'append':
    case 'write-meta':
      return state;
  }
}

export function stepThreadSavedLog(
  state: ThreadSavedLogState,
  event: ThreadSavedLogEvent,
): { readonly step: ThreadSavedLogStep; readonly next: ThreadSavedLogState } {
  const step = THREAD_SAVED_LOG_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}
