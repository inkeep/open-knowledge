export type OutstandingPushState =
  | { readonly kind: 'none' }
  | { readonly kind: 'pending'; readonly content: string; readonly settledSeq?: number }
  | { readonly kind: 'rebased'; readonly content: string }
  | { readonly kind: 'unidentified' }
  | { readonly kind: 'landed' };

export type OutstandingPushStateKind = OutstandingPushState['kind'];

export type OutstandingPushEvent =
  | { readonly kind: 'pushed'; readonly content: string }
  | { readonly kind: 'landing-pushed' }
  | { readonly kind: 'recovered'; readonly content: string }
  | { readonly kind: 'recovered-unidentified' }
  | { readonly kind: 'included' }
  | { readonly kind: 'excluded' }
  | { readonly kind: 'replica-read'; readonly content: string }
  | { readonly kind: 'accepted' }
  | { readonly kind: 'baseline-settled'; readonly seq: number }
  | { readonly kind: 'acked' }
  | { readonly kind: 'dropped' };

export type OutstandingPushEventKind = OutstandingPushEvent['kind'];

export type OutstandingPushStep =
  | { readonly kind: 'move'; readonly to: OutstandingPushStateKind }
  | { readonly kind: 'stay' };

const stay: OutstandingPushStep = { kind: 'stay' };
const move = (to: OutstandingPushStateKind): OutstandingPushStep => ({ kind: 'move', to });

const ended = move('none');

export const OUTSTANDING_PUSH_TRANSITIONS: Readonly<
  Record<OutstandingPushEventKind, Readonly<Record<OutstandingPushStateKind, OutstandingPushStep>>>
> = {
  pushed: {
    none: move('pending'),
    pending: move('pending'),
    rebased: move('pending'),
    unidentified: move('pending'),
    landed: move('pending'),
  },
  'landing-pushed': {
    none: move('unidentified'),
    pending: stay,
    rebased: stay,
    unidentified: stay,
    landed: stay,
  },
  recovered: {
    none: move('pending'),
    pending: stay,
    rebased: stay,
    unidentified: stay,
    landed: stay,
  },
  'recovered-unidentified': {
    none: move('unidentified'),
    pending: stay,
    rebased: stay,
    unidentified: stay,
    landed: stay,
  },
  included: {
    none: stay,
    pending: move('landed'),
    rebased: stay,
    unidentified: stay,
    landed: stay,
  },
  excluded: {
    none: stay,
    pending: move('rebased'),
    rebased: stay,
    unidentified: stay,
    landed: stay,
  },
  'replica-read': {
    none: stay,
    pending: move('pending'),
    rebased: stay,
    unidentified: stay,
    landed: stay,
  },
  accepted: {
    none: stay,
    pending: move('landed'),
    rebased: move('landed'),
    unidentified: move('landed'),
    landed: stay,
  },
  'baseline-settled': {
    none: stay,
    pending: move('pending'),
    rebased: stay,
    unidentified: stay,
    landed: stay,
  },
  acked: {
    none: stay,
    pending: ended,
    rebased: ended,
    unidentified: ended,
    landed: ended,
  },
  dropped: {
    none: stay,
    pending: ended,
    rebased: ended,
    unidentified: ended,
    landed: ended,
  },
};

export const OUTSTANDING_PUSH_NONE: OutstandingPushState = Object.freeze({ kind: 'none' });

function enter(state: OutstandingPushState, event: OutstandingPushEvent): OutstandingPushState {
  switch (event.kind) {
    case 'pushed':
    case 'recovered':
    case 'replica-read':
      return { kind: 'pending', content: event.content };
    case 'landing-pushed':
    case 'recovered-unidentified':
      return { kind: 'unidentified' };
    case 'excluded':
      return state.kind === 'pending' ? { kind: 'rebased', content: state.content } : state;
    case 'baseline-settled':
      return state.kind === 'pending'
        ? { kind: 'pending', content: state.content, settledSeq: event.seq }
        : state;
    case 'included':
    case 'accepted':
      return { kind: 'landed' };
    case 'acked':
    case 'dropped':
      return OUTSTANDING_PUSH_NONE;
  }
}

export function stepOutstandingPush(
  state: OutstandingPushState,
  event: OutstandingPushEvent,
): { readonly step: OutstandingPushStep; readonly next: OutstandingPushState } {
  const step = OUTSTANDING_PUSH_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}
