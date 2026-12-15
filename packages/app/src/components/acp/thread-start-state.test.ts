import type { ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import {
  isStartingStatus,
  type ThreadStartOutcome,
  threadStartState,
  transitionThreadStart,
} from './thread-start-state';

const STATUSES: readonly ThreadStatus[] = [
  'installing',
  'spawning',
  'auth_required',
  'authenticating',
  'ready',
  'running',
  'awaiting_permission',
  'error',
  'exited',
];

function after(path: readonly ThreadStatus[]): ThreadStartOutcome | null {
  const [first, ...rest] = path;
  if (first === undefined) throw new Error('a path needs a first status');
  return rest.reduce(transitionThreadStart, threadStartState(first)).outcome;
}

describe('agent chat start announcement', () => {
  test('only installing, spawning and waiting on sign-in count as starting', () => {
    expect(STATUSES.filter(isStartingStatus)).toEqual([
      'installing',
      'spawning',
      'auth_required',
      'authenticating',
    ]);
  });

  for (const from of STATUSES) {
    for (const to of STATUSES) {
      if (from === to) continue;
      const expected: ThreadStartOutcome | null = isStartingStatus(from)
        ? to === 'ready'
          ? 'ready'
          : to === 'error' || to === 'exited'
            ? 'failed'
            : null
        : null;
      test(`${from} to ${to} announces ${expected ?? 'nothing'}`, () => {
        expect(after([from, to])).toBe(expected);
      });
    }
  }

  test('a status that does not change keeps the same state', () => {
    const state = threadStartState('spawning');
    expect(transitionThreadStart(state, 'spawning')).toBe(state);
  });

  test('a ready start is announced once, not again when a later turn ends', () => {
    expect(after(['spawning', 'ready', 'running'])).toBeNull();
    expect(after(['spawning', 'ready', 'running', 'ready'])).toBeNull();
  });

  test('a failed start stays announced while the thread stays stopped', () => {
    expect(after(['spawning', 'error', 'exited'])).toBe('failed');
    expect(after(['ready', 'error', 'exited'])).toBeNull();
  });

  test('a start that pauses for sign-in still announces when it becomes ready', () => {
    expect(after(['spawning', 'auth_required', 'authenticating', 'ready'])).toBe('ready');
  });
});
