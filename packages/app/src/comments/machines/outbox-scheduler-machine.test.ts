import { describe, expect, test } from 'vitest';
import {
  LONGEST_TIMER_MS,
  OUTBOX_CONNECTED,
  OUTBOX_SCHEDULER_TRANSITIONS,
  type OutboxSchedulerEffect,
  type OutboxSchedulerEventKind,
  type OutboxSchedulerState,
  type OutboxSchedulerStateKind,
  outboxDisconnected,
  outboxPassDelay,
  outboxReconnectAt,
  outboxRetryAt,
  outboxSchedulerLabel,
  stepOutboxScheduler,
} from './outbox-scheduler-machine';
import { EVENTS, STATES } from './outbox-scheduler-machine.test-helper';

type Outcome = { next: OutboxSchedulerState; effect: OutboxSchedulerEffect | null } | null;

const ARM_NOW: OutboxSchedulerEffect = { kind: 'arm', delay: 0 };
const FRESH_PASS: OutboxSchedulerState = {
  kind: 'sending',
  again: false,
  force: false,
  restored: false,
};
const again = (state: OutboxSchedulerState, extra: object = {}): OutboxSchedulerState =>
  ({ ...state, again: true, ...extra }) as OutboxSchedulerState;

const EXPECTED: Record<OutboxSchedulerEventKind, Record<OutboxSchedulerStateKind, Outcome>> = {
  woken: {
    idle: { next: STATES.idle, effect: ARM_NOW },
    gated: { next: STATES.gated, effect: ARM_NOW },
    sending: { next: again(STATES.sending), effect: null },
    settling: { next: again(STATES.settling), effect: null },
    halted: null,
  },
  changed: {
    idle: { next: STATES.idle, effect: ARM_NOW },
    gated: { next: STATES.gated, effect: ARM_NOW },
    sending: null,
    settling: { next: again(STATES.settling), effect: null },
    halted: null,
  },
  resumed: {
    idle: { next: { ...STATES.idle, force: true } as OutboxSchedulerState, effect: ARM_NOW },
    gated: { next: STATES.gated, effect: ARM_NOW },
    sending: { next: again(STATES.sending, { force: true }), effect: null },
    settling: { next: again(STATES.settling, { force: true }), effect: null },
    halted: null,
  },
  restored: {
    idle: { next: STATES.idle, effect: ARM_NOW },
    gated: { next: { ...STATES.gated, restored: true } as OutboxSchedulerState, effect: ARM_NOW },
    sending: { next: again(STATES.sending, { restored: true }), effect: null },
    settling: { next: again(STATES.settling, { restored: true }), effect: null },
    halted: null,
  },
  due: {
    idle: { next: FRESH_PASS, effect: { kind: 'start', force: false, restored: true } },
    gated: { next: FRESH_PASS, effect: { kind: 'start', force: true, restored: false } },
    sending: { next: again(STATES.sending), effect: null },
    settling: { next: again(STATES.settling), effect: null },
    halted: null,
  },
  gated: {
    idle: {
      next: { kind: 'gated', by: 'account-change', force: false, restored: true },
      effect: null,
    },
    gated: {
      next: { kind: 'gated', by: 'account-change', force: true, restored: false },
      effect: null,
    },
    sending: { next: again(STATES.sending), effect: null },
    settling: { next: again(STATES.settling), effect: null },
    halted: null,
  },
  'update-required': {
    idle: {
      next: { kind: 'gated', by: 'update-required', force: false, restored: true },
      effect: null,
    },
    gated: {
      next: { kind: 'gated', by: 'update-required', force: true, restored: false },
      effect: null,
    },
    sending: null,
    settling: null,
    halted: null,
  },
  settling: {
    idle: null,
    gated: null,
    sending: { next: STATES.settling, effect: null },
    settling: null,
    halted: null,
  },
  'pass-ended': {
    idle: null,
    gated: null,
    sending: {
      next: { kind: 'idle', force: false, restored: false },
      effect: { kind: 'arm', delay: 2_000 },
    },
    settling: {
      next: { kind: 'idle', force: false, restored: false },
      effect: { kind: 'arm', delay: 2_000 },
    },
    halted: null,
  },
  outdated: {
    idle: { next: { kind: 'halted' }, effect: null },
    gated: { next: { kind: 'halted' }, effect: null },
    sending: { next: { kind: 'halted' }, effect: null },
    settling: { next: { kind: 'halted' }, effect: null },
    halted: null,
  },
};

