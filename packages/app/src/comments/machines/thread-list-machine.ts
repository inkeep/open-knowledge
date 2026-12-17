import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import type { CommentsFailure } from '../v1-client';

interface Listed {
  readonly threads: readonly CommentThread[];
  readonly failure: CommentsFailure | null;
}

interface Cached {
  readonly threads: readonly CommentThread[];
}

export type ThreadListState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'loading-restarted' }
  | { readonly kind: 'loading-trailed' }
  | { readonly kind: 'ready'; readonly threads: readonly CommentThread[] }
  | ({ readonly kind: 'refreshing' } & Listed)
  | ({ readonly kind: 'refreshing-restarted' } & Listed)
  | ({ readonly kind: 'refreshing-trailed' } & Listed)
  | {
      readonly kind: 'failed';
      readonly threads: readonly CommentThread[];
      readonly failure: CommentsFailure;
    }
  | ({ readonly kind: 'cached' } & Cached)
  | ({ readonly kind: 'cached-restarted' } & Cached)
  | ({ readonly kind: 'cached-trailed' } & Cached);

export type ThreadListStateKind = ThreadListState['kind'];

export type ThreadListEvent =
  | { readonly kind: 'load' }
  | { readonly kind: 'refresh' }
  | { readonly kind: 'read-succeeded'; readonly threads: readonly CommentThread[] }
  | { readonly kind: 'read-failed'; readonly failure: CommentsFailure }
  | { readonly kind: 'read-superseded' }
  | { readonly kind: 'reset' }
  | { readonly kind: 'restore'; readonly threads: readonly CommentThread[] }
  | { readonly kind: 'read-paged'; readonly threads: readonly CommentThread[] };

export type ThreadListEventKind = ThreadListEvent['kind'];

export type ThreadListRead = 'begin' | 'keep' | 'end';

export type ThreadListRefusal = 'no-read-in-flight' | 'superseded-read';

export type ThreadListStep =
  | { readonly kind: 'move'; readonly to: ThreadListStateKind; readonly read: ThreadListRead }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: ThreadListRefusal };

type Family = 'loading' | 'refreshing' | 'cached';
type Lap = 'first' | 'restarted' | 'trailed';

const stay: ThreadListStep = { kind: 'stay' };
const move = (to: ThreadListStateKind, read: ThreadListRead): ThreadListStep => ({
  kind: 'move',
  to,
  read,
});
const noReadInFlight: ThreadListStep = { kind: 'refuse', refusal: 'no-read-in-flight' };
const superseded: ThreadListStep = { kind: 'refuse', refusal: 'superseded-read' };

function reading(cell: (family: Family, lap: Lap) => ThreadListStep) {
  return {
    loading: cell('loading', 'first'),
    'loading-restarted': cell('loading', 'restarted'),
    'loading-trailed': cell('loading', 'trailed'),
    refreshing: cell('refreshing', 'first'),
    'refreshing-restarted': cell('refreshing', 'restarted'),
    'refreshing-trailed': cell('refreshing', 'trailed'),
    cached: cell('cached', 'first'),
    'cached-restarted': cell('cached', 'restarted'),
    'cached-trailed': cell('cached', 'trailed'),
  } satisfies Partial<Record<ThreadListStateKind, ThreadListStep>>;
}

const restartOrTrail = (family: Family, lap: Lap): ThreadListStep => {
  if (lap === 'first') return move(`${family}-restarted`, 'begin');
  return lap === 'restarted' ? move(`${family}-trailed`, 'keep') : stay;
};

const answer = (settled: 'ready' | 'failed') => (_family: Family, lap: Lap) =>
  lap === 'trailed' ? move('refreshing', 'begin') : move(settled, 'end');

const showWhileFirstRead = {
  idle: stay,
  ...reading((family, lap) =>
    family === 'refreshing' ? stay : move(lap === 'first' ? 'cached' : `cached-${lap}`, 'keep'),
  ),
  ready: stay,
  failed: stay,
} satisfies Record<ThreadListStateKind, ThreadListStep>;

export const THREAD_LIST_TRANSITIONS: Readonly<
  Record<ThreadListEventKind, Readonly<Record<ThreadListStateKind, ThreadListStep>>>
