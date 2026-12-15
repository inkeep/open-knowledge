import { describe, expect, it } from 'vitest';
import { classifyBulk, DETECTOR_POLICY, DETECTOR_POLICY_VERSION } from './bulk-policy.ts';

function verdict(deleted: number, edited: number) {
  return classifyBulk({ deleted, edited });
}

describe('bulk detector policy constants', () => {
  it('pins version 2 with a 1,000 ms quiet interval and 4,096 dirty-path hints', () => {
    expect(DETECTOR_POLICY_VERSION).toBe(2);
    expect(DETECTOR_POLICY.version).toBe(2);
    expect(DETECTOR_POLICY.quietMs).toBe(1000);
    expect(DETECTOR_POLICY.maxDirtyPathHints).toBe(4096);
    expect(Object.isFrozen(DETECTOR_POLICY)).toBe(true);
  });
});

describe('classifyBulk', () => {
  const rows: ReadonlyArray<{
    readonly deleted: number;
    readonly edited: number;
    readonly review: boolean;
  }> = [
    { deleted: 0, edited: 0, review: false },
    { deleted: 49, edited: 0, review: false },
    { deleted: 50, edited: 0, review: true },
    { deleted: 0, edited: 49, review: false },
    { deleted: 0, edited: 50, review: true },
    { deleted: 25, edited: 24, review: false },
    { deleted: 25, edited: 25, review: true },
    { deleted: 1000, edited: 1000, review: true },
  ];

  for (const row of rows) {
    it(`${row.deleted} deleted and ${row.edited} edited -> ${row.review ? 'review' : 'ordinary'}`, () => {
      const result = verdict(row.deleted, row.edited);
      expect(result.reviewRequired).toBe(row.review);
      expect(result.counts).toEqual({ deleted: row.deleted, edited: row.edited });
      expect(result.policyVersion).toBe(DETECTOR_POLICY_VERSION);
    });
  }

  it('returns a frozen result', () => {
    const result = verdict(50, 0);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.counts)).toBe(true);
  });
});
