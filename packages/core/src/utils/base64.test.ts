import { expect, test } from 'vitest';
import { z } from 'zod';
import { decodeBase64 } from './base64.ts';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const PADDED_BASE64 = z.base64();

function platformBytes(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

const inputs = [
  ...[...ALPHABET].flatMap((first) => [...ALPHABET].map((second) => `${first}${second}==`)),
  ...[...ALPHABET].map((third) => `/+${third}=`),
  '',
  'AP+ACg0b',
  'AQ',
  'AQ=',
  'AQ===',
  '====',
  'A===',
  'A=Q=',
  'AQ==AQ==',
  'AQ==\n',
  ' AQ==',
  'AP-ACg0b',
  'AP_ACg0b',
  'AQé=',
  'AQ\u{1F600}',
];

test('ignoring trailing bits accepts exactly padded base64 and keeps the bytes the platform decodes', () => {
  for (const base64 of inputs)
    expect(decodeBase64(base64, { trailingBits: 'ignore' }), base64).toEqual(
      PADDED_BASE64.safeParse(base64).success ? platformBytes(base64) : undefined,
    );
});

test('rejecting non-zero trailing bits also refuses padded base64 whose unused trailing bits are set', () => {
  for (const base64 of inputs) {
    const canonical = PADDED_BASE64.safeParse(base64).success && btoa(atob(base64)) === base64;
    expect(decodeBase64(base64, { trailingBits: 'reject-nonzero' }), base64).toEqual(
      canonical ? platformBytes(base64) : undefined,
    );
  }
});
