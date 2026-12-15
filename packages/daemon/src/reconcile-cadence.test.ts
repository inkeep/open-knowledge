import { expect, test } from 'vitest';
import { type SafetyPollState, safetyPollBase } from './reconcile-cadence.ts';

const ladder = [2_000, 10_000, 30_000, 120_000, 300_000];

function state(overrides: Partial<SafetyPollState>): SafetyPollState {
  return {
    baseMs: 60_000,
    liveMs: 600_000,
    feedLive: true,
    pingLiveness: true,
    listFailures: 0,
    ladder,
    ...overrides,
  };
}

test.each([
  { name: 'a live feed under ping liveness', overrides: {}, expected: 600_000 },
  {
    name: 'a live feed without ping liveness',
    overrides: { pingLiveness: false },
    expected: 60_000,
  },
  { name: 'a dropped feed under ping liveness', overrides: { feedLive: false }, expected: 60_000 },
  {
    name: 'a dropped feed without ping liveness',
    overrides: { feedLive: false, pingLiveness: false },
    expected: 60_000,
  },
  { name: 'a live interval shorter than the base', overrides: { liveMs: 1_000 }, expected: 60_000 },
  { name: 'one listing failure', overrides: { listFailures: 1 }, expected: 2_000 },
  { name: 'two listing failures', overrides: { listFailures: 2 }, expected: 10_000 },
  { name: 'three listing failures', overrides: { listFailures: 3 }, expected: 30_000 },
  { name: 'four listing failures', overrides: { listFailures: 4 }, expected: 60_000 },
  { name: 'five listing failures', overrides: { listFailures: 5 }, expected: 60_000 },
  { name: 'six listing failures', overrides: { listFailures: 6 }, expected: 60_000 },
  {
    name: 'listing failures on a dropped feed',
    overrides: { listFailures: 2, feedLive: false },
    expected: 10_000,
  },
])('the safety poll waits $expected ms for $name', ({ overrides, expected }) => {
  expect(safetyPollBase(state(overrides))).toBe(expected);
});