const eventKinds = Object.keys(EVENTS) as OutboxSchedulerEventKind[];
const stateKinds = Object.keys(STATES) as OutboxSchedulerStateKind[];

describe('the outbox pass scheduler', () => {
  test('declares a step for every event in every state', () => {
    for (const event of eventKinds)
      expect(Object.keys(OUTBOX_SCHEDULER_TRANSITIONS[event]).sort()).toEqual(
        [...stateKinds].sort(),
      );
  });

  test.each(eventKinds.flatMap((event) => stateKinds.map((state) => [event, state] as const)))(
    '%s in %s enters the state its table names and acts as expected, or keeps the state',
    (event, state) => {
      const { step, next, effect } = stepOutboxScheduler(STATES[state], EVENTS[event]);
      const expected = EXPECTED[event][state];
      if (expected === null) {
        expect(step.kind).not.toBe('move');
        expect(next).toBe(STATES[state]);
        expect(effect).toBeNull();
        return;
      }
      expect(step).toEqual({ kind: 'move', to: expected.next.kind });
      expect({ next, effect }).toEqual(expected);
    },
  );

  test('a gate keeps the pending flags until a later due time starts the pass with them', () => {
    const gated = stepOutboxScheduler(
      { kind: 'idle', force: true, restored: true },
      { kind: 'gated', by: 'account-change' },
    );
    expect(outboxSchedulerLabel(gated.next)).toBe('gated:account-change');
    expect(stepOutboxScheduler(gated.next, EVENTS.due).effect).toEqual({
      kind: 'start',
      force: true,
      restored: true,
    });
  });

  test('a wake during a pass runs another pass at once when it ends', () => {
    const woken = stepOutboxScheduler(STATES.sending, EVENTS.woken).next;
    expect(stepOutboxScheduler(woken, EVENTS['pass-ended']).effect).toEqual(ARM_NOW);
  });

  test('a comment change while the pass sends is left to its final listing, but one while it settles runs another pass', () => {
    const sending = stepOutboxScheduler(STATES.sending, EVENTS.changed).next;
    expect(stepOutboxScheduler(sending, EVENTS['pass-ended']).effect).toEqual({
      kind: 'arm',
      delay: 2_000,
    });
    const settling = stepOutboxScheduler(STATES.sending, EVENTS.settling).next;
    const changed = stepOutboxScheduler(settling, EVENTS.changed).next;
    expect(stepOutboxScheduler(changed, EVENTS['pass-ended']).effect).toEqual(ARM_NOW);
  });
});

describe('the retry clock', () => {
  test('a record is due at the latest of its own time, the hold, the reconnect time and another tab’s claim', () => {
    expect(outboxRetryAt(100, { hold: 0, reconnectAt: 0, claimedUntil: 0 })).toBe(100);
    expect(outboxRetryAt(100, { hold: 300, reconnectAt: 200, claimedUntil: 250 })).toBe(300);
    expect(outboxRetryAt(100, { hold: 0, reconnectAt: 0, claimedUntil: 400 })).toBe(400);
  });

  test('the next pass waits for the earliest due record within half a second and a minute', () => {
    expect(outboxPassDelay([], 0)).toBeNull();
    expect(outboxPassDelay([1_000, 5_000], 0)).toBe(1_000);
    expect(outboxPassDelay([10], 0)).toBe(500);
    expect(outboxPassDelay([600_000], 0)).toBe(LONGEST_TIMER_MS);
  });

  test('each disconnect lengthens the reconnect wait until a send reaches the server', () => {
    const first = outboxDisconnected(OUTBOX_CONNECTED, 1_000, (count) => count * 100);
    expect(first).toEqual({ kind: 'backoff', disconnects: 1, until: 1_100 });
    const second = outboxDisconnected(first, 2_000, (count) => count * 100);
    expect(second).toEqual({ kind: 'backoff', disconnects: 2, until: 2_200 });
    expect(outboxReconnectAt(second)).toBe(2_200);
    expect(outboxReconnectAt(OUTBOX_CONNECTED)).toBe(0);
  });
});
