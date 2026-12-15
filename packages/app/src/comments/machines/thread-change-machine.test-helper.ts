import type {
  ThreadChangeEvent,
  ThreadChangeEventKind,
  ThreadChangeState,
  ThreadChangeStateKind,
  ThreadChangeTarget,
} from './thread-change-machine';

export const STATES: Record<ThreadChangeStateKind, ThreadChangeState> = {
  shown: { kind: 'shown', change: 'resolve' },
  waiting: { kind: 'waiting', on: 'list', change: 'delete-thread', answer: 'unconfirmed' },
};

export const EVENTS: Record<ThreadChangeEventKind, ThreadChangeEvent> = {
  applied: { kind: 'applied' },
  unconfirmed: { kind: 'unconfirmed' },
  failed: { kind: 'failed' },
  settled: { kind: 'settled' },
  abandoned: { kind: 'abandoned' },
};

export const EXITS = ['removed'] as const satisfies readonly Exclude<
  ThreadChangeTarget,
  ThreadChangeStateKind
>[];

export function landedKind(next: ThreadChangeState | null): ThreadChangeTarget | 'shown' {
  return next === null ? 'removed' : next.kind;
}
