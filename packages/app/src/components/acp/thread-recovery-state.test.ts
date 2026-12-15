import { describe, expect, test } from 'vitest';
import {
  RECOVERY_IDLE,
  type ResumeFailure,
  recoveryInFlight,
  runningRecoveryAction,
  stepThreadRecovery,
  type ThreadRecoveryEvent,
  type ThreadRecoveryEventKind,
  type ThreadRecoveryState,
  type ThreadRecoveryStateKind,
  threadRecoveryLabel,
} from './thread-recovery-state';

const CAPACITY: ResumeFailure = {
  code: 'capacity',
  message: 'maximum of 8 concurrent agent threads',
  prompt: 'finish the migration',
};

const STATES: Record<ThreadRecoveryStateKind, ThreadRecoveryState> = {
  idle: { kind: 'idle', attempt: 4 },
  resuming: { kind: 'resuming', attempt: 4, prompt: 'finish the migration' },
  'resume-failed': { kind: 'resume-failed', attempt: 4, failure: CAPACITY },
  retrying: { kind: 'retrying', attempt: 4 },
  'retry-failed': { kind: 'retry-failed', attempt: 4, code: 'install-failed', detail: 'offline' },
  'starting-new-chat': { kind: 'starting-new-chat', attempt: 4, fallback: CAPACITY },
};

const EVENTS: Record<ThreadRecoveryEventKind, ThreadRecoveryEvent> = {
  'resume-requested': { kind: 'resume-requested', prompt: 'and the follow-up' },
  'resume-succeeded': { kind: 'resume-succeeded' },
  'resume-failed': { kind: 'resume-failed', code: 'timeout', message: 'timed out' },
  'retry-requested': { kind: 'retry-requested' },
  'retry-settled': { kind: 'retry-settled', attempt: 4 },
  'retry-failed': {
    kind: 'retry-failed',
    attempt: 4,
    code: 'install-failed',
    detail: 'no network',
  },
  'retry-withdrawn': { kind: 'retry-withdrawn' },
  'new-chat-requested': { kind: 'new-chat-requested' },
  'new-chat-settled': { kind: 'new-chat-settled', started: false },
};

type Expected = ThreadRecoveryState | 'stay' | `refuse:${string}`;

const RESUMING_NEXT: ThreadRecoveryState = {
  kind: 'resuming',
  attempt: 5,
  prompt: 'and the follow-up',
};
const RETRYING_NEXT: ThreadRecoveryState = { kind: 'retrying', attempt: 5 };
const IDLE: ThreadRecoveryState = { kind: 'idle', attempt: 4 };

const EXPECTED: Record<ThreadRecoveryEventKind, Record<ThreadRecoveryStateKind, Expected>> = {
  'resume-requested': {
    idle: RESUMING_NEXT,
    resuming: 'refuse:recovery-in-flight',
    'resume-failed': RESUMING_NEXT,
    retrying: 'refuse:recovery-in-flight',
    'retry-failed': RESUMING_NEXT,
    'starting-new-chat': 'refuse:recovery-in-flight',
  },
  'resume-succeeded': {
    idle: 'refuse:not-resuming',
    resuming: IDLE,
    'resume-failed': 'refuse:not-resuming',
    retrying: 'refuse:not-resuming',
    'retry-failed': 'refuse:not-resuming',
    'starting-new-chat': 'refuse:not-resuming',
  },
  'resume-failed': {
    idle: 'refuse:not-resuming',
    resuming: {
      kind: 'resume-failed',
      attempt: 4,
      failure: { code: 'timeout', message: 'timed out', prompt: 'finish the migration' },
    },
    'resume-failed': 'refuse:not-resuming',
    retrying: 'refuse:not-resuming',
    'retry-failed': 'refuse:not-resuming',
    'starting-new-chat': 'refuse:not-resuming',
  },
  'retry-requested': {
    idle: RETRYING_NEXT,
    resuming: 'refuse:recovery-in-flight',
    'resume-failed': RETRYING_NEXT,
    retrying: 'refuse:recovery-in-flight',
    'retry-failed': RETRYING_NEXT,
    'starting-new-chat': 'refuse:recovery-in-flight',
  },
  'retry-settled': {
    idle: 'refuse:not-retrying',
    resuming: 'refuse:not-retrying',
    'resume-failed': 'refuse:not-retrying',
    retrying: IDLE,
    'retry-failed': 'refuse:not-retrying',
    'starting-new-chat': 'refuse:not-retrying',
  },
  'retry-failed': {
    idle: 'refuse:not-retrying',
    resuming: 'refuse:not-retrying',
    'resume-failed': 'refuse:not-retrying',
    retrying: { kind: 'retry-failed', attempt: 4, code: 'install-failed', detail: 'no network' },
    'retry-failed': 'refuse:not-retrying',
    'starting-new-chat': 'refuse:not-retrying',
  },
  'retry-withdrawn': {
    idle: 'stay',
    resuming: 'stay',
    'resume-failed': 'stay',
    retrying: IDLE,
    'retry-failed': IDLE,
    'starting-new-chat': 'stay',
  },
  'new-chat-requested': {
    idle: { kind: 'starting-new-chat', attempt: 5, fallback: null },
    resuming: 'refuse:recovery-in-flight',
    'resume-failed': { kind: 'starting-new-chat', attempt: 5, fallback: CAPACITY },
    retrying: 'refuse:recovery-in-flight',
    'retry-failed': { kind: 'starting-new-chat', attempt: 5, fallback: null },
    'starting-new-chat': 'refuse:recovery-in-flight',
  },
  'new-chat-settled': {
    idle: 'refuse:not-starting-new-chat',
    resuming: 'refuse:not-starting-new-chat',
    'resume-failed': 'refuse:not-starting-new-chat',
    retrying: 'refuse:not-starting-new-chat',
    'retry-failed': 'refuse:not-starting-new-chat',
    'starting-new-chat': { kind: 'resume-failed', attempt: 4, failure: CAPACITY },
  },
};

