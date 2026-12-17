import { describe, expect, test } from 'vitest';
import {
  stepThreadList,
  THREAD_LIST_TRANSITIONS,
  type ThreadListEvent,
  type ThreadListEventKind,
  type ThreadListRead,
  type ThreadListRefusal,
  type ThreadListState,
  type ThreadListStateKind,
} from './thread-list-machine';
import {
  EVENTS,
  fresh,
  kept,
  paged,
  refused,
  STATES,
  stored,
  unavailable,
} from './thread-list-machine.test-helper';

type Expected =
  | { readonly next: ThreadListState; readonly read: ThreadListRead }
  | 'stay'
  | ThreadListRefusal;

const idle = { next: { kind: 'idle' }, read: 'end' } as const;

const EXPECTED: Record<ThreadListEventKind, Record<ThreadListStateKind, Expected>> = {
  load: {
    idle: { next: { kind: 'loading' }, read: 'begin' },
    loading: 'stay',
    'loading-restarted': 'stay',
    'loading-trailed': 'stay',
    ready: 'stay',
    refreshing: 'stay',
    'refreshing-restarted': 'stay',
    'refreshing-trailed': 'stay',
    failed: 'stay',
    cached: 'stay',
    'cached-restarted': 'stay',
    'cached-trailed': 'stay',
  },
  refresh: {
    idle: { next: { kind: 'loading' }, read: 'begin' },
    loading: { next: { kind: 'loading-restarted' }, read: 'begin' },
    'loading-restarted': { next: { kind: 'loading-trailed' }, read: 'keep' },
    'loading-trailed': 'stay',
    ready: { next: { kind: 'refreshing', threads: kept, failure: null }, read: 'begin' },
    refreshing: {
      next: { kind: 'refreshing-restarted', threads: kept, failure: null },
      read: 'begin',
    },
    'refreshing-restarted': {
      next: { kind: 'refreshing-trailed', threads: kept, failure: unavailable },
      read: 'keep',
    },
    'refreshing-trailed': 'stay',
    failed: { next: { kind: 'refreshing', threads: kept, failure: unavailable }, read: 'begin' },
    cached: { next: { kind: 'cached-restarted', threads: kept }, read: 'begin' },
    'cached-restarted': { next: { kind: 'cached-trailed', threads: kept }, read: 'keep' },
    'cached-trailed': 'stay',
  },
  'read-succeeded': {
    idle: 'no-read-in-flight',
    loading: { next: { kind: 'ready', threads: fresh }, read: 'end' },
    'loading-restarted': { next: { kind: 'ready', threads: fresh }, read: 'end' },
    'loading-trailed': {
      next: { kind: 'refreshing', threads: fresh, failure: null },
      read: 'begin',
    },
    ready: 'no-read-in-flight',
    refreshing: { next: { kind: 'ready', threads: fresh }, read: 'end' },
    'refreshing-restarted': { next: { kind: 'ready', threads: fresh }, read: 'end' },
    'refreshing-trailed': {
      next: { kind: 'refreshing', threads: fresh, failure: null },
      read: 'begin',
    },
    failed: 'no-read-in-flight',
    cached: { next: { kind: 'ready', threads: fresh }, read: 'end' },
    'cached-restarted': { next: { kind: 'ready', threads: fresh }, read: 'end' },
    'cached-trailed': {
      next: { kind: 'refreshing', threads: fresh, failure: null },
      read: 'begin',
    },
  },
  'read-failed': {
    idle: 'no-read-in-flight',
    loading: { next: { kind: 'failed', threads: [], failure: refused }, read: 'end' },
    'loading-restarted': { next: { kind: 'failed', threads: [], failure: refused }, read: 'end' },
    'loading-trailed': {
      next: { kind: 'refreshing', threads: [], failure: refused },
      read: 'begin',
    },
    ready: 'no-read-in-flight',
    refreshing: { next: { kind: 'failed', threads: kept, failure: refused }, read: 'end' },
    'refreshing-restarted': {
      next: { kind: 'failed', threads: kept, failure: refused },
      read: 'end',
    },
    'refreshing-trailed': {
      next: { kind: 'refreshing', threads: kept, failure: refused },
      read: 'begin',
    },
    failed: 'no-read-in-flight',
    cached: { next: { kind: 'failed', threads: [], failure: refused }, read: 'end' },
    'cached-restarted': {
      next: { kind: 'failed', threads: [], failure: refused },
      read: 'end',
    },
    'cached-trailed': {
      next: { kind: 'refreshing', threads: [], failure: refused },
      read: 'begin',
    },
  },
  'read-superseded': {
    idle: 'superseded-read',
    loading: 'superseded-read',
    'loading-restarted': 'superseded-read',
    'loading-trailed': 'superseded-read',
    ready: 'superseded-read',
    refreshing: 'superseded-read',
    'refreshing-restarted': 'superseded-read',
    'refreshing-trailed': 'superseded-read',
    failed: 'superseded-read',
    cached: 'superseded-read',
    'cached-restarted': 'superseded-read',
    'cached-trailed': 'superseded-read',
  },
  reset: {
    idle: 'stay',
    loading: idle,
    'loading-restarted': idle,
    'loading-trailed': idle,
    ready: idle,
    refreshing: idle,
    'refreshing-restarted': idle,
    'refreshing-trailed': idle,
    failed: idle,
    cached: idle,
    'cached-restarted': idle,
    'cached-trailed': idle,
  },
  restore: {
    idle: 'stay',
    loading: { next: { kind: 'cached', threads: stored }, read: 'keep' },
    'loading-restarted': { next: { kind: 'cached-restarted', threads: stored }, read: 'keep' },
    'loading-trailed': { next: { kind: 'cached-trailed', threads: stored }, read: 'keep' },
    ready: 'stay',
    refreshing: 'stay',
    'refreshing-restarted': 'stay',
    'refreshing-trailed': 'stay',
    failed: 'stay',
    cached: { next: { kind: 'cached', threads: [...kept, ...stored] }, read: 'keep' },
    'cached-restarted': {
      next: { kind: 'cached-restarted', threads: [...kept, ...stored] },
      read: 'keep',
    },
    'cached-trailed': {
      next: { kind: 'cached-trailed', threads: [...kept, ...stored] },
      read: 'keep',
    },
  },
  'read-paged': {
    idle: 'stay',
    loading: { next: { kind: 'cached', threads: paged }, read: 'keep' },
    'loading-restarted': { next: { kind: 'cached-restarted', threads: paged }, read: 'keep' },
    'loading-trailed': { next: { kind: 'cached-trailed', threads: paged }, read: 'keep' },
    ready: 'stay',
    refreshing: 'stay',
    'refreshing-restarted': 'stay',
    'refreshing-trailed': 'stay',
    failed: 'stay',
    cached: { next: { kind: 'cached', threads: [...paged, ...kept] }, read: 'keep' },
    'cached-restarted': {
      next: { kind: 'cached-restarted', threads: [...paged, ...kept] },
      read: 'keep',
    },
    'cached-trailed': {
      next: { kind: 'cached-trailed', threads: [...paged, ...kept] },
      read: 'keep',
    },
  },
};

