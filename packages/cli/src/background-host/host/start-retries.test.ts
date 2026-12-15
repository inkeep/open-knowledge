import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  createStartRetries,
  type StartRetryEvent,
  type StartStepName,
  type StartStepOutcome,
} from './start-retries.ts';

interface FakeStep {
  readonly name: StartStepName;
  readonly attempts: number[];
  clear(): void;
  hold(): void;
  release(outcome: StartStepOutcome): void;
  attempt(): Promise<StartStepOutcome>;
}

function fakeStep(name: StartStepName): FakeStep {
  const attempts: number[] = [];
  let cleared = false;
  let holding = false;
  const held: ((outcome: StartStepOutcome) => void)[] = [];
  return {
    name,
    attempts,
    clear: () => {
      cleared = true;
    },
    hold: () => {
      holding = true;
    },
    release: (outcome) => {
      holding = false;
      for (const resolve of held.splice(0)) resolve(outcome);
    },
    attempt: () => {
      attempts.push(Date.now());
      if (holding) return new Promise((resolve) => held.push(resolve));
      return Promise.resolve(cleared ? 'done' : 'passed-over');
    },
  };
}

const flushed = () => new Promise<void>((resolve) => setImmediate(resolve));

async function nextAttempt(): Promise<void> {
  await vi.advanceTimersToNextTimerAsync();
  await flushed();
}

let events: StartRetryEvent[];
const routine = () => createStartRetries({ event: (fields) => events.push(fields) });

beforeEach(() => {
  events = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

test('every step passed over at start is tried on the same attempt, and one that comes good is not tried again', async () => {
  const retries = routine();
  const listener = fakeStep('sign-in-listener');
  const port = fakeStep('usual-port');
  const naming = fakeStep('brain-naming');
  for (const step of [listener, port, naming]) retries.add(step);
  retries.begin();

  await nextAttempt();
  expect([listener, port, naming].map((step) => step.attempts.length)).toEqual([1, 1, 1]);
  expect(new Set([...listener.attempts, ...port.attempts, ...naming.attempts]).size).toBe(1);

  port.clear();
  await nextAttempt();
  expect([listener, port, naming].map((step) => step.attempts.length)).toEqual([2, 2, 2]);
  expect(events).toEqual([
    { event: 'background-host.start-step.done', step: 'usual-port', retries: 2 },
  ]);

  await nextAttempt();
  expect([listener, port, naming].map((step) => step.attempts.length)).toEqual([3, 2, 3]);
  await retries.close();
});

test('a step whose cause clears comes good at the next attempt and not before, and then nothing is left to try', async () => {
  const retries = routine();
  const listener = fakeStep('sign-in-listener');
  retries.add(listener);
  retries.begin();
  await nextAttempt();
  expect(listener.attempts).toHaveLength(1);

  listener.clear();
  await flushed();
  expect(listener.attempts, 'no attempt runs before the schedule reaches it').toHaveLength(1);
  expect(events).toEqual([]);

  await nextAttempt();
  expect(listener.attempts).toHaveLength(2);
  expect(events).toEqual([
    { event: 'background-host.start-step.done', step: 'sign-in-listener', retries: 2 },
  ]);
  expect(vi.getTimerCount(), 'the routine schedules nothing once every step is done').toBe(0);
  await retries.close();
});

test('a step whose last attempt is still running is not tried again while the others are', async () => {
  const retries = routine();
  const naming = fakeStep('brain-naming');
  const listener = fakeStep('sign-in-listener');
  retries.add(naming);
  retries.add(listener);
  retries.begin();
  naming.hold();
  await nextAttempt();
  await nextAttempt();
  await nextAttempt();
  expect(naming.attempts).toHaveLength(1);
  expect(listener.attempts).toHaveLength(3);

  naming.release('passed-over');
  await flushed();
  await nextAttempt();
  expect(naming.attempts).toHaveLength(2);
  expect(listener.attempts).toHaveLength(4);
  await retries.close();
});

test('nothing is tried before the process is serving or after it stops, and stopping waits for an attempt still running', async () => {
  const retries = routine();
  const naming = fakeStep('brain-naming');
  retries.add(naming);
  expect(vi.getTimerCount()).toBe(0);

  retries.begin();
  naming.hold();
  await nextAttempt();
  expect(naming.attempts).toHaveLength(1);

  let closed = false;
  const closing = retries.close().then(() => {
    closed = true;
  });
  await flushed();
  expect(vi.getTimerCount()).toBe(0);
  expect(closed, 'stopping waits for the attempt still running').toBe(false);

  naming.release('passed-over');
  await closing;
  const addedAfterStop = fakeStep('usual-port');
  retries.add(addedAfterStop);
  retries.begin();
  await vi.runAllTimersAsync();
  expect(naming.attempts).toHaveLength(1);
  expect(addedAfterStop.attempts).toHaveLength(0);
});

test('a step that does not come good is tried for as long as the process runs, at waits that grow and then hold', async () => {
  const retries = routine();
  const listener = fakeStep('sign-in-listener');
  const begunAt = Date.now();
  retries.add(listener);
  retries.begin();
  const attempts = 24;
  for (let attempt = 0; attempt < attempts; attempt++) await nextAttempt();

  expect(listener.attempts).toHaveLength(attempts);
  const times = [begunAt, ...listener.attempts];
  const waits = times.slice(1).map((at, index) => at - times[index]);
  expect(waits.every((wait) => wait > 0)).toBe(true);
  expect(waits.every((wait, index) => index === 0 || wait >= waits[index - 1])).toBe(true);
  const longest = Math.max(...waits);
  expect(waits[0]).toBeLessThan(longest);
  expect(waits.slice(-attempts / 2).every((wait) => wait === longest)).toBe(true);
  await retries.close();
});

test('a step passed over again after every step came good is tried after the shortest wait again', async () => {
  const retries = routine();
  const naming = fakeStep('brain-naming');
  const begunAt = Date.now();
  retries.add(naming);
  retries.begin();
  await nextAttempt();
  const firstWait = naming.attempts[0] - begunAt;
  for (let attempt = 0; attempt < 6; attempt++) await nextAttempt();
  naming.clear();
  await nextAttempt();
  expect(vi.getTimerCount()).toBe(0);

  const quietAt = Date.now();
  const tried = naming.attempts.length;
  retries.add(naming);
  await nextAttempt();
  expect(naming.attempts).toHaveLength(tried + 1);
  expect(naming.attempts.at(-1)).toBe(quietAt + firstWait);
  expect(events.at(-1)).toEqual({
    event: 'background-host.start-step.done',
    step: 'brain-naming',
    retries: 1,
  });
  await retries.close();
});
