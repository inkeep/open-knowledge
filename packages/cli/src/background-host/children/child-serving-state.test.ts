import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { BRAIN_SERVER_FOLDER_GONE_EXIT_CODE } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  CHILD_CRASH_LOOP_REASON,
  CHILD_CRASH_WINDOW_MS,
  CHILD_STOPPED,
  type ChildEvent,
  type ChildEventKind,
  type ChildLifecycle,
  type ChildServing,
  childExitKind,
  childOwner,
  childReason,
  childUrl,
  crashPauseLeft,
  holderPid,
  type SpawnedServer,
  spawnedServer,
  stepChild,
} from './child-serving-state.ts';

function server(pid: number): SpawnedServer {
  const child = Object.assign(new EventEmitter(), { pid }) as unknown as ChildProcess;
  return { child, startedAt: '2026-11-17T00:00:00.000Z' };
}

const first = server(101);
const second = server(202);
const url = 'http://127.0.0.1:4100';
const adoptedHolder = { kind: 'adopted', pid: 303, startedAt: '2026-11-16T00:00:00.000Z' } as const;

const SERVINGS = {
  stopped: { kind: 'stopped', reason: null },
  'stopped with a reason': { kind: 'stopped', reason: 'code 1' },
  starting: { kind: 'starting', server: first },
  'running, spawned': { kind: 'running', holder: { kind: 'spawned', server: first }, url },
  'running, adopted': { kind: 'running', holder: adoptedHolder, url },
  crashed: { kind: 'crashed', reason: CHILD_CRASH_LOOP_REASON },
} as const satisfies Record<string, ChildServing>;

type ServingLabel = keyof typeof SERVINGS;

const AT = 10 * CHILD_CRASH_WINDOW_MS;
const EVENTS: Record<ChildEventKind, ChildEvent> = {
  spawned: { kind: 'spawned', server: second },
  ready: {
    kind: 'ready',
    holder: { kind: 'spawned', server: second },
    url: 'http://127.0.0.1:4200',
  },
  released: { kind: 'released' },
  failed: { kind: 'failed', how: 'code 7', at: AT },
  'holder-stopping': { kind: 'holder-stopping', reason: 'an older server is still shutting down' },
  'holder-gone': { kind: 'holder-gone' },
  'pause-ended': { kind: 'pause-ended' },
};

const lifecycle = (serving: ChildServing): ChildLifecycle => ({ serving, crashes: [AT - 1] });

const STARTING_SECOND: ChildServing = { kind: 'starting', server: second };
const RUNNING_SECOND: ChildServing = {
  kind: 'running',
  holder: { kind: 'spawned', server: second },
  url: 'http://127.0.0.1:4200',
};
const STOPPED: ChildServing = { kind: 'stopped', reason: null };
const FAILED: ChildServing = { kind: 'stopped', reason: 'code 7' };
const HOLDER_STOPPING: ChildServing = {
  kind: 'stopped',
  reason: 'an older server is still shutting down',
};

type Expected = ChildServing | 'unchanged' | 'cleared';

const EXPECTED: Record<ChildEventKind, Record<ServingLabel, Expected>> = {
  spawned: {
    stopped: STARTING_SECOND,
    'stopped with a reason': STARTING_SECOND,
    starting: STARTING_SECOND,
    'running, spawned': STARTING_SECOND,
    'running, adopted': STARTING_SECOND,
    crashed: STARTING_SECOND,
  },
  ready: {
    stopped: RUNNING_SECOND,
    'stopped with a reason': RUNNING_SECOND,
    starting: RUNNING_SECOND,
    'running, spawned': RUNNING_SECOND,
    'running, adopted': RUNNING_SECOND,
    crashed: RUNNING_SECOND,
  },
  released: {
    stopped: STOPPED,
    'stopped with a reason': STOPPED,
    starting: STOPPED,
    'running, spawned': STOPPED,
    'running, adopted': STOPPED,
    crashed: STOPPED,
  },
  failed: {
    stopped: FAILED,
    'stopped with a reason': FAILED,
    starting: FAILED,
    'running, spawned': FAILED,
    'running, adopted': FAILED,
    crashed: FAILED,
  },
  'holder-stopping': {
    stopped: HOLDER_STOPPING,
    'stopped with a reason': HOLDER_STOPPING,
    starting: 'unchanged',
    'running, spawned': 'unchanged',
    'running, adopted': 'unchanged',
    crashed: 'unchanged',
  },
  'holder-gone': {
    stopped: 'unchanged',
    'stopped with a reason': 'unchanged',
    starting: 'unchanged',
    'running, spawned': 'unchanged',
    'running, adopted': STOPPED,
    crashed: 'unchanged',
  },
  'pause-ended': {
    stopped: 'unchanged',
    'stopped with a reason': 'unchanged',
    starting: 'unchanged',
    'running, spawned': 'unchanged',
    'running, adopted': 'unchanged',
    crashed: 'cleared',
  },
};

