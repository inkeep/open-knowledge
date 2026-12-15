import type { Page } from '@playwright/test';
import { afterEach, expect, test } from 'vitest';
import { MEASURES_KEPT_PER_NAME, mark } from '../../../src/lib/perf/mark';
import { landingMarkCount, waitForLandingSettled } from './landing';

const pageRunningInThisProcess = {
  evaluate: async <Arg, Result>(fn: (arg: Arg) => Result, arg: Arg): Promise<Awaited<Result>> =>
    await fn(arg),
} as unknown as Page;

afterEach(() => {
  performance.clearMeasures();
});

test('a landing whose mark rolls its name over still counts as settled', async () => {
  for (let seq = 0; seq < MEASURES_KEPT_PER_NAME; seq += 1) {
    mark('ok/landing/land', { grade: 'exact', delta: '0', seq });
  }
  const since = await landingMarkCount(pageRunningInThisProcess);
  expect(since).toBe(MEASURES_KEPT_PER_NAME);

  mark('ok/landing/land', { grade: 'near', delta: '3' });

  const settled = await waitForLandingSettled(pageRunningInThisProcess, { since, timeout: 1_000 });
  expect(settled).toEqual({ kind: 'land', grade: 'near', delta: 3 });
});

test('a landing with no new terminal mark still times out', async () => {
  mark('ok/landing/land', { grade: 'exact', delta: '0' });
  const since = await landingMarkCount(pageRunningInThisProcess);

  await expect(
    waitForLandingSettled(pageRunningInThisProcess, { since, timeout: 300 }),
  ).rejects.toThrow(/no terminal landing mark/);
});
