import { describe, expect, test } from 'vitest';
import {
  decimalByteSizeParts,
  fileSizeParts,
  formatDecimalByteSize,
  formatFileSize,
} from './file-size.ts';

describe('formatFileSize', () => {
  test.each([
    [NaN, ''],
    [Infinity, ''],
    [-Infinity, ''],
    [-1, ''],
    [-1024, ''],

    [0, '0 B'],
    [1, '1 B'],
    [512, '512 B'],
    [1023, '1023 B'],

    [1024, '1 KiB'],
    [1024 ** 2, '1 MiB'],
    [1024 ** 3, '1 GiB'],
    [1024 ** 4, '1 TiB'],

    [1024 ** 5, '1024 TiB'],

    [1024 * 320, '320 KiB'],
    [1024 * 1.5, '1.5 KiB'],
    [1024 * 1.25, '1.3 KiB'],

    [909_312, '888 KiB'],
    [1_258_291, '1.2 MiB'],
    [48_234_567, '46 MiB'],
  ])('formatFileSize(%p) → %p', (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected);
  });
});

describe('formatDecimalByteSize', () => {
  test.each([
    [Number.NaN, ''],
    [-1, ''],
    [0, '0 B'],
    [999, '999 B'],
    [1000, '1 KB'],
    [1500, '1.5 KB'],
    [999_949, '999.9 KB'],
    [999_950, '1 MB'],
    [20_000_000, '20 MB'],
    [80_000_000_000, '80 GB'],
    [99_500_000_000, '99.5 GB'],
    [100_000_000_000, '100 GB'],
    [2_500_000_000_000, '2.5 TB'],
    [5_000_000_000_000_000, '5000 TB'],
  ])('formatDecimalByteSize(%p) → %p', (bytes, expected) => {
    expect(formatDecimalByteSize(bytes)).toBe(expected);
  });

  test.each([
    [26_200, 'es', '26,2 KB'],
    [1500, 'fr', '1,5 KB'],
    [1500, 'en', '1.5 KB'],
    [999_950, 'de', '1 MB'],
    [100_000_000_000, 'es', '100 GB'],
    [26_200, '', '26.2 KB'],
  ])('formatDecimalByteSize(%p, %p) → %p', (bytes, locale, expected) => {
    expect(formatDecimalByteSize(bytes, locale)).toBe(expected);
  });
});

describe('formatFileSize with a locale', () => {
  test.each([
    [1536, 'es', '1,5 KiB'],
    [1536, 'en', '1.5 KiB'],
    [512, 'fr', '512 B'],
  ])('formatFileSize(%p, %p) → %p', (bytes, locale, expected) => {
    expect(formatFileSize(bytes, locale)).toBe(expected);
  });
});

describe('fileSizeParts and decimalByteSizeParts', () => {
  test.each([
    [2_202_010, 'fr', { value: '2,1', unit: 'MiB' }],
    [2_202_010, 'en', { value: '2.1', unit: 'MiB' }],
    [524_288, 'fr', { value: '512', unit: 'KiB' }],
    [1023, 'fr', { value: '1 023', unit: 'B' }],
    [1023, undefined, { value: '1023', unit: 'B' }],
    [-1, 'fr', undefined],
  ])('fileSizeParts(%p, %p) → %o', (bytes, locale, expected) => {
    expect(fileSizeParts(bytes, locale)).toEqual(expected);
  });

  test.each([
    [20_000_000, 'fr', { value: '20', unit: 'MB' }],
    [1500, 'fr', { value: '1,5', unit: 'KB' }],
    [Number.NaN, 'fr', undefined],
  ])('decimalByteSizeParts(%p, %p) → %o', (bytes, locale, expected) => {
    expect(decimalByteSizeParts(bytes, locale)).toEqual(expected);
  });
});
