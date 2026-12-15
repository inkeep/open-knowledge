import { describe, expect, test } from 'vitest';
import { splitNulSeparatedPaths } from './git-paths.ts';

const NON_ASCII = 'hyvää yötä.md';

describe('splitNulSeparatedPaths', () => {
  test('empty input yields no paths', () => {
    expect(splitNulSeparatedPaths('')).toEqual([]);
  });

  test('drops the empty field after a trailing NUL', () => {
    expect(splitNulSeparatedPaths('a.md\0b.md\0')).toEqual(['a.md', 'b.md']);
  });

  test('preserves non-ASCII bytes verbatim', () => {
    expect(splitNulSeparatedPaths(`${NON_ASCII}\0`)).toEqual([NON_ASCII]);
  });
});
