export type OutboxGate = 'update-required' | 'offline' | 'account-change';

interface Pending {
  readonly force: boolean;
  readonly restored: boolean;
}

interface Pass extends Pending {
  readonly again: boolean;
}

export type OutboxSchedulerState =
  | ({ readonly kind: 'idle' } & Pending)
  | ({ readonly kind: 'gated'; readonly by: OutboxGate } & Pending)
  | ({ readonly kind: 'sending' } & Pass)
  | ({ readonly kind: 'settling' } & Pass)
  | { readonly kind: 'halted' };

export type OutboxSchedulerStateKind = OutboxSchedulerState['kind'];

export type OutboxSchedulerEvent =
  | { readonly kind: 'woken' }
  | { readonly kind: 'changed' }
  | { readonly kind: 'resumed' }
  | { readonly kind: 'restored' }
  | { readonly kind: 'due' }
  | { readonly kind: 'gated'; readonly by: Exclude<OutboxGate, 'update-required'> }
  | { readonly kind: 'update-required' }
  | { readonly kind: 'settling' }
  | { readonly kind: 'pass-ended'; readonly delay: number | null }
  | { readonly kind: 'outdated' };

export type OutboxSchedulerEventKind = OutboxSchedulerEvent['kind'];

export type OutboxSchedulerRefusal = 'halted' | 'not-running';

export type OutboxSchedulerStep =
  | { readonly kind: 'move'; readonly to: OutboxSchedulerStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: OutboxSchedulerRefusal };

export type OutboxSchedulerEffect =
  | { readonly kind: 'arm'; readonly delay: number }
  | { readonly kind: 'start'; readonly force: boolean; readonly restored: boolean };

const stay: OutboxSchedulerStep = { kind: 'stay' };
const move = (to: OutboxSchedulerStateKind): OutboxSchedulerStep => ({ kind: 'move', to });
const halted: OutboxSchedulerStep = { kind: 'refuse', refusal: 'halted' };
const notRunning: OutboxSchedulerStep = { kind: 'refuse', refusal: 'not-running' };

const request: Readonly<Record<OutboxSchedulerStateKind, OutboxSchedulerStep>> = {
  idle: move('idle'),
  gated: move('gated'),
  sending: move('sending'),
  settling: move('settling'),
  halted,
};

export const OUTBOX_SCHEDULER_TRANSITIONS: Readonly<
  Record<OutboxSchedulerEventKind, Readonly<Record<OutboxSchedulerStateKind, OutboxSchedulerStep>>>
> = {
  woken: request,
  changed: { ...request, sending: stay },
  resumed: request,
  restored: request,
  due: {
    idle: move('sending'),
    gated: move('sending'),
    sending: move('sending'),
    settling: move('settling'),
    halted,
  },
  gated: {
    idle: move('gated'),
    gated: move('gated'),
    sending: move('sending'),
    settling: move('settling'),
    halted,
  },
  'update-required': {
    idle: move('gated'),
    gated: move('gated'),
    sending: stay,
    settling: stay,
    halted,
  },
  settling: {
    idle: notRunning,
    gated: notRunning,
    sending: move('settling'),
    settling: stay,
    halted,
  },
  'pass-ended': {
    idle: notRunning,
    gated: notRunning,
    sending: move('idle'),
    settling: move('idle'),
    halted,
  },
  outdated: {
    idle: move('halted'),
    gated: move('halted'),
    sending: move('halted'),
    settling: move('halted'),
    halted: stay,
  },
};

export const OUTBOX_SCHEDULER_IDLE: OutboxSchedulerState = Object.freeze({
  kind: 'idle',
  force: false,
  restored: false,
});

type Live = Exclude<OutboxSchedulerState, { readonly kind: 'halted' }>;

interface Outcome {
  readonly next: OutboxSchedulerState;
  readonly effect: OutboxSchedulerEffect | null;
}

const ARM_NOW: OutboxSchedulerEffect = { kind: 'arm', delay: 0 };

