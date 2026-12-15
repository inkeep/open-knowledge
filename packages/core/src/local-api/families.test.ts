import { describe, expect, test } from 'vitest';
import { mergeOperationFamilies } from './families.ts';

describe('mergeOperationFamilies', () => {
  test('keeps every operation of two disjoint families', () => {
    expect(mergeOperationFamilies({ targets: 1 }, { restore: 2 })).toEqual({
      targets: 1,
      restore: 2,
    });
  });

  test('refuses an operation both families define', () => {
    const first: Record<string, number> = { restore: 1 };
    expect(() => mergeOperationFamilies(first, { restore: 2 } as never)).toThrow(
      'Operations defined in both families: restore.',
    );
  });
});
