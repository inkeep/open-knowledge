import { describe, expect, test } from 'vitest';
import {
  FOLDER_HOST_IDLE,
  FOLDER_HOST_TRANSITIONS,
  type FolderHostEvent,
  type FolderHostEventKind,
  type FolderHostRefusal,
  type FolderHostState,
  type FolderHostStateKind,
  folderHostAnswers,
  folderHostProcess,
  folderHostRetries,
  folderHostRetrying,
  folderHostRetryRequested,
  folderHostRunning,
  folderStartRetryDelayMs,
  stepFolderHost,
} from './folder-host-machine.ts';

type Host = 'first' | 'second';

const STATES: Record<FolderHostStateKind, FolderHostState<Host>> = {
  idle: FOLDER_HOST_IDLE,
  starting: { kind: 'starting', host: 'first', retries: 2, requested: false },
  answering: { kind: 'answering', host: 'first' },
  failing: { kind: 'failing', host: 'first' },
  'failing-retryable': { kind: 'failing-retryable', host: 'first', retries: 2 },
  'waiting-for-retry': { kind: 'waiting-for-retry', retries: 2 },
  'retry-requested': { kind: 'retry-requested' },
  'failing-retry-requested': { kind: 'failing-retry-requested', host: 'first' },
  'stopping-answering': { kind: 'stopping-answering', host: 'first' },
  stopping: { kind: 'stopping', host: 'first' },
  held: { kind: 'held', host: 'first' },
};

const EVENTS: Record<FolderHostEventKind, FolderHostEvent<Host>> = {
  forked: { kind: 'forked', host: 'second' },
  'start-failed-retryable': { kind: 'start-failed-retryable' },
  ready: { kind: 'ready' },
  'host-failed-to-start': { kind: 'host-failed-to-start' },
  'host-failed-retryable': { kind: 'host-failed-retryable' },
  'retry-requested': { kind: 'retry-requested' },
  'host-shutdown-error': { kind: 'host-shutdown-error' },
  'shutdown-posted': { kind: 'shutdown-posted' },
  'answers-withdrawn': { kind: 'answers-withdrawn' },
  'host-stopped': { kind: 'host-stopped' },
  'shutdown-pending': { kind: 'shutdown-pending' },
  'shutdown-settled': { kind: 'shutdown-settled' },
  exited: { kind: 'exited' },
  'stop-finished': { kind: 'stop-finished' },
  'retry-wait-ended': { kind: 'retry-wait-ended' },
};

type Expected = FolderHostState<Host> | 'stay' | FolderHostRefusal;
type Row = Record<FolderHostStateKind, Expected>;

const idle: FolderHostState<Host> = { kind: 'idle' };
const failing: FolderHostState<Host> = { kind: 'failing', host: 'first' };
const stopping: FolderHostState<Host> = { kind: 'stopping', host: 'first' };
const stoppingAnswering: FolderHostState<Host> = { kind: 'stopping-answering', host: 'first' };
const held: FolderHostState<Host> = { kind: 'held', host: 'first' };
const retryRequested: FolderHostState<Host> = { kind: 'retry-requested' };

const everyState = (expected: Expected): Row => ({
  idle: expected,
  starting: expected,
  answering: expected,
  failing: expected,
  'failing-retryable': expected,
  'waiting-for-retry': expected,
  'retry-requested': expected,
  'failing-retry-requested': expected,
  'stopping-answering': expected,
  stopping: expected,
  held: expected,
});

const shutdownSent: Row = {
  idle: 'no-host',
  starting: stopping,
  answering: stoppingAnswering,
  failing: 'stay',
  'failing-retryable': 'stay',
  'waiting-for-retry': 'no-host',
  'retry-requested': 'no-host',
  'failing-retry-requested': 'stay',
  'stopping-answering': 'stay',
  stopping: 'stay',
  held: 'stay',
};

