export type ComposerRefusal =
  | 'selection-changed'
  | 'unserializable'
  | 'conflict'
  | 'not-saved'
  | 'edit-in-flight';

export type ComposerState =
  | { readonly kind: 'composing' }
  | { readonly kind: 'checking'; readonly revision: number }
  | { readonly kind: 'queueing'; readonly revision: number }
  | { readonly kind: 'queued'; readonly revision: number }
  | { readonly kind: 'refused'; readonly reason: ComposerRefusal };

export type ComposerStateKind = ComposerState['kind'];

export type ComposerEvent =
  | { readonly kind: 'check'; readonly revision: number }
  | { readonly kind: 'submit'; readonly revision: number }
  | { readonly kind: 'checked' }
  | { readonly kind: 'enqueued' }
  | { readonly kind: 'refused'; readonly reason: ComposerRefusal }
  | { readonly kind: 'kept' }
  | { readonly kind: 'dismissed' };

export type ComposerEventKind = ComposerEvent['kind'];

export type ComposerStepRefusal = 'in-flight' | 'already-queued' | 'not-checking' | 'not-in-flight';

export type ComposerStep =
  | { readonly kind: 'move'; readonly to: ComposerStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: ComposerStepRefusal };

const stay: ComposerStep = { kind: 'stay' };
const move = (to: ComposerStateKind): ComposerStep => ({ kind: 'move', to });
const refuse = (refusal: ComposerStepRefusal): ComposerStep => ({ kind: 'refuse', refusal });
const inFlight = refuse('in-flight');
const alreadyQueued = refuse('already-queued');
const notChecking = refuse('not-checking');
const notInFlight = refuse('not-in-flight');

export const COMPOSER_TRANSITIONS: Readonly<
  Record<ComposerEventKind, Readonly<Record<ComposerStateKind, ComposerStep>>>
> = {
  check: {
    composing: move('checking'),
    checking: inFlight,
    queueing: inFlight,
    queued: alreadyQueued,
    refused: move('checking'),
  },
  submit: {
    composing: move('queueing'),
    checking: inFlight,
    queueing: inFlight,
    queued: alreadyQueued,
    refused: move('queueing'),
  },
  checked: {
    composing: notChecking,
    checking: move('queueing'),
    queueing: notChecking,
    queued: notChecking,
    refused: notChecking,
  },
  enqueued: {
    composing: notInFlight,
    checking: notInFlight,
    queueing: move('queued'),
    queued: notInFlight,
    refused: notInFlight,
  },
  refused: {
    composing: notInFlight,
    checking: move('refused'),
    queueing: move('refused'),
    queued: notInFlight,
    refused: notInFlight,
  },
  kept: {
    composing: notInFlight,
    checking: move('composing'),
    queueing: move('composing'),
    queued: notInFlight,
    refused: notInFlight,
  },
  dismissed: {
    composing: stay,
    checking: stay,
    queueing: stay,
    queued: stay,
    refused: move('composing'),
  },
};

export const COMPOSING: ComposerState = Object.freeze({ kind: 'composing' });

function revisionOf(state: ComposerState, event: ComposerEvent): number {
  if (event.kind === 'check' || event.kind === 'submit') return event.revision;
  return state.kind === 'checking' || state.kind === 'queueing' || state.kind === 'queued'
    ? state.revision
    : 0;
}

function enter(state: ComposerState, event: ComposerEvent, to: ComposerStateKind): ComposerState {
  switch (to) {
    case 'composing':
      return COMPOSING;
    case 'checking':
    case 'queueing':
    case 'queued':
      return { kind: to, revision: revisionOf(state, event) };
    case 'refused':
      if (event.kind !== 'refused')
        throw new Error(`a composer cannot be refused on ${event.kind}`);
      return { kind: 'refused', reason: event.reason };
  }
}

export function currentComposerState(state: ComposerState, revision: number): ComposerState {
  return state.kind === 'queued' && state.revision !== revision ? COMPOSING : state;
}

export function stepComposer(
  state: ComposerState,
  event: ComposerEvent,
): { readonly step: ComposerStep; readonly next: ComposerState } {
  const step = COMPOSER_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event, step.to) : state };
}

export function composerInFlight(state: ComposerState): boolean {
  return state.kind === 'checking' || state.kind === 'queueing';
}

export type ComposerStateLabel =
  | Exclude<ComposerStateKind, 'refused'>
  | `refused:${ComposerRefusal}`;

export function composerStateLabel(state: ComposerState): ComposerStateLabel {
  return state.kind === 'refused' ? `refused:${state.reason}` : state.kind;
}
