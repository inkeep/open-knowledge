import { describe, expect, test } from 'vitest';
import {
  type ArrivalWaitEvent,
  type ArrivalWaitState,
  arrivalDeadlineRunning,
  deriveArrivalExit,
  deriveArrivalView,
  INITIAL_ARRIVAL_WAIT,
  transitionArrivalWait,
} from './arrival-access-state';

const WAITING: ArrivalWaitState = INITIAL_ARRIVAL_WAIT;
const WAITING_AFTER_RETRY: ArrivalWaitState = { kind: 'waiting', retried: true };
const SLOW: ArrivalWaitState = { kind: 'slow' };
const RETRYING: ArrivalWaitState = { kind: 'retrying', deadline: 'running' };
const RETRYING_LATE: ArrivalWaitState = { kind: 'retrying', deadline: 'passed' };

const DEADLINE: ArrivalWaitEvent = { kind: 'deadline-passed' };
const RETRY: ArrivalWaitEvent = { kind: 'retry-started' };
const SETTLED: ArrivalWaitEvent = { kind: 'retry-settled' };

describe('the wait for workspace access after arriving', () => {
  test.each([
    { from: WAITING, event: DEADLINE, to: SLOW },
    { from: WAITING, event: RETRY, to: RETRYING },
    { from: WAITING, event: SETTLED, to: WAITING },
    { from: WAITING_AFTER_RETRY, event: DEADLINE, to: SLOW },
    { from: WAITING_AFTER_RETRY, event: RETRY, to: RETRYING },
    { from: WAITING_AFTER_RETRY, event: SETTLED, to: WAITING_AFTER_RETRY },
    { from: SLOW, event: DEADLINE, to: SLOW },
    { from: SLOW, event: RETRY, to: RETRYING },
    { from: SLOW, event: SETTLED, to: SLOW },
    { from: RETRYING, event: DEADLINE, to: RETRYING_LATE },
    { from: RETRYING, event: RETRY, to: RETRYING },
    { from: RETRYING, event: SETTLED, to: WAITING_AFTER_RETRY },
    { from: RETRYING_LATE, event: DEADLINE, to: RETRYING_LATE },
    { from: RETRYING_LATE, event: RETRY, to: RETRYING_LATE },
    { from: RETRYING_LATE, event: SETTLED, to: SLOW },
  ])('$from.kind $from + $event.kind → $to.kind $to', ({ from, event, to }) => {
    expect(transitionArrivalWait(from, event)).toEqual(to);
  });

  test.each([
    { state: WAITING, running: true },
    { state: WAITING_AFTER_RETRY, running: true },
    { state: SLOW, running: false },
    { state: RETRYING, running: true },
    { state: RETRYING_LATE, running: false },
  ])('the deadline is running=$running in $state', ({ state, running }) => {
    expect(arrivalDeadlineRunning(state)).toBe(running);
  });

  test('starting again after the deadline restarts it, and a retry within it keeps it', () => {
    const retried = transitionArrivalWait(transitionArrivalWait(SLOW, RETRY), SETTLED);
    expect(arrivalDeadlineRunning(retried)).toBe(true);
    expect(transitionArrivalWait(retried, DEADLINE)).toEqual(SLOW);
  });
});

describe('what the arrival page shows', () => {
  test.each([
    { wait: WAITING, readFailed: false, view: { kind: 'waiting', retry: 'hidden' } },
    { wait: WAITING_AFTER_RETRY, readFailed: false, view: { kind: 'waiting', retry: 'offered' } },
    { wait: SLOW, readFailed: false, view: { kind: 'slow', retry: 'offered' } },
    { wait: RETRYING, readFailed: false, view: { kind: 'waiting', retry: 'pending' } },
    { wait: RETRYING_LATE, readFailed: false, view: { kind: 'slow', retry: 'pending' } },
    { wait: WAITING, readFailed: true, view: { kind: 'read-failed', retry: 'offered' } },
    {
      wait: WAITING_AFTER_RETRY,
      readFailed: true,
      view: { kind: 'read-failed', retry: 'offered' },
    },
    { wait: SLOW, readFailed: true, view: { kind: 'read-failed', retry: 'offered' } },
    { wait: RETRYING, readFailed: true, view: { kind: 'read-failed', retry: 'pending' } },
    { wait: RETRYING_LATE, readFailed: true, view: { kind: 'read-failed', retry: 'pending' } },
  ])('$wait with readFailed=$readFailed shows $view', ({ wait, readFailed, view }) => {
    expect(deriveArrivalView(wait, readFailed)).toEqual(view);
  });
});

describe('when the arrival page hands back to the router', () => {
  test.each([
    { listed: false, sessionEnded: false, exit: 'staying' },
    { listed: true, sessionEnded: false, exit: 'ready' },
    { listed: false, sessionEnded: true, exit: 'session-ended' },
    { listed: true, sessionEnded: true, exit: 'session-ended' },
  ] as const)('listed=$listed sessionEnded=$sessionEnded → $exit', ({ exit, ...facts }) => {
    expect(deriveArrivalExit(facts)).toEqual({ kind: exit });
  });
});
