import type { ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import { type AcpThreadStatusTrigger, stepAcpThreadStatus } from './thread-status-state.ts';

const EVERY_STATUS = {
  installing: true,
  spawning: true,
  ready: true,
  auth_required: true,
  authenticating: true,
  running: true,
  awaiting_permission: true,
  exited: true,
  error: true,
} as const satisfies Record<ThreadStatus, true>;
const STATUSES = Object.keys(EVERY_STATUS) as ThreadStatus[];

const TARGETS = {
  launch: 'spawning',
  acquire: 'installing',
  resume: 'spawning',
  retry: 'spawning',
  'session-opened': 'ready',
  'session-resumed': 'ready',
  'auth-required': 'auth_required',
  'sign-in': 'authenticating',
  'sign-in-failed': 'auth_required',
  'turn-started': 'running',
  'permission-requested': 'awaiting_permission',
  'permission-settled': 'running',
  'turn-ended': 'ready',
  'launch-failed': 'error',
  'prompt-failed': 'error',
  'agent-exited': 'exited',
  'connection-closed': 'exited',
  'connection-failed': 'error',
  'resume-failed': 'exited',
  closed: 'exited',
} as const satisfies Record<AcpThreadStatusTrigger, ThreadStatus>;
const TRIGGERS = Object.keys(TARGETS) as AcpThreadStatusTrigger[];

const STAYS: Readonly<Partial<Record<AcpThreadStatusTrigger, readonly ThreadStatus[]>>> = {
  'sign-in': STATUSES.filter((s) => s !== 'auth_required'),
  'sign-in-failed': STATUSES.filter((s) => s !== 'authenticating'),
  'permission-requested': STATUSES.filter((s) => s !== 'running'),
  'permission-settled': STATUSES.filter((s) => s !== 'awaiting_permission'),
  'turn-ended': ['exited', 'error'],
  'agent-exited': ['error'],
  'connection-closed': ['exited', 'error'],
  'connection-failed': ['exited', 'error'],
};

describe('the thread status machine', () => {
  test('every trigger from every status either stays or lands on the status it names', () => {
    const walked = TRIGGERS.flatMap((trigger) =>
      STATUSES.map((from) => ({ trigger, from, step: stepAcpThreadStatus(from, trigger) })),
    );
    expect(walked).toHaveLength(20 * 9);
    for (const { trigger, from, step } of walked) {
      const expected = (STAYS[trigger] ?? []).includes(from)
        ? { kind: 'stay' }
        : { kind: 'move', to: TARGETS[trigger] };
      expect(step, `${trigger} from ${from}`).toEqual(expected);
    }
  });

  test('a late exit or a closed connection never replaces a failure already reported', () => {
    expect(stepAcpThreadStatus('error', 'agent-exited')).toEqual({ kind: 'stay' });
    expect(stepAcpThreadStatus('error', 'connection-closed')).toEqual({ kind: 'stay' });
    expect(stepAcpThreadStatus('exited', 'connection-failed')).toEqual({ kind: 'stay' });
    expect(stepAcpThreadStatus('auth_required', 'agent-exited')).toEqual({
      kind: 'move',
      to: 'exited',
    });
  });

  test('a turn that ends after the agent exited or failed leaves that status in place', () => {
    expect(stepAcpThreadStatus('exited', 'turn-ended')).toEqual({ kind: 'stay' });
    expect(stepAcpThreadStatus('error', 'turn-ended')).toEqual({ kind: 'stay' });
    expect(stepAcpThreadStatus('running', 'turn-ended')).toEqual({ kind: 'move', to: 'ready' });
  });

  test('a failed prompt is reported even after the agent was seen to exit mid-turn', () => {
    expect(stepAcpThreadStatus('exited', 'prompt-failed')).toEqual({ kind: 'move', to: 'error' });
  });

  test('only a running turn can wait on a permission, and only a waiting one resumes', () => {
    expect(stepAcpThreadStatus('ready', 'permission-requested')).toEqual({ kind: 'stay' });
    expect(stepAcpThreadStatus('ready', 'permission-settled')).toEqual({ kind: 'stay' });
  });

  test('a sign-in starts only from a sign-in prompt, and a failed one re-parks only a thread still signing in', () => {
    expect(stepAcpThreadStatus('ready', 'sign-in')).toEqual({ kind: 'stay' });
    expect(stepAcpThreadStatus('exited', 'sign-in-failed')).toEqual({ kind: 'stay' });
  });

  test('a repeated sign-in prompt re-enters the prompt so the fresh notice is shown', () => {
    expect(stepAcpThreadStatus('auth_required', 'auth-required')).toEqual({
      kind: 'move',
      to: 'auth_required',
    });
  });
});
