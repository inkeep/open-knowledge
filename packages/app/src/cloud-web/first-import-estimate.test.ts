import { describe, expect, test } from 'vitest';
import {
  estimateImportRemainingMs,
  importProgressPercent,
  nextImportRateSample,
} from './first-import-estimate';

const importing = { phase: 'importing', done: 3120, total: 8843 } as const;

describe('import progress arithmetic', () => {
  test('overall percent advances monotonically across phases', () => {
    const steps = [
      importProgressPercent({ phase: 'scanning', done: 0, total: 0 }),
      importProgressPercent({ phase: 'importing', done: 0, total: 10 }),
      importProgressPercent({ phase: 'importing', done: 10, total: 10 }),
      importProgressPercent({ phase: 'verifying', done: 5, total: 10 }),
      importProgressPercent({ phase: 'activating', done: 0, total: 0 }),
    ];
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    expect(steps[0]).toBe(0);
    expect(steps.at(-1)).toBeLessThanOrEqual(100);
  });

  test('no estimate until enough time and documents have passed', () => {
    expect(estimateImportRemainingMs(importing, null, 10_000)).toBeNull();
    expect(estimateImportRemainingMs(importing, { at: 0, done: 3110 }, 60_000)).toBeNull();
    expect(estimateImportRemainingMs(importing, { at: 0, done: 120 }, 1_000)).toBeNull();
    expect(estimateImportRemainingMs(importing, { at: 0, done: 120 }, 60_000)).toBeGreaterThan(0);
  });

  test('the rate sample starts with importing and resets outside it', () => {
    const first = nextImportRateSample(null, importing, 5);
    expect(first).toEqual({ at: 5, done: 3120 });
    expect(nextImportRateSample(first, { ...importing, done: 4000 }, 9)).toBe(first);
    expect(nextImportRateSample(first, { phase: 'verifying', done: 1, total: 2 }, 9)).toBeNull();
  });
});
