import type { BrainOpenPhase } from '@inkeep/openknowledge-core/schemas/cc1';
import { describe, expect, test } from 'vitest';
import {
  BRAIN_OPEN_GATE_CHECKING,
  BRAIN_OPEN_GATE_TRANSITIONS,
  type BrainOpenAdmission,
  type BrainOpenCheckFailures,
  type BrainOpenGateEvent,
  type BrainOpenGateEventKind,
  type BrainOpenGateLiveState,
  type BrainOpenGateRefusal,
  type BrainOpenGateState,
  brainOpenAdmission,
  brainOpenGateClientPhase,
  brainOpenGatePhase,
  brainOpenGateStateOf,
  stepBrainOpenGate,
} from './brain-open-gate-machine.ts';

const failures: BrainOpenCheckFailures = [{ file: 'welcome.md', mismatch: 'stored-copy' }];
const lastProgress = { phase: 'checking', done: 10, total: 10 } as const;

const LIVE = {
  checking: { kind: 'checking', done: 3, total: 10 },
  applying: { kind: 'applying', shown: lastProgress },
  open: { kind: 'open' },
  failed: { kind: 'failed', failures, failureCount: 4 },
} as const satisfies Record<BrainOpenGateLiveState['kind'], BrainOpenGateLiveState>;

const checkingPhase = { phase: 'checking', done: 3, total: 10 } as const;
const openPhase = { phase: 'open' } as const;
const failedPhase = {
  phase: 'failed',
  reason: 'copy-mismatch',
  failures: [...failures],
  failureCount: 4,
} as const satisfies BrainOpenPhase;

type Variant = keyof typeof LIVE | `closed-from-${keyof typeof LIVE}`;

const STATES: Record<Variant, BrainOpenGateState> = {
  ...LIVE,
  'closed-from-checking': { kind: 'closed', from: LIVE.checking, shown: checkingPhase },
  'closed-from-applying': { kind: 'closed', from: LIVE.applying, shown: lastProgress },
  'closed-from-open': { kind: 'closed', from: LIVE.open, shown: openPhase },
  'closed-from-failed': { kind: 'closed', from: LIVE.failed, shown: failedPhase },
};

const EVENTS: Record<BrainOpenGateEventKind, BrainOpenGateEvent> = {
  progress: { kind: 'progress', done: 7, total: 10 },
  'check-passed': { kind: 'check-passed' },
  'held-applied': { kind: 'held-applied' },
  'check-failed': { kind: 'check-failed', failures, failureCount: 2 },
  'brain-closed': { kind: 'brain-closed' },
};

type Expected = BrainOpenGateState | 'stay' | BrainOpenGateRefusal;

const AFTER_CLOSE = {
  'closed-from-checking': 'stay',
  'closed-from-applying': 'stay',
  'closed-from-open': 'stay',
  'closed-from-failed': 'stay',
} as const;

const EXPECTED: Record<BrainOpenGateEventKind, Record<Variant, Expected>> = {
  progress: {
    checking: { kind: 'checking', done: 7, total: 10 },
    applying: 'not-checking',
    open: 'not-checking',
    failed: 'not-checking',
    ...AFTER_CLOSE,
  },
  'check-passed': {
    checking: { kind: 'applying', shown: checkingPhase },
    applying: 'not-checking',
    open: 'not-checking',
    failed: 'not-checking',
    ...AFTER_CLOSE,
  },
  'held-applied': {
    checking: 'not-applying',
    applying: { kind: 'open' },
    open: 'not-applying',
    failed: 'not-applying',
    'closed-from-checking': STATES['closed-from-checking'],
    'closed-from-applying': { kind: 'closed', from: LIVE.open, shown: lastProgress },
    'closed-from-open': STATES['closed-from-open'],
    'closed-from-failed': STATES['closed-from-failed'],
  },
  'check-failed': {
    checking: { kind: 'failed', failures, failureCount: 2 },
    applying: 'not-checking',
    open: 'not-checking',
    failed: 'not-checking',
    ...AFTER_CLOSE,
  },
  'brain-closed': {
    checking: STATES['closed-from-checking'],
    applying: STATES['closed-from-applying'],
    open: STATES['closed-from-open'],
    failed: STATES['closed-from-failed'],
    ...AFTER_CLOSE,
  },
};

describe('the brain open gate transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([variant, expected]) =>
        [event as BrainOpenGateEventKind, variant as Variant, expected] as const,
    ),
  );

  test('covers every event in every state, closed from each live state included', () => {
    expect(new Set(Object.values(STATES).map((state) => state.kind))).toEqual(
      new Set(Object.keys(BRAIN_OPEN_GATE_TRANSITIONS.progress)),
    );
    expect(cells).toHaveLength(
      Object.keys(BRAIN_OPEN_GATE_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, variant, expected) => {
    const state = STATES[variant];
    const { step, next } = stepBrainOpenGate(state, EVENTS[event]);
    expect(step).toBe(BRAIN_OPEN_GATE_TRANSITIONS[event][state.kind]);
    if (expected === 'stay') {
      expect(step).toEqual({ kind: 'stay' });
      expect(next).toBe(state);
      return;
    }
    if (typeof expected === 'string') {
      expect(step).toEqual({ kind: 'refuse', refusal: expected });
      expect(next).toBe(state);
      return;
    }
    expect(step).toEqual({ kind: 'move', to: expected.kind });
    expect(next).toEqual(expected);
  });
});

describe('what each state shows and admits', () => {
  test.each([
    ['checking', checkingPhase, checkingPhase, 'hold-checking'],
    ['applying', openPhase, lastProgress, 'hold-applying'],
    ['open', openPhase, openPhase, 'admit'],
    ['failed', failedPhase, failedPhase, 'refuse-failed'],
    ['closed-from-checking', checkingPhase, checkingPhase, 'refuse-closing'],
    ['closed-from-applying', openPhase, lastProgress, 'refuse-closing'],
    ['closed-from-open', openPhase, openPhase, 'admit'],
    ['closed-from-failed', failedPhase, failedPhase, 'refuse-failed'],
  ] as const satisfies readonly (readonly [
    Variant,
    BrainOpenPhase,
    BrainOpenPhase,
    BrainOpenAdmission,
  ])[])(
    '%s reads as its phase, shows clients the phase they last heard, and answers a write with %s',
    (variant, phase, clientPhase, admission) => {
      const state = STATES[variant];
      expect(brainOpenGatePhase(state)).toEqual(phase);
      expect(brainOpenGateClientPhase(state)).toEqual(clientPhase);
      expect(brainOpenAdmission(state)).toBe(admission);
    },
  );

  test('a gate closed while held writes were applied keeps showing clients the last progress once they finish, and then admits writes as an open gate does', () => {
    const { next } = stepBrainOpenGate(STATES['closed-from-applying'], EVENTS['held-applied']);
    expect(brainOpenGateClientPhase(next)).toEqual(lastProgress);
    expect(brainOpenAdmission(next)).toBe('admit');
  });

  test('a gate can start from any phase a client can be shown', () => {
    expect(brainOpenGateStateOf({ phase: 'checking', done: 0, total: 0 })).toEqual(
      BRAIN_OPEN_GATE_CHECKING,
    );
    expect(brainOpenGateStateOf(openPhase)).toEqual(LIVE.open);
    expect(brainOpenGateStateOf(failedPhase)).toEqual(LIVE.failed);
  });
});
