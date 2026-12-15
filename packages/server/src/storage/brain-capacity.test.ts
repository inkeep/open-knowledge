import { describe, expect, test } from 'vitest';
import {
  type BrainCapacitySnapshot,
  BrainStorageFullError,
  brainSpaceOf,
  capacityNoticeOf,
} from './brain-capacity.ts';

const SAMPLED_AT_MS = 1_700_000_000_000;
const SAMPLED_AT = '2023-11-14T22:13:20.000Z';

function snapshot(
  state: BrainCapacitySnapshot['state'],
  bytes: number,
  limitBytes: number,
): BrainCapacitySnapshot {
  return { bytes, limitBytes, ratio: bytes / limitBytes, state, sampledAt: SAMPLED_AT_MS };
}

describe('brainSpaceOf under the default 10 GB limit', () => {
  const limit = 10_000_000_000;

  test('ok and warn both answer ok with the stop and the warning point', () => {
    for (const state of ['ok', 'warn'] as const) {
      expect(brainSpaceOf(snapshot(state, 7_100_000_000, limit))).toStrictEqual({
        state: 'ok',
        usedBytes: 7_100_000_000,
        sampledAt: SAMPLED_AT,
        stopBytes: 9_500_000_000,
        warnAtBytes: 8_500_000_000,
        resumeBelowBytes: null,
      });
    }
  });

  test('critical answers near_full, resuming below 8.2 GB', () => {
    expect(brainSpaceOf(snapshot('critical', 8_600_000_000, limit))).toStrictEqual({
      state: 'near_full',
      usedBytes: 8_600_000_000,
      sampledAt: SAMPLED_AT,
      stopBytes: 9_500_000_000,
      warnAtBytes: 8_500_000_000,
      resumeBelowBytes: 8_200_000_000,
    });
  });

  test('exhausted answers full, resuming below 9.2 GB', () => {
    expect(brainSpaceOf(snapshot('exhausted', 9_300_000_000, limit))).toStrictEqual({
      state: 'full',
      usedBytes: 9_300_000_000,
      sampledAt: SAMPLED_AT,
      stopBytes: 9_500_000_000,
      warnAtBytes: 8_500_000_000,
      resumeBelowBytes: 9_200_000_000,
    });
  });
});

describe('brainSpaceOf under a lowered limit', () => {
  const limit = 4_000_001;

  test('derives every point from the limit, rounded up to whole bytes', () => {
    expect(brainSpaceOf(snapshot('critical', 3_500_000, limit))).toStrictEqual({
      state: 'near_full',
      usedBytes: 3_500_000,
      sampledAt: SAMPLED_AT,
      stopBytes: 3_800_001,
      warnAtBytes: 3_400_001,
      resumeBelowBytes: 3_280_001,
    });
    expect(brainSpaceOf(snapshot('exhausted', 3_900_000, limit))).toMatchObject({
      state: 'full',
      resumeBelowBytes: 3_680_001,
    });
  });
});

describe('capacityNoticeOf', () => {
  const limit = 10_000_000_000;

  test('ok and warn carry no notice', () => {
    expect(capacityNoticeOf(snapshot('ok', 1_000_000_000, limit))).toBeUndefined();
    expect(capacityNoticeOf(snapshot('warn', 8_400_000_000, limit))).toBeUndefined();
  });

  test('near_full states the percentage of the stop, rounded down', () => {
    expect(capacityNoticeOf(snapshot('critical', 8_550_000_000, limit))).toStrictEqual({
      state: 'near_full',
      usedBytes: 8_550_000_000,
      stopBytes: 9_500_000_000,
      resumeBelowBytes: 8_200_000_000,
      message:
        'This brain is 90% full. Ask the user to free space by deleting pages and emptying the trash in the app, or move new work to another brain.',
    });
  });

  test('near_full below its entry point, on the way down, still carries the notice', () => {
    expect(capacityNoticeOf(snapshot('critical', 8_300_000_000, limit))).toMatchObject({
      state: 'near_full',
      message: expect.stringMatching(/^This brain is 87% full\. /),
    });
  });

  test('near_full never reads 100% below the stop', () => {
    expect(capacityNoticeOf(snapshot('critical', 9_499_999_999, limit))?.message).toMatch(
      /^This brain is 99% full\. /,
    );
  });

  test('full carries the full message and the 9.2 GB resume point', () => {
    expect(capacityNoticeOf(snapshot('exhausted', 9_300_000_000, limit))).toStrictEqual({
      state: 'full',
      usedBytes: 9_300_000_000,
      stopBytes: 9_500_000_000,
      resumeBelowBytes: 9_200_000_000,
      message:
        'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.',
    });
  });

  test('a brain with no limit carries no notice', () => {
    expect(
      capacityNoticeOf({
        bytes: 123_904,
        limitBytes: Number.POSITIVE_INFINITY,
        ratio: 0,
        state: 'ok',
        sampledAt: SAMPLED_AT_MS,
      }),
    ).toBeUndefined();
  });
});

test('the storage-full refusal tells the agent to ask the user, not support', () => {
  const error = new BrainStorageFullError(
    'agent-write',
    snapshot('exhausted', 9_600_000_000, 10_000_000_000),
  );
  expect(error.message).toBe(
    'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.',
  );
});

test('a brain with no limit answers ok with null limit fields', () => {
  expect(
    brainSpaceOf({
      bytes: 123_904,
      limitBytes: Number.POSITIVE_INFINITY,
      ratio: 0,
      state: 'ok',
      sampledAt: SAMPLED_AT_MS,
    }),
  ).toStrictEqual({
    state: 'ok',
    usedBytes: 123_904,
    sampledAt: SAMPLED_AT,
    warnAtBytes: null,
    stopBytes: null,
    resumeBelowBytes: null,
  });
});