describe('the brain server child transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([serving, expected]) =>
        [event as ChildEventKind, serving as ServingLabel, expected] as const,
    ),
  );

  test('covers every event in every serving state', () => {
    expect(cells).toHaveLength(Object.keys(EVENTS).length * Object.keys(SERVINGS).length);
  });

  test.each(cells)('%s while %s', (event, label, expected) => {
    const before = lifecycle(SERVINGS[label]);
    const after = stepChild(before, EVENTS[event]);
    if (expected === 'unchanged') {
      expect(after).toBe(before);
      return;
    }
    if (expected === 'cleared') {
      expect(after).toEqual(CHILD_STOPPED);
      return;
    }
    expect(after.serving).toEqual(expected);
    expect(after.crashes).toEqual(event === 'failed' ? [AT - 1, AT] : before.crashes);
  });
});

describe('the crash breaker', () => {
  const failAt = (state: ChildLifecycle, at: number) =>
    stepChild(state, { kind: 'failed', how: `code ${at}`, at });

  test('a third unexpected exit inside the window pauses the brain', () => {
    let state = CHILD_STOPPED;
    state = failAt(state, 1_000);
    state = failAt(state, 2_000);
    expect(state.serving).toEqual({ kind: 'stopped', reason: 'code 2000' });
    state = failAt(state, 3_000);
    expect(state).toEqual({
      serving: { kind: 'crashed', reason: CHILD_CRASH_LOOP_REASON },
      crashes: [1_000, 2_000, 3_000],
    });
  });

  test('exits older than the window no longer count', () => {
    let state = CHILD_STOPPED;
    state = failAt(state, 0);
    state = failAt(state, 1_000);
    state = failAt(state, CHILD_CRASH_WINDOW_MS);
    expect(state).toEqual({
      serving: { kind: 'stopped', reason: `code ${CHILD_CRASH_WINDOW_MS}` },
      crashes: [1_000, CHILD_CRASH_WINDOW_MS],
    });
  });

  test('the pause lasts until the window has passed since the latest exit', () => {
    expect(crashPauseLeft([1_000, 2_000, 3_000], 3_000)).toBe(CHILD_CRASH_WINDOW_MS);
    expect(crashPauseLeft([1_000, 2_000, 3_000], 3_000 + CHILD_CRASH_WINDOW_MS)).toBe(0);
  });
});

test.each([
  [{ stopping: true, superseded: true, beforeReady: true, code: 1, signal: null }, 'stopping'],
  [{ stopping: false, superseded: true, beforeReady: false, code: 1, signal: null }, 'superseded'],
  [{ stopping: false, superseded: false, beforeReady: false, code: 0, signal: null }, 'clean'],
  [{ stopping: false, superseded: false, beforeReady: true, code: 0, signal: null }, 'failed'],
  [
    { stopping: false, superseded: false, beforeReady: false, code: null, signal: 'SIGKILL' },
    'failed',
  ],
  [{ stopping: false, superseded: false, beforeReady: false, code: 1, signal: null }, 'failed'],
  [
    {
      stopping: false,
      superseded: false,
      beforeReady: false,
      code: BRAIN_SERVER_FOLDER_GONE_EXIT_CODE,
      signal: null,
    },
    'folder-gone',
  ],
  [
    {
      stopping: false,
      superseded: false,
      beforeReady: true,
      code: BRAIN_SERVER_FOLDER_GONE_EXIT_CODE,
      signal: null,
    },
    'folder-gone',
  ],
  [
    {
      stopping: true,
      superseded: false,
      beforeReady: false,
      code: BRAIN_SERVER_FOLDER_GONE_EXIT_CODE,
      signal: null,
    },
    'stopping',
  ],
] as const)('an exit %o is %s', (exit, kind) => {
  expect(childExitKind(exit)).toBe(kind);
});

test.each([
  ['stopped', undefined, undefined, null, undefined, undefined],
  ['stopped with a reason', undefined, undefined, null, undefined, 'code 1'],
  ['starting', first, 101, null, undefined, undefined],
  ['running, spawned', first, 101, 'spawned', url, undefined],
  ['running, adopted', undefined, 303, 'adopted', url, undefined],
  ['crashed', undefined, undefined, null, undefined, CHILD_CRASH_LOOP_REASON],
] as const)('what %s reports', (label, spawned, pid, owner, address, reason) => {
  const serving = SERVINGS[label];
  expect(spawnedServer(serving)).toBe(spawned);
  expect(holderPid(serving)).toBe(pid);
  expect(childOwner(serving)).toBe(owner);
  expect(childUrl(serving)).toBe(address);
  expect(childReason(serving)).toBe(reason);
});
