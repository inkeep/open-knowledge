import { describe, expect, test } from 'vitest';
import {
  CLOUD_UPLOAD_CONCURRENT_PARTS_CEILING,
  CLOUD_UPLOAD_MIN_PART_BYTES,
} from '../constants/upload.ts';
import { normalizeUploadLimits, parseUploadMaxSize } from './limits.ts';
import { CLOUD_UPLOAD_LIMITS } from './plan.ts';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const PARTS = {
  maxSize: 64 * MIB,
  singlePartMaxSize: 6 * MIB,
  partSize: 5 * MIB,
  maxConcurrentParts: 2,
};

describe('normalizeUploadLimits', () => {
  test('passes well-formed limits through with equal values', () => {
    expect(normalizeUploadLimits(CLOUD_UPLOAD_LIMITS)).toEqual({
      maxSize: 100 * MIB,
      singlePartMaxSize: 20 * MIB,
      partSize: 8 * MIB,
      maxConcurrentParts: 2,
    });
    expect(normalizeUploadLimits(PARTS)).toEqual(PARTS);
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 20 * MIB],
    ['a string', 'limits'],
    ['an array', [64 * MIB, 6 * MIB, 5 * MIB, 2]],
    ['an empty object', {}],
  ])('rejects %s as unusable', (_label, input) => {
    expect(normalizeUploadLimits(input)).toBeNull();
  });

  test.each(['maxSize', 'singlePartMaxSize', 'partSize', 'maxConcurrentParts'])(
    'rejects limits whose %s is missing, a string, NaN or infinite',
    (field) => {
      const { [field as keyof typeof PARTS]: _dropped, ...missing } = PARTS;
      expect(normalizeUploadLimits(missing)).toBeNull();
      for (const bad of [
        String(PARTS.maxSize),
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        null,
      ]) {
        expect(normalizeUploadLimits({ ...PARTS, [field]: bad })).toBeNull();
      }
    },
  );

  test('truncates non-integer fields toward zero before clamping', () => {
    expect(
      normalizeUploadLimits({
        maxSize: 64 * MIB + 0.9,
        singlePartMaxSize: 6 * MIB + 0.5,
        partSize: 5 * MIB + 0.99,
        maxConcurrentParts: 2.7,
      }),
    ).toEqual(PARTS);
  });

  test.each([0, 0.9, -1, -64 * MIB])('rejects a maxSize of %s', (maxSize) => {
    expect(normalizeUploadLimits({ ...PARTS, maxSize })).toBeNull();
  });

  test('accepts a one-byte maxSize', () => {
    expect(normalizeUploadLimits({ ...PARTS, maxSize: 1 })).toEqual({
      ...PARTS,
      maxSize: 1,
      singlePartMaxSize: 1,
    });
  });

  test('clamps singlePartMaxSize down to maxSize', () => {
    expect(normalizeUploadLimits({ ...PARTS, singlePartMaxSize: 128 * MIB })).toEqual({
      ...PARTS,
      singlePartMaxSize: 64 * MIB,
    });
  });

  test.each([0, 0.5, -1, -6 * MIB])(
    'clamps singlePartMaxSize %s up to one byte',
    (singlePartMaxSize) => {
      expect(normalizeUploadLimits({ ...PARTS, singlePartMaxSize })).toEqual({
        ...PARTS,
        singlePartMaxSize: 1,
      });
    },
  );

  test.each([1, 0, -1, 5 * MIB - 1])(
    'clamps partSize %s up to the 5 MiB multipart minimum',
    (partSize) => {
      expect(CLOUD_UPLOAD_MIN_PART_BYTES).toBe(5 * MIB);
      expect(normalizeUploadLimits({ ...PARTS, partSize })).toEqual({
        ...PARTS,
        partSize: 5 * MIB,
      });
    },
  );

  test('keeps a partSize above the minimum', () => {
    expect(normalizeUploadLimits({ ...PARTS, partSize: 64 * MIB })).toEqual({
      ...PARTS,
      partSize: 64 * MIB,
    });
  });

  test.each([
    [0, 1],
    [-3, 1],
    [0.5, 1],
    [1, 1],
    [8, 8],
    [9, 8],
    [1000, 8],
  ])('clamps maxConcurrentParts %s into 1..8 as %s', (maxConcurrentParts, expected) => {
    expect(CLOUD_UPLOAD_CONCURRENT_PARTS_CEILING).toBe(8);
    expect(normalizeUploadLimits({ ...PARTS, maxConcurrentParts })).toEqual({
      ...PARTS,
      maxConcurrentParts: expected,
    });
  });

  test('clamps sizes past the safe-integer range down to Number.MAX_SAFE_INTEGER', () => {
    expect(
      normalizeUploadLimits({
        maxSize: 1e300,
        singlePartMaxSize: 1e300,
        partSize: 1e300,
        maxConcurrentParts: 2,
      }),
    ).toEqual({
      maxSize: Number.MAX_SAFE_INTEGER,
      singlePartMaxSize: Number.MAX_SAFE_INTEGER,
      partSize: Number.MAX_SAFE_INTEGER,
      maxConcurrentParts: 2,
    });
  });

  test('applies every clamp together on one malformed object', () => {
    expect(
      normalizeUploadLimits({
        maxSize: 24 * MIB,
        singlePartMaxSize: 48 * MIB,
        partSize: 1,
        maxConcurrentParts: 1000,
      }),
    ).toEqual({
      maxSize: 24 * MIB,
      singlePartMaxSize: 24 * MIB,
      partSize: 5 * MIB,
      maxConcurrentParts: 8,
    });
  });

  test('drops unknown keys and leaves the input untouched', () => {
    const input = {
      ...PARTS,
      singlePartMaxSize: 128 * MIB,
      uploadMode: 'parts',
      extra: { nested: true },
    };
    const before = structuredClone(input);
    const result = normalizeUploadLimits(input);
    expect(result).toStrictEqual({ ...PARTS, singlePartMaxSize: 64 * MIB });
    expect(Object.keys(result).sort()).toEqual([
      'maxConcurrentParts',
      'maxSize',
      'partSize',
      'singlePartMaxSize',
    ]);
    expect(result).not.toBe(input);
    expect(input).toStrictEqual(before);
  });
});

describe('parseUploadMaxSize', () => {
  test('reads a whole number of bytes at or above the single-part ceiling', () => {
    expect(parseUploadMaxSize(String(5 * GIB))).toBe(5 * GIB);
    expect(parseUploadMaxSize(String(20 * MIB))).toBe(20 * MIB);
  });

  test('refuses a value below the single-part ceiling', () => {
    expect(parseUploadMaxSize(String(20 * MIB - 1))).toBeNull();
    expect(parseUploadMaxSize('0')).toBeNull();
  });

  test('refuses anything that is not a plain whole number of bytes', () => {
    for (const value of ['', ' ', '5GiB', '5368709120.5', '-5368709120', '5e9', '0x140000000'])
      expect(parseUploadMaxSize(value), value).toBeNull();
    expect(parseUploadMaxSize(' 5368709120 ')).toBeNull();
    expect(parseUploadMaxSize('9007199254740993')).toBeNull();
  });
});