> = {
  load: { idle: move('loading', 'begin'), ...reading(() => stay), ready: stay, failed: stay },
  refresh: {
    idle: move('loading', 'begin'),
    ...reading(restartOrTrail),
    ready: move('refreshing', 'begin'),
    failed: move('refreshing', 'begin'),
  },
  'read-succeeded': {
    idle: noReadInFlight,
    ...reading(answer('ready')),
    ready: noReadInFlight,
    failed: noReadInFlight,
  },
  'read-failed': {
    idle: noReadInFlight,
    ...reading(answer('failed')),
    ready: noReadInFlight,
    failed: noReadInFlight,
  },
  'read-superseded': {
    idle: superseded,
    ...reading(() => superseded),
    ready: superseded,
    failed: superseded,
  },
  reset: {
    idle: stay,
    ...reading(() => move('idle', 'end')),
    ready: move('idle', 'end'),
    failed: move('idle', 'end'),
  },
  restore: showWhileFirstRead,
  'read-paged': showWhileFirstRead,
};

export const THREAD_LIST_IDLE: ThreadListState = Object.freeze({ kind: 'idle' });

const NO_THREADS: readonly CommentThread[] = Object.freeze([]);

function listed(state: ThreadListState): Listed {
  switch (state.kind) {
    case 'idle':
    case 'loading':
    case 'loading-restarted':
    case 'loading-trailed':
      return { threads: NO_THREADS, failure: null };
    case 'ready':
    case 'cached':
    case 'cached-restarted':
    case 'cached-trailed':
      return { threads: state.threads, failure: null };
    case 'refreshing':
    case 'refreshing-restarted':
    case 'refreshing-trailed':
    case 'failed':
      return { threads: state.threads, failure: state.failure };
  }
}

function threadsFromReads(state: ThreadListState): readonly CommentThread[] {
  switch (state.kind) {
    case 'cached':
    case 'cached-restarted':
    case 'cached-trailed':
      return NO_THREADS;
    default:
      return listed(state).threads;
  }
}

function shownWhileFirstRead(state: ThreadListState): readonly CommentThread[] {
  switch (state.kind) {
    case 'cached':
    case 'cached-restarted':
    case 'cached-trailed':
      return state.threads;
    default:
      return NO_THREADS;
  }
}

function joined(
  winning: readonly CommentThread[],
  other: readonly CommentThread[],
): readonly CommentThread[] {
  const ids = new Set(winning.map((thread) => thread.id));
  const added = other.filter((thread) => !ids.has(thread.id));
  return added.length === 0 ? winning : [...winning, ...added];
}

function answered(state: ThreadListState, event: ThreadListEvent): Listed {
  switch (event.kind) {
    case 'read-succeeded':
      return { threads: event.threads, failure: null };
    case 'restore':
      return { threads: joined(shownWhileFirstRead(state), event.threads), failure: null };
    case 'read-paged':
      return { threads: joined(event.threads, shownWhileFirstRead(state)), failure: null };
    case 'read-failed':
      return { threads: threadsFromReads(state), failure: event.failure };
    case 'load':
    case 'refresh':
    case 'read-superseded':
    case 'reset':
      return listed(state);
  }
}

function enter(
  state: ThreadListState,
  event: ThreadListEvent,
  to: ThreadListStateKind,
): ThreadListState {
  const { threads, failure } = answered(state, event);
  switch (to) {
    case 'idle':
    case 'loading':
    case 'loading-restarted':
    case 'loading-trailed':
      return { kind: to };
    case 'ready':
      return { kind: 'ready', threads };
    case 'refreshing':
    case 'refreshing-restarted':
    case 'refreshing-trailed':
      return { kind: to, threads, failure };
    case 'failed':
      if (failure === null) throw new Error(`a thread list cannot fail on ${event.kind}`);
      return { kind: 'failed', threads, failure };
    case 'cached':
    case 'cached-restarted':
    case 'cached-trailed':
      return { kind: to, threads };
  }
}

export function stepThreadList(
  state: ThreadListState,
  event: ThreadListEvent,
): { readonly step: ThreadListStep; readonly next: ThreadListState } {
  const step = THREAD_LIST_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event, step.to) : state };
}
