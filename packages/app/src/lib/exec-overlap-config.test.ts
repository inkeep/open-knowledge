import { expect, test } from 'vitest';
import { overlapConfig } from '../../tests/integration/exec-overlap-config.test-helper';

test('overlap defaults and an explicit replay configuration execute scenarios', () => {
  expect(overlapConfig({})).toEqual({ runs: 3, seed: 9557 });
  expect(overlapConfig({ EXEC_OVERLAP_RUNS: '20', EXEC_OVERLAP_SEED: '9557' })).toEqual({
    runs: 20,
    seed: 9557,
  });
  expect(overlapConfig({ EXEC_OVERLAP_SEED: '0' }).seed).toBe(0);
});

test.each(['', ' ', '0', '-1', 'NaN', 'Infinity', '1.5', '9007199254740992'])(
  'invalid overlap run count %j fails instead of skipping scenarios',
  (value) => {
    expect(() => overlapConfig({ EXEC_OVERLAP_RUNS: value })).toThrow('EXEC_OVERLAP_RUNS');
  },
);

test.each(['', ' ', '-1', 'NaN', 'Infinity', '1.5', '9007199254740992'])(
  'invalid overlap seed %j fails instead of changing replay order silently',
  (value) => {
    expect(() => overlapConfig({ EXEC_OVERLAP_SEED: value })).toThrow('EXEC_OVERLAP_SEED');
  },
);
