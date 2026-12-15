import {
  stepTransitionTable,
  type TransitionOutcome,
  type TransitionStep,
  type TransitionTable,
} from '../transition-table.ts';

export type SyncRunState =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'running' }
  | { readonly kind: 'stopping'; readonly folders: Promise<void> }
  | { readonly kind: 'closing'; readonly folders: Promise<void> }
  | { readonly kind: 'closed' };

export type SyncRunKind = SyncRunState['kind'];

export type SyncRunEvent =
  | { readonly kind: 'start' }
  | { readonly kind: 'stop-started'; readonly folders: Promise<void> }
  | { readonly kind: 'stop-settled'; readonly folders: Promise<void> }
  | { readonly kind: 'close-started'; readonly folders: Promise<void> }
  | { readonly kind: 'close-refused'; readonly folders: Promise<void> }
  | { readonly kind: 'close-cancelled'; readonly folders: Promise<void> }
  | { readonly kind: 'disposed' };

export type SyncRunEventKind = SyncRunEvent['kind'];

export type SyncRunRefusal = 'already-closing' | 'closed' | 'stale-stop' | 'stale-close';

export type SyncRunStep = TransitionStep<SyncRunState, SyncRunRefusal, never>;

export const SYNC_STOPPED: SyncRunState = Object.freeze({ kind: 'stopped' });
const SYNC_RUNNING: SyncRunState = Object.freeze({ kind: 'running' });
const SYNC_CLOSED: SyncRunState = Object.freeze({ kind: 'closed' });

type SyncRunOutcome = TransitionOutcome<SyncRunState, SyncRunRefusal, never>;

type StateOf<K extends SyncRunKind> = Extract<SyncRunState, { readonly kind: K }>;
type EventOf<K extends SyncRunEventKind> = Extract<SyncRunEvent, { readonly kind: K }>;

const stay: SyncRunStep = { kind: 'stay' };
const to = (next: SyncRunState): SyncRunStep => ({ kind: 'move', next, effects: [] });
const stopped = (state: StateOf<'stopping'>, event: EventOf<'stop-settled'>): SyncRunStep =>
  event.folders === state.folders ? to(SYNC_STOPPED) : { kind: 'refuse', refusal: 'stale-stop' };
const reopened = (
  state: StateOf<'closing'>,
  event: EventOf<'close-refused' | 'close-cancelled'>,
): SyncRunStep =>
  event.folders === state.folders ? to(SYNC_STOPPED) : { kind: 'refuse', refusal: 'stale-close' };
const closing = (_state: SyncRunState, event: EventOf<'close-started'>): SyncRunStep =>
  to({ kind: 'closing', folders: event.folders });
const disposed = () => to(SYNC_CLOSED);

export const SYNC_RUN_TRANSITIONS: TransitionTable<SyncRunState, SyncRunEvent, SyncRunRefusal> = {
  start: {
    stopped: () => to(SYNC_RUNNING),
    running: stay,
    stopping: stay,
    closing: stay,
    closed: stay,
  },
  'stop-started': {
    stopped: stay,
    running: (_state, event) => to({ kind: 'stopping', folders: event.folders }),
    stopping: stay,
    closing: stay,
    closed: stay,
  },
  'stop-settled': {
    stopped: stay,
    running: stay,
    stopping: stopped,
    closing: stay,
    closed: stay,
  },
  'close-started': {
    stopped: closing,
    running: closing,
    stopping: closing,
    closing: { kind: 'refuse', refusal: 'already-closing' },
    closed: { kind: 'refuse', refusal: 'closed' },
  },
  'close-refused': {
    stopped: stay,
    running: stay,
    stopping: stay,
    closing: reopened,
    closed: stay,
  },
  'close-cancelled': {
    stopped: stay,
    running: stay,
    stopping: stay,
    closing: reopened,
    closed: stay,
  },
  disposed: {
    stopped: disposed,
    running: disposed,
    stopping: disposed,
    closing: disposed,
    closed: stay,
  },
};

export function stepSyncRun(state: SyncRunState, event: SyncRunEvent): SyncRunOutcome {
  return stepTransitionTable(SYNC_RUN_TRANSITIONS, state, event);
}