const EXPECTED: Record<FolderHostEventKind, Row> = {
  forked: {
    ...everyState('host-alive'),
    idle: { kind: 'starting', host: 'second', retries: 0, requested: false },
    'waiting-for-retry': { kind: 'starting', host: 'second', retries: 2, requested: false },
    'retry-requested': { kind: 'starting', host: 'second', retries: 0, requested: true },
  },
  ready: {
    idle: 'no-host',
    starting: { kind: 'answering', host: 'first' },
    answering: 'stay',
    failing: 'stay',
    'failing-retryable': 'stay',
    'waiting-for-retry': 'no-host',
    'retry-requested': 'no-host',
    'failing-retry-requested': 'stay',
    'stopping-answering': 'stay',
    stopping: stoppingAnswering,
    held: 'stay',
  },
  'host-failed-to-start': {
    idle: 'no-host',
    starting: failing,
    answering: failing,
    failing: 'stay',
    'failing-retryable': 'stay',
    'waiting-for-retry': 'no-host',
    'retry-requested': 'no-host',
    'failing-retry-requested': 'stay',
    'stopping-answering': stopping,
    stopping: 'stay',
    held: 'stay',
  },
  'host-failed-retryable': {
    idle: 'no-host',
    starting: { kind: 'failing-retryable', host: 'first', retries: 3 },
    answering: { kind: 'failing-retryable', host: 'first', retries: 1 },
    failing: 'stay',
    'failing-retryable': 'stay',
    'waiting-for-retry': 'no-host',
    'retry-requested': 'no-host',
    'failing-retry-requested': 'stay',
    'stopping-answering': stopping,
    stopping: 'stay',
    held: 'stay',
  },
  'start-failed-retryable': {
    ...everyState('host-alive'),
    idle: { kind: 'waiting-for-retry', retries: 1 },
    'waiting-for-retry': { kind: 'waiting-for-retry', retries: 3 },
    'retry-requested': { kind: 'waiting-for-retry', retries: 1 },
  },
  'retry-requested': {
    ...everyState('stay'),
    'failing-retryable': { kind: 'failing-retry-requested', host: 'first' },
    'waiting-for-retry': retryRequested,
  },
  'host-shutdown-error': {
    idle: 'no-host',
    starting: stopping,
    answering: stopping,
    failing: 'stay',
    'failing-retryable': 'stay',
    'waiting-for-retry': 'no-host',
    'retry-requested': 'no-host',
    'failing-retry-requested': 'stay',
    'stopping-answering': stopping,
    stopping: 'stay',
    held: 'stay',
  },
  'shutdown-posted': shutdownSent,
  'answers-withdrawn': {
    idle: 'stay',
    starting: stopping,
    answering: stopping,
    failing: 'stay',
    'failing-retryable': 'stay',
    'waiting-for-retry': 'stay',
    'retry-requested': 'stay',
    'failing-retry-requested': 'stay',
    'stopping-answering': stopping,
    stopping: 'stay',
    held: 'stay',
  },
  'host-stopped': shutdownSent,
  'shutdown-pending': {
    idle: 'no-host',
    starting: held,
    answering: held,
    failing: held,
    'failing-retryable': held,
    'waiting-for-retry': 'no-host',
    'retry-requested': 'no-host',
    'failing-retry-requested': held,
    'stopping-answering': held,
    stopping: held,
    held: 'stay',
  },
  'shutdown-settled': { ...everyState('stay'), held: stopping },
  exited: {
    idle: 'stay',
    starting: idle,
    answering: idle,
    failing: idle,
    'failing-retryable': { kind: 'waiting-for-retry', retries: 2 },
    'waiting-for-retry': 'stay',
    'retry-requested': 'stay',
    'failing-retry-requested': retryRequested,
    'stopping-answering': idle,
    stopping: idle,
    held: idle,
  },
  'stop-finished': {
    idle: 'stay',
    starting: 'not-stopping',
    answering: 'not-stopping',
    failing: idle,
    'failing-retryable': idle,
    'waiting-for-retry': idle,
    'retry-requested': idle,
    'failing-retry-requested': idle,
    'stopping-answering': idle,
    stopping: idle,
    held: 'held',
  },
  'retry-wait-ended': { ...everyState('stay'), 'waiting-for-retry': idle, 'retry-requested': idle },
};

describe('the folder host transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as FolderHostEventKind, state as FolderHostStateKind, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    const tableKinds = new Set(
      Object.values(FOLDER_HOST_TRANSITIONS).flatMap((row) => Object.keys(row)),
    );
    expect(new Set(Object.values(STATES).map((state) => state.kind))).toEqual(tableKinds);
    expect(cells).toHaveLength(
      Object.keys(FOLDER_HOST_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, kind, expected) => {
    const state = STATES[kind];
    const { step, next } = stepFolderHost(state, EVENTS[event]);
    expect(step).toBe(FOLDER_HOST_TRANSITIONS[event][kind]);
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

describe('what the binding reads from the host state', () => {
  test('a process exists from the fork until it exits or the stop finishes', () => {
    expect(Object.values(STATES).map(folderHostProcess)).toEqual([
      null,
      'first',
      'first',
      'first',
      'first',
      null,
      null,
      'first',
      'first',
      'first',
      'first',
    ]);
  });

  test('a host answers once ready, and while it stops until its answers are withdrawn', () => {
    expect(Object.values(STATES).map(folderHostAnswers)).toEqual([
      false,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
      true,
      false,
      false,
    ]);
  });

  test('only a starting or answering host counts as running', () => {
    expect(Object.values(STATES).map(folderHostRunning)).toEqual([
      false,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  test('only a start after a failure that may clear counts its retries', () => {
    expect(Object.values(STATES).map(folderHostRetries)).toEqual([0, 2, 0, 0, 2, 2, 0, 0, 0, 0, 0]);
    expect(Object.values(STATES).map(folderHostRetrying)).toEqual([
      false,
      true,
      false,
      false,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  test('a Retry now counts as requested from the press until the host it started answers or fails', () => {
    expect(Object.values(STATES).map(folderHostRetryRequested)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      false,
      false,
      false,
    ]);
    const requested = stepFolderHost(STATES['retry-requested'], EVENTS.forked).next;
    expect(folderHostRetryRequested(requested)).toBe(true);
    expect(folderHostRetryRequested(stepFolderHost(requested, EVENTS.ready).next)).toBe(false);
    expect(
      folderHostRetryRequested(stepFolderHost(requested, EVENTS['host-failed-retryable']).next),
    ).toBe(false);
  });

  test('a start that failed in a way that may clear is tried again after about 1 s, doubling to a one minute cap', () => {
    const middle = () => 0.5;
    expect(
      [1, 2, 3, 4, 5, 6, 7, 8, 20].map((retries) => folderStartRetryDelayMs(retries, middle)),
    ).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });

  test('each wait is spread by up to a fifth either way around a step that doubles up to one minute', () => {
    expect(folderStartRetryDelayMs(1, () => 0)).toBe(800);
    expect(folderStartRetryDelayMs(1, () => 1)).toBe(1_200);
    expect(folderStartRetryDelayMs(6, () => 0.5)).toBe(32_000);
    expect(folderStartRetryDelayMs(7, () => 0.5)).toBe(60_000);
    expect(folderStartRetryDelayMs(8, () => 0)).toBe(48_000);
    expect(folderStartRetryDelayMs(8, () => 1)).toBe(72_000);
    expect(folderStartRetryDelayMs(20, () => 0)).toBe(48_000);
    expect(folderStartRetryDelayMs(20, () => 1)).toBe(72_000);
  });
});
