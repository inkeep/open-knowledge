import type { ThreadEvent, ThreadStatus } from './thread-protocol.ts';

export const FIRST_MESSAGE_DROPPING_STATUSES: ReadonlySet<ThreadStatus> = new Set([
  'exited',
  'error',
  'auth_required',
]);

export type FirstMessageFate = 'pending' | 'sent' | 'unsent';

export interface FirstMessageState {
  readonly fate: FirstMessageFate;
  readonly seq: number | null;
}

export const FIRST_MESSAGE_UNSEEN: FirstMessageState = { fate: 'pending', seq: null };

export function nextFirstMessageState(
  state: FirstMessageState,
  event: ThreadEvent,
  seq: number,
): FirstMessageState {
  if (event.kind === 'user_message' && event.beforeReady === true) return { fate: 'pending', seq };
  if (state.fate !== 'pending') return state;
  switch (event.kind) {
    case 'user_message':
      return { fate: 'sent', seq: state.seq ?? seq };
    case 'turn_started':
      return state.seq === null ? state : { fate: 'sent', seq: state.seq };
    case 'status':
      return FIRST_MESSAGE_DROPPING_STATUSES.has(event.status)
        ? { fate: 'unsent', seq: state.seq }
        : state;
    default:
      return state;
  }
}

export function firstMessageWaiting(state: FirstMessageState): state is FirstMessageState & {
  readonly fate: 'pending';
  readonly seq: number;
} {
  return state.fate === 'pending' && state.seq !== null;
}

export interface SettledFirstMessage {
  readonly fate: 'sent' | 'unsent';
  readonly seq: number;
}

export function firstMessageSettledBy(
  before: FirstMessageState,
  after: FirstMessageState,
): SettledFirstMessage | null {
  if (!firstMessageWaiting(before) || after.fate === 'pending' || after.seq !== before.seq)
    return null;
  return { fate: after.fate, seq: before.seq };
}

export function firstMessageState(events: Iterable<ThreadEvent>, firstSeq = 0): FirstMessageState {
  let state = FIRST_MESSAGE_UNSEEN;
  let seq = firstSeq;
  for (const event of events) {
    state = nextFirstMessageState(state, event, seq);
    seq += 1;
  }
  return state;
}