describe('agent chat recovery machine', () => {
  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ThreadRecoveryEventKind,
    Record<ThreadRecoveryStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [
      ThreadRecoveryStateKind,
      Expected,
    ][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const step = stepThreadRecovery(STATES[stateKind], EVENTS[eventKind]);
        if (expected === 'stay') expect(step).toEqual({ kind: 'stay' });
        else if (typeof expected === 'string')
          expect(step).toEqual({ kind: 'refuse', refusal: expected.slice('refuse:'.length) });
        else expect(step).toEqual({ kind: 'move', next: expected });
      });
    }
  }

  test('the expectations cover every event in every state', () => {
    for (const row of Object.values(EXPECTED))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
    expect(Object.keys(EXPECTED).sort()).toEqual(Object.keys(EVENTS).sort());
  });

  test('a late answer to a withdrawn retry never settles the retry now running', () => {
    const withdrawn = stepThreadRecovery(
      { kind: 'retrying', attempt: 5 },
      { kind: 'retry-withdrawn' },
    );
    if (withdrawn.kind !== 'move') throw new Error('a running retry is withdrawn');
    const again = stepThreadRecovery(withdrawn.next, { kind: 'retry-requested' });
    if (again.kind !== 'move') throw new Error('a withdrawn retry can be started again');
    expect(again.next).toEqual({ kind: 'retrying', attempt: 6 });
    expect(stepThreadRecovery(again.next, { kind: 'retry-settled', attempt: 5 })).toEqual({
      kind: 'refuse',
      refusal: 'stale-attempt',
    });
    expect(
      stepThreadRecovery(again.next, {
        kind: 'retry-failed',
        attempt: 5,
        code: 'timeout',
        detail: 'retry timed out',
      }),
    ).toEqual({ kind: 'refuse', refusal: 'stale-attempt' });
  });

  test('a new chat that starts drops the resume failure it replaced', () => {
    expect(
      stepThreadRecovery(STATES['starting-new-chat'], { kind: 'new-chat-settled', started: true }),
    ).toEqual({ kind: 'move', next: IDLE });
  });

  test('a new chat that does not start from a fresh chat goes back to idle', () => {
    expect(
      stepThreadRecovery(
        { kind: 'starting-new-chat', attempt: 4, fallback: null },
        { kind: 'new-chat-settled', started: false },
      ),
    ).toEqual({ kind: 'move', next: IDLE });
  });

  test('only resuming, retrying and starting a new chat are in flight, each naming its action', () => {
    const kinds = Object.keys(STATES) as ThreadRecoveryStateKind[];
    expect(kinds.filter((kind) => recoveryInFlight(STATES[kind]))).toEqual([
      'resuming',
      'retrying',
      'starting-new-chat',
    ]);
    expect(kinds.map((kind) => runningRecoveryAction(STATES[kind]))).toEqual([
      null,
      'resume',
      null,
      'retry',
      null,
      'new-chat',
    ]);
  });

  test('labels name the failure code and never the message or the prompt', () => {
    expect(Object.values(STATES).map(threadRecoveryLabel)).toEqual([
      'idle',
      'resuming',
      'resume-failed:capacity',
      'retrying',
      'retry-failed:install-failed',
      'starting-new-chat',
    ]);
    expect(threadRecoveryLabel(RECOVERY_IDLE)).toBe('idle');
  });
});
