import { describe, expect, test } from 'vitest';
import {
  compareNamespaceNames,
  NAMESPACE_SORT_KEY_VERSION,
  namespaceSortMetadata,
} from './sort-key.ts';

const corpus = [
  'file',
  'file1',
  'file01',
  'file2',
  'file10',
  'File3',
  'ábaco',
  'zebra',
  '.env',
  '10-start',
] as const;

describe('namespace sort keys', () => {
  test('sort numeric runs by value and shorter spellings before zero-padded ties', () => {
    expect(['file10', 'file01', 'file2', 'file1'].sort(compareNamespaceNames)).toEqual([
      'file1',
      'file01',
      'file2',
      'file10',
    ]);
  });

  test('produce byte keys with the same order as the canonical comparator', () => {
    const byComparator = [...corpus].sort(compareNamespaceNames);
    const byKey = [...corpus].sort((left, right) => {
      const a = namespaceSortMetadata(left);
      const b = namespaceSortMetadata(right);
      return (
        Buffer.compare(a.defaultKey, b.defaultKey) ||
        Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
      );
    });
    expect(byKey).toEqual(byComparator);
  });

  test('classify the leading character for upper-first and lower-first modes', () => {
    expect(namespaceSortMetadata('Alpha')).toMatchObject({ upperRank: 0, lowerRank: 2 });
    expect(namespaceSortMetadata('alpha')).toMatchObject({ upperRank: 2, lowerRank: 0 });
    expect(namespaceSortMetadata('.alpha')).toMatchObject({ upperRank: 1, lowerRank: 1 });
  });

  test('use UTF-8 binary order for the Unicode mode', () => {
    const names = ['z', 'A', 'a', 'Á'];
    expect(
      names.sort((left, right) =>
        Buffer.compare(
          namespaceSortMetadata(left).unicodeKey,
          namespaceSortMetadata(right).unicodeKey,
        ),
      ),
    ).toEqual(['A', 'a', 'z', 'Á']);
  });

  test('publishes a positive sort-key version for durable backfills and cursors', () => {
    expect(NAMESPACE_SORT_KEY_VERSION).toBeGreaterThan(0);
  });
});
