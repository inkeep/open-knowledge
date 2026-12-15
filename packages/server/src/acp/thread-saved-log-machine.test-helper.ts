import type {
  ThreadSavedLogEvent,
  ThreadSavedLogEventKind,
  ThreadSavedLogFailure,
  ThreadSavedLogState,
  ThreadSavedLogStateKind,
} from './thread-saved-log-machine.ts';

export const earlierFailure: ThreadSavedLogFailure = { reason: 'not-writable', since: 1_000 };
export const diskFull: ThreadSavedLogFailure = { reason: 'disk-full', since: 2_000 };

export const STATES: Record<ThreadSavedLogStateKind, ThreadSavedLogState> = {
  open: { kind: 'open' },
  broken: { kind: 'broken', failure: earlierFailure },
  deleting: { kind: 'deleting' },
  deleted: { kind: 'deleted' },
  'delete-failed': { kind: 'delete-failed' },
};

export const EVENTS: Record<ThreadSavedLogEventKind, ThreadSavedLogEvent> = {
  append: { kind: 'append' },
  'write-meta': { kind: 'write-meta' },
  'append-failed': { kind: 'append-failed', failure: diskFull },
  delete: { kind: 'delete' },
  removed: { kind: 'removed' },
  'remove-failed': { kind: 'remove-failed' },
};
