export type CardActionKind =
  | 'resolve'
  | 'reopen'
  | 'delete-thread'
  | 'delete-message'
  | 'reattach'
  | 'retry-agent';

export type CardActionState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'applying'; readonly action: CardActionKind }
  | { readonly kind: 'confirming'; readonly action: CardActionKind };

export type CardActionStateKind = CardActionState['kind'];

export type CardActionEvent =
  | { readonly kind: 'started'; readonly action: CardActionKind }
  | { readonly kind: 'applied' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'listed' };

export type CardActionEventKind = CardActionEvent['kind'];

export type CardActionRefusal = 'busy' | 'not-applying' | 'not-confirming';

export type CardActionStep =
  | { readonly kind: 'move'; readonly to: CardActionStateKind }
  | { readonly kind: 'refuse'; readonly refusal: CardActionRefusal };

const move = (to: CardActionStateKind): CardActionStep => ({ kind: 'move', to });
const busy: CardActionStep = { kind: 'refuse', refusal: 'busy' };
const notApplying: CardActionStep = { kind: 'refuse', refusal: 'not-applying' };
const notConfirming: CardActionStep = { kind: 'refuse', refusal: 'not-confirming' };

export const CARD_ACTION_TRANSITIONS: Readonly<
  Record<CardActionEventKind, Readonly<Record<CardActionStateKind, CardActionStep>>>
> = {
  started: { idle: move('applying'), applying: busy, confirming: busy },
  applied: { idle: notApplying, applying: move('idle'), confirming: notApplying },
  failed: { idle: notApplying, applying: move('idle'), confirming: notApplying },
  unconfirmed: { idle: notApplying, applying: move('confirming'), confirming: notApplying },
  listed: { idle: notConfirming, applying: notConfirming, confirming: move('idle') },
};

export const CARD_ACTION_IDLE: CardActionState = Object.freeze({ kind: 'idle' });

function enter(
  state: CardActionState,
  event: CardActionEvent,
  to: CardActionStateKind,
): CardActionState {
  switch (to) {
    case 'idle':
      return CARD_ACTION_IDLE;
    case 'applying':
      if (event.kind !== 'started') throw new Error(`a card action cannot start on ${event.kind}`);
      return { kind: 'applying', action: event.action };
    case 'confirming':
      if (state.kind === 'idle') throw new Error('an idle card has no action to confirm');
      return { kind: 'confirming', action: state.action };
  }
}

export function stepCardAction(
  state: CardActionState,
  event: CardActionEvent,
): { readonly step: CardActionStep; readonly next: CardActionState } {
  const step = CARD_ACTION_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event, step.to) : state };
}

export type CardActionLabel = 'idle' | `${'applying' | 'confirming'}:${CardActionKind}`;

export function cardActionLabel(state: CardActionState): CardActionLabel {
  return state.kind === 'idle' ? 'idle' : `${state.kind}:${state.action}`;
}

export type CardActionOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'failed' }
  | {
      readonly kind: 'unconfirmed';
      readonly listed: (signal: AbortSignal) => Promise<'listed' | 'abandoned'>;
    };

export type CardActionRun = () => Promise<CardActionOutcome>;

export const CARD_ACTION_APPLIED: CardActionOutcome = Object.freeze({ kind: 'applied' });
export const CARD_ACTION_FAILED: CardActionOutcome = Object.freeze({ kind: 'failed' });
