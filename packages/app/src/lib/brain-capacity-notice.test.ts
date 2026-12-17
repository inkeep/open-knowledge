import type { MeasureUsage } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { capacityNotice, capacityPercent } from './brain-capacity-notice';

const GB = 1_000_000_000;
const LIMIT = 9.5 * GB;

function database(status: string, used: number): MeasureUsage {
  return { unit: 'bytes', used, limit: LIMIT, status };
}

describe('capacityPercent', () => {
  test.each([
    { used: 8.5 * GB, percent: 89 },
    { used: 9.49 * GB, percent: 99 },
    { used: 8_549_999_999, percent: 89 },
    { used: 8_550_000_000, percent: 90 },
    { used: LIMIT, percent: 99 },
    { used: 10 * GB, percent: 99 },
  ])('$used of 9.5 GB reads as $percent%', ({ used, percent }) => {
    expect(capacityPercent(used, LIMIT)).toBe(percent);
  });
});

describe('capacityNotice', () => {
  test.each([
    { refused: false, notice: null },
    { refused: true, notice: { kind: 'full' } },
  ])('with no database usage, a storage refusal ($refused) decides', ({ refused, notice }) => {
    expect(capacityNotice(undefined, refused)).toEqual(notice);
  });

  test.each([
    { status: 'within', used: 2 * GB, notice: null },
    { status: 'near', used: 8.5 * GB, notice: { kind: 'warning', percent: 89 } },
    { status: 'near', used: 9.3 * GB, notice: { kind: 'warning', percent: 97 } },
    { status: 'over', used: 9.6 * GB, notice: { kind: 'full' } },
  ])('a $status database at $used bytes gives $notice', ({ status, used, notice }) => {
    expect(capacityNotice(database(status, used), false)).toEqual(notice);
  });

  test('a status this client does not know reads as within', () => {
    expect(capacityNotice(database('nearly-over', 9 * GB), false)).toBeNull();
  });

  test.each(['within', 'near', 'nearly-over'])(
    'a storage refusal shows the full notice while the database usage reads %s',
    (status) => {
      expect(capacityNotice(database(status, 9.3 * GB), true)).toEqual({ kind: 'full' });
    },
  );
});