function pending(state: Live, event: OutboxSchedulerEvent): Pending {
  return {
    force: state.force || event.kind === 'resumed',
    restored: state.restored || event.kind === 'restored',
  };
}

function enter(state: Live, event: OutboxSchedulerEvent, to: OutboxSchedulerStateKind): Outcome {
  const flags = pending(state, event);
  switch (to) {
    case 'idle': {
      if (state.kind !== 'sending' && state.kind !== 'settling')
        return { next: { kind: 'idle', ...flags }, effect: ARM_NOW };
      const effect =
        event.kind === 'pass-ended' && !state.again
          ? event.delay === null
            ? null
            : ({ kind: 'arm', delay: event.delay } as const)
          : ARM_NOW;
      return { next: { kind: 'idle', ...flags }, effect };
    }
    case 'gated': {
      const by =
        event.kind === 'gated'
          ? event.by
          : event.kind === 'update-required'
            ? 'update-required'
            : state.kind === 'gated'
              ? state.by
              : null;
      if (by === null) throw new Error(`an outbox pass cannot be gated on ${event.kind}`);
      const gate = event.kind === 'gated' || event.kind === 'update-required';
      return { next: { kind: 'gated', by, ...flags }, effect: gate ? null : ARM_NOW };
    }
    case 'sending':
    case 'settling':
      if (state.kind === 'idle' || state.kind === 'gated')
        return {
          next: { kind: 'sending', again: false, force: false, restored: false },
          effect: { kind: 'start', force: state.force, restored: state.restored },
        };
      return {
        next: { ...state, ...flags, kind: to, again: state.again || event.kind !== 'settling' },
        effect: null,
      };
    case 'halted':
      return { next: { kind: 'halted' }, effect: null };
  }
}

export function stepOutboxScheduler(
  state: OutboxSchedulerState,
  event: OutboxSchedulerEvent,
): { readonly step: OutboxSchedulerStep } & Outcome {
  const step = OUTBOX_SCHEDULER_TRANSITIONS[event.kind][state.kind];
  if (step.kind !== 'move' || state.kind === 'halted') return { step, next: state, effect: null };
  return { step, ...enter(state, event, step.to) };
}

export type OutboxSchedulerLabel = 'ready' | `gated:${OutboxGate}` | 'halted';

export function outboxSchedulerLabel(state: OutboxSchedulerState): OutboxSchedulerLabel {
  switch (state.kind) {
    case 'gated':
      return `gated:${state.by}`;
    case 'halted':
      return 'halted';
    case 'idle':
    case 'sending':
    case 'settling':
      return 'ready';
  }
}

export const LONGEST_TIMER_MS = 60_000;
const SHORTEST_TIMER_MS = 500;

export interface OutboxClocks {
  readonly hold: number;
  readonly reconnectAt: number;
  readonly claimedUntil: number;
}

export function outboxRetryAt(nextAttemptAt: number, clocks: OutboxClocks): number {
  return Math.max(nextAttemptAt, clocks.hold, clocks.reconnectAt, clocks.claimedUntil);
}

export function outboxPassDelay(retryAts: readonly number[], now: number): number | null {
  if (retryAts.length === 0) return null;
  return Math.min(LONGEST_TIMER_MS, Math.max(SHORTEST_TIMER_MS, Math.min(...retryAts) - now));
}

export type OutboxConnection =
  | { readonly kind: 'connected' }
  | { readonly kind: 'backoff'; readonly disconnects: number; readonly until: number };

export const OUTBOX_CONNECTED: OutboxConnection = Object.freeze({ kind: 'connected' });

export function outboxDisconnected(
  connection: OutboxConnection,
  now: number,
  delayFor: (disconnects: number) => number,
): Extract<OutboxConnection, { readonly kind: 'backoff' }> {
  const disconnects = (connection.kind === 'backoff' ? connection.disconnects : 0) + 1;
  return { kind: 'backoff', disconnects, until: now + delayFor(disconnects) };
}

export function outboxReconnectAt(connection: OutboxConnection): number {
  return connection.kind === 'backoff' ? connection.until : 0;
}