describe('the thread-list load machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(THREAD_LIST_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(THREAD_LIST_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ThreadListEventKind,
    Record<ThreadListStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [ThreadListStateKind, Expected][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const { step, next } = stepThreadList(STATES[stateKind], EVENTS[eventKind]);
        if (expected === 'stay') {
          expect(step).toEqual({ kind: 'stay' });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        if (typeof expected === 'string') {
          expect(step).toEqual({ kind: 'refuse', refusal: expected });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        expect(step).toEqual({ kind: 'move', to: expected.next.kind, read: expected.read });
        expect(next).toEqual(expected.next);
      });
    }
  }

  test('a refresh restarts a read at most once before that read must publish', () => {
    let state: ThreadListState = { kind: 'idle' };
    const reads: ThreadListRead[] = [];
    for (let request = 0; request < 5; request += 1) {
      const { step, next } = stepThreadList(state, { kind: 'refresh' });
      if (step.kind === 'move') reads.push(step.read);
      state = next;
    }
    expect(reads).toEqual(['begin', 'begin', 'keep']);
    expect(state.kind).toBe('loading-trailed');
  });

  test('a cached list shows only while the first read is out, and that read replaces it', () => {
    let state: ThreadListState = { kind: 'idle' };
    for (const event of [{ kind: 'load' }, { kind: 'restore', threads: stored }] as const)
      state = stepThreadList(state, event).next;
    expect(state).toEqual({ kind: 'cached', threads: stored });

    state = stepThreadList(state, { kind: 'read-succeeded', threads: fresh }).next;
    expect(state).toEqual({ kind: 'ready', threads: fresh });
    expect(stepThreadList(state, { kind: 'restore', threads: stored }).next).toBe(state);
  });

  test('the first page of a first read shows while the rest is read, and the answer replaces it', () => {
    let state: ThreadListState = stepThreadList({ kind: 'idle' }, { kind: 'load' }).next;
    state = stepThreadList(state, { kind: 'read-paged', threads: paged }).next;
    expect(state).toEqual({ kind: 'cached', threads: paged });
    state = stepThreadList(state, { kind: 'read-succeeded', threads: fresh }).next;
    expect(state).toEqual({ kind: 'ready', threads: fresh });
  });

  test('pages and a list restored from the device add up in either order, and a page wins a thread both have', () => {
    const [page] = paged;
    if (page === undefined) throw new Error('the paged fixture has a thread');
    const savedCopy = { ...page, status: 'resolved' as const };
    const loading = stepThreadList({ kind: 'idle' }, { kind: 'load' }).next;
    const steps = (state: ThreadListState, ...events: ThreadListEvent[]) =>
      events.reduce((at, event) => stepThreadList(at, event).next, state);

    expect(
      steps(loading, { kind: 'read-paged', threads: paged }, { kind: 'restore', threads: stored }),
    ).toEqual({ kind: 'cached', threads: [...paged, ...stored] });
    expect(
      steps(loading, { kind: 'restore', threads: stored }, { kind: 'read-paged', threads: paged }),
    ).toEqual({ kind: 'cached', threads: [...paged, ...stored] });
    expect(
      steps(
        loading,
        { kind: 'read-paged', threads: paged },
        { kind: 'restore', threads: [savedCopy] },
      ),
    ).toEqual({ kind: 'cached', threads: paged });
    expect(
      steps(
        loading,
        { kind: 'restore', threads: [savedCopy] },
        { kind: 'read-paged', threads: paged },
      ),
    ).toEqual({ kind: 'cached', threads: paged });
  });
});
