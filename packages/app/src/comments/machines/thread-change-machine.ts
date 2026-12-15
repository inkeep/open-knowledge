import type { CardActionKind } from './card-action-machine';

export type ThreadChangeKind = Extract<
  CardActionKind,
  'resolve' | 'reopen' | 'delete-thread' | 'delete-message'
>;

export type ThreadChangeAnswer = 'applied' | 'unconfirmed';

export type ThreadChangeState =
  | { readonly kind: 'shown'; readonly change: ThreadChangeKind }
  | {
      readonly kind: 'waiting';
      readonly on: 'list';
      readonly change: ThreadChangeKind;
      readonly answer: ThreadChangeAnswer;
    };

export type ThreadChangeStateKind = ThreadChangeState['kind'];

export type ThreadChangeTarget = 'waiting' | 'removed';

export type ThreadChangeEvent =
  | { readonly kind: ThreadChangeAnswer }
  | { readonly kind: 'failed' }
  | { readonly kind: 'settled' }
  | { readonly kind: 'abandoned' };

export type ThreadChangeEventKind = ThreadChangeEvent['kind'];

export type ThreadChangeRefusal = 'answered' | 'unanswered';

export type ThreadChangeStep =
  | { readonly kind: 'move'; readonly to: ThreadChangeTarget }
  | { readonly kind: 'refuse'; readonly refusal: ThreadChangeRefusal };

const move = (to: ThreadChangeTarget): ThreadChangeStep => ({ kind: 'move', to });
const answered: ThreadChangeStep = { kind: 'refuse', refusal: 'answered' };
const unanswered: ThreadChangeStep = { kind: 'refuse', refusal: 'unanswered' };

export const THREAD_CHANGE_TRANSITIONS: Readonly<
  Record<ThreadChangeEventKind, Readonly<Record<ThreadChangeStateKind, ThreadChangeStep>>>
> = {
  applied: { shown: move('waiting'), waiting: answered },
  unconfirmed: { shown: move('waiting'), waiting: answered },
  failed: { shown: move('removed'), waiting: answered },
  settled: { shown: unanswered, waiting: move('removed') },
  abandoned: { shown: move('removed'), waiting: move('removed') },
};

function enter(
  state: ThreadChangeState,
  event: ThreadChangeEvent,
  to: ThreadChangeTarget,
): ThreadChangeState | null {
  switch (to) {
    case 'removed':
      return null;
    case 'waiting':
      if (event.kind !== 'applied' && event.kind !== 'unconfirmed')
        throw new Error(`a thread change cannot wait on ${event.kind}`);
      return { kind: 'waiting', on: 'list', change: state.change, answer: event.kind };
  }
}

export function stepThreadChange(
  state: ThreadChangeState,
  event: ThreadChangeEvent,
): { readonly step: ThreadChangeStep; readonly next: ThreadChangeState | null } {
  const step = THREAD_CHANGE_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event, step.to) : state };
}

export type ThreadChangeLabel = `shown:${ThreadChangeKind}` | `waiting:list:${ThreadChangeKind}`;

export function threadChangeLabel(state: ThreadChangeState): ThreadChangeLabel {
  return state.kind === 'shown' ? `shown:${state.change}` : `waiting:${state.on}:${state.change}`;
}
