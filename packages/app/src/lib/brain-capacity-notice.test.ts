import { describe, expect, test } from 'vitest';
import { type BrainUsageDetails, capacityNotice, capacityPercent } from './brain-capacity-notice';

const GB = 1_000_000_000;
const STOP = 9.5 * GB;

function space(state: BrainUsageDetails['state'], usedBytes: number): BrainUsageDetails {
  return {
    state,
    usedBytes,
    sampledAt: '2026-11-08T12:00:00.000Z',
    stopBytes: STOP,
    warnAtBytes: 8.5 * GB,
    resumeBelowBytes: state === 'ok' ? null : 8 * GB,
  };
}

describe('capacityPercent', () => {
  test.each([
    { used: 8.5 * GB, percent: 89 },
    { used: 9.49 * GB, percent: 99 },
    { used: 8_549_999_999, percent: 89 },
    { used: 8_550_000_000, percent: 90 },
    { used: STOP, percent: 99 },
    { used: 10 * GB, percent: 99 },
  ])('$used of 9.5 GB reads as $percent%', ({ used, percent }) => {
    expect(capacityPercent(used, STOP)).toBe(percent);
  });
});

describe('capacityNotice', () => {
  test.each([
    { refused: false, notice: null },
    { refused: true, notice: { kind: 'full' } },
  ])(
    'with no answer from the usage read, a storage refusal ($refused) decides',
    ({ refused, notice }) => {
      expect(capacityNotice(undefined, refused)).toEqual(notice);
    },
  );

  test.each([
    { state: 'ok', used: 2 * GB, notice: null },
    { state: 'near_full', used: 8.5 * GB, notice: { kind: 'warning', percent: 89 } },
    { state: 'full', used: 9.6 * GB, notice: { kind: 'full' } },
    { state: 'full', used: 8.2 * GB, notice: { kind: 'full' } },
  ] as const)('a $state answer at $used bytes gives $notice', ({ state, used, notice }) => {
    expect(capacityNotice(space(state, used), false)).toEqual(notice);
  });

  test('a brain object still answering nearFull in its deploy window gives the warning', () => {
    expect(capacityNotice(space('nearFull', 8.5 * GB), false)).toEqual({
      kind: 'warning',
      percent: 89,
    });
  });

  test.each([
    { state: 'ok', refused: false, notice: null },
    { state: 'ok', refused: true, notice: null },
    { state: 'near_full', refused: false, notice: { kind: 'warning', percent: 92 } },
    { state: 'near_full', refused: true, notice: { kind: 'warning', percent: 92 } },
    { state: 'readOnly', refused: false, notice: { kind: 'warning', percent: 92 } },
    { state: 'readOnly', refused: true, notice: { kind: 'warning', percent: 92 } },
  ] as const)(
    'a $state answer reads the same whether a storage refusal ($refused) was seen',
    ({ state, refused, notice }) => {
      expect(capacityNotice(space(state, 8.8 * GB), refused)).toEqual(notice);
    },
  );
});
