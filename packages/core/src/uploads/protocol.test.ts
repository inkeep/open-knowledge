import { describe, expect, test } from 'vitest';
import { partsDigest, sameUploadDigest, sha256Hex, uploadDigestOf } from './digest.ts';
import { formatUploadEtag, parseUploadEtag } from './etag.ts';
import { CLOUD_UPLOAD_LIMITS, planUpload, uploadPartRange } from './plan.ts';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const PART_ONE = 'fed7f05c10bc95d597e6f8103228c4c10798b5f77215f718a854534da563dc9e';
const PART_TWO = 'ea5683cba58035f4f3b937023cba704f0be4766baca5dd4deee460bdd1091741';
const ONE_THEN_TWO = '65c7f326f1d6017f6f3bb7cf280f57514e5db59fa69ab005c602834258e50b69';
const TWO_THEN_ONE = '12064efbb4ad8828243b335d2ebcab7e7b2fb58e092adf7b585556582c4f5a9e';

const encode = (text: string) => new TextEncoder().encode(text);

describe('planUpload', () => {
  test('sends a file up to the single-part ceiling as one part of its own size', () => {
    expect(planUpload(3 * MIB, CLOUD_UPLOAD_LIMITS)).toEqual({
      ok: true,
      plan: { mode: 'single', size: 3 * MIB, partSize: 3 * MIB, partCount: 1 },
    });
    expect(planUpload(20 * MIB, CLOUD_UPLOAD_LIMITS)).toEqual({
      ok: true,
      plan: { mode: 'single', size: 20 * MIB, partSize: 20 * MIB, partCount: 1 },
    });
  });

  test('sends a file past the ceiling as 8 MiB parts with the remainder last', () => {
    const limits = { ...CLOUD_UPLOAD_LIMITS, maxSize: 5 * GIB };
    expect(planUpload(20 * MIB + 1, limits)).toEqual({
      ok: true,
      plan: { mode: 'parts', size: 20 * MIB + 1, partSize: 8 * MIB, partCount: 3 },
    });
    expect(planUpload(3 * GIB, limits)).toEqual({
      ok: true,
      plan: { mode: 'parts', size: 3 * GIB, partSize: 8 * MIB, partCount: 384 },
    });
  });

  test('grows the part size to whole MiB only when 8 MiB parts would pass 10,000 parts', () => {
    const limits = { ...CLOUD_UPLOAD_LIMITS, maxSize: 200 * GIB };
    expect(planUpload(10_000 * 8 * MIB, limits)).toEqual({
      ok: true,
      plan: { mode: 'parts', size: 10_000 * 8 * MIB, partSize: 8 * MIB, partCount: 10_000 },
    });
    expect(planUpload(100 * GIB, limits)).toEqual({
      ok: true,
      plan: { mode: 'parts', size: 100 * GIB, partSize: 11 * MIB, partCount: 9310 },
    });
  });

  test('refuses a negative size and a file above the advertised maximum', () => {
    expect(planUpload(-1, CLOUD_UPLOAD_LIMITS)).toEqual({ ok: false, reason: 'invalid-size' });
    expect(planUpload(100 * MIB + 1, CLOUD_UPLOAD_LIMITS)).toEqual({
      ok: false,
      reason: 'too-large',
    });
  });

  test('advertises a 100 MiB cap in production', () => {
    expect(planUpload(100 * MIB, CLOUD_UPLOAD_LIMITS).ok).toBe(true);
    expect(planUpload(100 * MIB + 1, CLOUD_UPLOAD_LIMITS).ok).toBe(false);
  });
});

describe('uploadPartRange', () => {
  const plan = { mode: 'parts' as const, size: 20 * MIB + 1, partSize: 8 * MIB, partCount: 3 };

  test('maps a part number to its byte range, with the remainder in the last part', () => {
    expect(uploadPartRange(plan, 1)).toEqual({ partNumber: 1, start: 0, end: 8 * MIB });
    expect(uploadPartRange(plan, 3)).toEqual({
      partNumber: 3,
      start: 16 * MIB,
      end: 20 * MIB + 1,
    });
  });

  test('has no range outside the plan', () => {
    expect(uploadPartRange(plan, 0)).toBeUndefined();
    expect(uploadPartRange(plan, 4)).toBeUndefined();
    expect(uploadPartRange(plan, 1.5)).toBeUndefined();
    expect(uploadPartRange(plan, 2)).toEqual({ partNumber: 2, start: 8 * MIB, end: 16 * MIB });
  });
});

describe('upload digests', () => {
  test('hashes bytes with SHA-256', async () => {
    expect(await sha256Hex(encode('part one'))).toBe(PART_ONE);
  });

  test('hashes the concatenated 32-byte part hashes in part order', async () => {
    expect(await partsDigest([PART_ONE, PART_TWO], 8 * MIB)).toEqual({
      kind: 'sha256_parts',
      value: ONE_THEN_TWO,
      partSize: 8 * MIB,
    });
    expect((await partsDigest([PART_TWO, PART_ONE], 8 * MIB)).value).toBe(TWO_THEN_ONE);
  });

  test('a single-part digest is the part hash itself', async () => {
    expect(await uploadDigestOf('single', [PART_ONE], 1024)).toEqual({
      kind: 'sha256',
      value: PART_ONE,
    });
    await expect(uploadDigestOf('single', [PART_ONE, PART_TWO], 1024)).rejects.toThrow(
      'exactly one part hash',
    );
  });

  test('two digests agree only on kind, value and part size', () => {
    const parts = { kind: 'sha256_parts', value: ONE_THEN_TWO, partSize: 8 * MIB } as const;
    expect(sameUploadDigest(parts, { ...parts })).toBe(true);
    expect(sameUploadDigest(parts, { ...parts, partSize: 16 * MIB })).toBe(false);
    expect(sameUploadDigest(parts, { kind: 'sha256', value: ONE_THEN_TWO })).toBe(false);
  });
});

describe('upload ETags', () => {
  test('formats both digest kinds as strong ETags', () => {
    expect(formatUploadEtag({ kind: 'sha256', value: PART_ONE })).toBe(`"sha256-${PART_ONE}"`);
    expect(formatUploadEtag({ kind: 'sha256_parts', value: PART_TWO, partSize: 8 * MIB })).toBe(
      `"sha256-parts-8388608-${PART_TWO}"`,
    );
  });

  test('parses both grammars back to the digest', () => {
    expect(parseUploadEtag(`"sha256-${PART_ONE}"`)).toEqual({ kind: 'sha256', value: PART_ONE });
    expect(parseUploadEtag(` "sha256-parts-8388608-${PART_TWO}" `)).toEqual({
      kind: 'sha256_parts',
      value: PART_TWO,
      partSize: 8 * MIB,
    });
  });

  test('refuses weak, unquoted and malformed tags', () => {
    expect(parseUploadEtag(`W/"sha256-${PART_ONE}"`)).toBeUndefined();
    expect(parseUploadEtag(`sha256-${PART_ONE}`)).toBeUndefined();
    expect(parseUploadEtag(`"sha256-parts-0-${PART_TWO}"`)).toBeUndefined();
    expect(parseUploadEtag(`"sha256-${PART_ONE.toUpperCase()}"`)).toBeUndefined();
    expect(parseUploadEtag('*')).toBeUndefined();
  });
});
