import type { ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import {
  refuseThreadCommand,
  type ThreadCommand,
  type ThreadCommandState,
  type ThreadPhase,
  type ThreadRestart,
} from './thread-command-state.ts';

const live: ThreadCommandState = {
  phase: 'live',
  restart: 'idle',
  signingIn: false,
  status: 'ready',
  session: 'open',
};

const COMMANDS: readonly ThreadCommand[] = [
  'prompt',
  'configure',
  'resume',
  'retry',
  'sign-in',
  'delete',
  'rename',
];
const PHASES: readonly ThreadPhase[] = ['live', 'closing', 'archiving', 'archived'];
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
const RESTARTS: readonly ThreadRestart[] = ['idle', 'resuming', 'retrying'];

function every(): ThreadCommandState[] {
  return PHASES.flatMap((phase) =>
    RESTARTS.flatMap((restart) =>
      [false, true].flatMap((signingIn) =>
        STATUSES.flatMap((status) =>
          (['open', 'none'] as const).map((session) => ({
            phase,
            restart,
            signingIn,
            status,
            session,
          })),
        ),
      ),
    ),
  );
}

function reason(state: Partial<ThreadCommandState>, command: ThreadCommand) {
  return refuseThreadCommand({ ...live, ...state }, command)?.reason ?? null;
}

describe('which commands a thread accepts', () => {
  test('a live thread with an open session and nothing in flight takes a prompt, a setting and a rename', () => {
    expect(reason({}, 'prompt')).toBeNull();
    expect(reason({}, 'configure')).toBeNull();
    expect(reason({}, 'rename')).toBeNull();
  });

  test('a closing thread refuses everything but delete, which waits for the archive', () => {
    for (const command of COMMANDS) {
      expect(reason({ phase: 'closing' }, command)).toBe(
        command === 'delete' ? 'not-archived' : 'closing',
      );
    }
  });

  test('a thread already archived while its close finishes can be deleted or configured, and nothing else yet', () => {
    for (const command of COMMANDS) {
      expect(reason({ phase: 'archiving', session: 'none' }, command), command).toBe(
        command === 'delete' || command === 'configure' ? null : 'closing',
      );
    }
  });

  test('a retry in flight is named as a retry, never as a resume', () => {
    expect(refuseThreadCommand({ ...live, restart: 'retrying' }, 'prompt')).toEqual({
      reason: 'retrying',
      message: 'the thread is starting over — wait for the retry',
    });
    expect(reason({ restart: 'retrying', status: 'error' }, 'retry')).toBe('retrying');
    expect(reason({ phase: 'archived', restart: 'retrying' }, 'resume')).toBe('retrying');
    expect(
      refuseThreadCommand({ ...live, phase: 'archived', restart: 'retrying' }, 'delete'),
    ).toEqual({ reason: 'retrying', message: 'a retry is in progress' });
  });

  test('a resume in flight is named as a resume', () => {
    expect(refuseThreadCommand({ ...live, restart: 'resuming' }, 'prompt')).toEqual({
      reason: 'resuming',
      message: 'the thread is still resuming',
    });
    expect(reason({ restart: 'resuming' }, 'configure')).toBe('resuming');
    expect(reason({ phase: 'archived', restart: 'resuming' }, 'resume')).toBe('resuming');
    expect(reason({ phase: 'archived', restart: 'resuming' }, 'delete')).toBe('resuming');
  });

  test('an archived thread keeps settings for its resume and refuses live work', () => {
    expect(reason({ phase: 'archived', session: 'none' }, 'configure')).toBeNull();
    expect(reason({ phase: 'archived', session: 'none' }, 'prompt')).toBe('archived');
    expect(reason({ phase: 'archived' }, 'retry')).toBe('archived');
    expect(reason({ phase: 'archived' }, 'sign-in')).toBe('archived');
    expect(reason({ phase: 'archived' }, 'resume')).toBeNull();
    expect(reason({ phase: 'archived' }, 'delete')).toBeNull();
    expect(reason({}, 'resume')).toBe('not-archived');
    expect(reason({}, 'delete')).toBe('not-archived');
  });

  test('a retry is only for a start that failed or is waiting on a sign-in', () => {
    expect(reason({ status: 'ready' }, 'retry')).toBe('not-failed');
    expect(reason({ status: 'error', session: 'none' }, 'retry')).toBeNull();
    expect(reason({ status: 'auth_required', session: 'none' }, 'retry')).toBeNull();
    expect(reason({ status: 'authenticating', signingIn: true }, 'retry')).toBeNull();
  });

  test('a sign-in needs a thread waiting for one, and only one at a time', () => {
    expect(reason({ status: 'ready' }, 'sign-in')).toBe('not-awaiting-sign-in');
    expect(reason({ status: 'auth_required', session: 'none' }, 'sign-in')).toBeNull();
    expect(reason({ status: 'auth_required', signingIn: true }, 'sign-in')).toBe('signing-in');
    expect(reason({ status: 'auth_required', restart: 'retrying' }, 'sign-in')).toBe('retrying');
  });

  test('a prompt waits for a sign-in and needs a live session', () => {
    expect(reason({ signingIn: true }, 'prompt')).toBe('signing-in');
    expect(reason({ session: 'none' }, 'prompt')).toBe('no-session');
    expect(reason({ session: 'none' }, 'configure')).toBe('no-session');
  });

  test('every refusal over every reachable combination names a reason with a message', () => {
    const states = every();
    expect(states).toHaveLength(4 * 3 * 2 * 9 * 2);
    for (const state of states) {
      for (const command of COMMANDS) {
        const refused = refuseThreadCommand(state, command);
        if (refused === null) continue;
        expect(refused.message.length, `${command} ${JSON.stringify(state)}`).toBeGreaterThan(0);
        if (state.phase === 'closing' && command !== 'delete') {
          expect(refused.reason).toBe('closing');
        }
        if (state.phase === 'archiving') expect(refused.reason).not.toBe('not-archived');
      }
    }
  });
});
