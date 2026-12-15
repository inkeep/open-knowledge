import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createWritesFirst } from './writes-first.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const settledWithin = async (promise: Promise<number>): Promise<boolean> => {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  return settled;
};

const writesFirstAfterWork = (workMs: number, maxWaitMs = 1_000) => {
  const writesFirst = createWritesFirst({ maxWaitMs, now: () => Date.now() });
  void writesFirst.yieldToWrites();
  vi.advanceTimersByTime(workMs);
  return writesFirst;
};

test('background work goes on at once while no write is in flight', async () => {
  const writesFirst = writesFirstAfterWork(500);

  expect(await settledWithin(writesFirst.yieldToWrites())).toBe(true);
  expect(writesFirst.stats()).toEqual({ waits: 0, waitsEndedByBudget: 0, yieldedMs: 0 });
});

test('background work waits while a write is in flight and goes on when the last one ends', async () => {
  const writesFirst = writesFirstAfterWork(500);
  const endFirst = writesFirst.begin();
  const endSecond = writesFirst.begin();
  const waited = writesFirst.yieldToWrites();

  endFirst();
  expect(await settledWithin(waited)).toBe(false);
  endFirst();
  expect(await settledWithin(waited)).toBe(false);
  endSecond();
  expect(await settledWithin(waited)).toBe(true);
  expect(writesFirst.stats()).toEqual({ waits: 1, waitsEndedByBudget: 0, yieldedMs: 0 });
});

test('under writes that never stop, each wait lasts no longer than twice the work before it', async () => {
  const writesFirst = writesFirstAfterWork(300);
  writesFirst.begin();

  const first = writesFirst.yieldToWrites();
  await vi.advanceTimersByTimeAsync(599);
  expect(await settledWithin(first)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await settledWithin(first)).toBe(true);
  expect(await first).toBe(600);

  vi.advanceTimersByTime(40);
  const second = writesFirst.yieldToWrites();
  await vi.advanceTimersByTimeAsync(79);
  expect(await settledWithin(second)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await settledWithin(second)).toBe(true);

  expect(await settledWithin(writesFirst.yieldToWrites())).toBe(true);
  expect(writesFirst.stats()).toEqual({ waits: 2, waitsEndedByBudget: 2, yieldedMs: 680 });
});

test('work that starts waiting while another wait runs ends with it, so waiting at once never adds up', async () => {
  const writesFirst = writesFirstAfterWork(300);
  writesFirst.begin();

  const first = writesFirst.yieldToWrites();
  await vi.advanceTimersByTimeAsync(100);
  const joined = writesFirst.yieldToWrites();
  await vi.advanceTimersByTimeAsync(499);
  expect(await settledWithin(first)).toBe(false);
  expect(await settledWithin(joined)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await settledWithin(first)).toBe(true);
  expect(await settledWithin(joined)).toBe(true);
  expect([await first, await joined]).toEqual([600, 500]);

  expect(await settledWithin(writesFirst.yieldToWrites())).toBe(true);
  expect(writesFirst.stats()).toEqual({ waits: 2, waitsEndedByBudget: 2, yieldedMs: 600 });
});

test('the first yield goes on at once and starts counting the work, whatever ran before it', async () => {
  const writesFirst = createWritesFirst({ maxWaitMs: 1_000, now: () => Date.now() });
  vi.advanceTimersByTime(5_000);
  writesFirst.begin();

  expect(await settledWithin(writesFirst.yieldToWrites())).toBe(true);
  vi.advanceTimersByTime(30);
  const waited = writesFirst.yieldToWrites();
  await vi.advanceTimersByTimeAsync(59);
  expect(await settledWithin(waited)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await settledWithin(waited)).toBe(true);
});

test('a wait never lasts past its cap, however long the work before it', async () => {
  const writesFirst = writesFirstAfterWork(5_000);
  writesFirst.begin();
  const waited = writesFirst.yieldToWrites();

  await vi.advanceTimersByTimeAsync(999);
  expect(await settledWithin(waited)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await settledWithin(waited)).toBe(true);
});

test('closing releases every wait and later yields go on at once', async () => {
  const writesFirst = writesFirstAfterWork(500);
  writesFirst.begin();
  const waited = writesFirst.yieldToWrites();

  writesFirst.close();

  expect(await settledWithin(waited)).toBe(true);
  expect(await settledWithin(writesFirst.yieldToWrites())).toBe(true);
});
