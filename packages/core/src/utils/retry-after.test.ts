import { expect, test } from 'vitest';
import { retryAfterMs } from './retry-after.ts';

const NOW = Date.UTC(1994, 10, 6, 8, 49, 7);

test('reads a delay in whole seconds as milliseconds', () => {
  expect(retryAfterMs('30', NOW)).toBe(30_000);
  expect(retryAfterMs('0', NOW)).toBe(0);
  expect(retryAfterMs('007', NOW)).toBe(7_000);
  expect(retryAfterMs(' 30 ', NOW)).toBe(30_000);
});

test.each([
  ['the preferred date format', 'Sun, 06 Nov 1994 08:49:37 GMT'],
  ['the obsolete RFC 850 format', 'Sunday, 06-Nov-94 08:49:37 GMT'],
  ['the obsolete asctime format, read as GMT', 'Sun Nov  6 08:49:37 1994'],
])('reads %s as the time until that date', (_name, header) => {
  expect(retryAfterMs(header, NOW)).toBe(30_000);
});

test('reads a date that has passed as no wait', () => {
  expect(retryAfterMs('Sun, 06 Nov 1994 08:48:37 GMT', NOW)).toBe(0);
});

test.each([
  ['1e3'],
  ['0x10'],
  ['-5'],
  ['+5'],
  ['1.5'],
  [''],
  ['   '],
  ['soon'],
  ['2026-10-01T10:00:00Z'],
  ['Sun, 06 Nov 1994 08:49:37 +0000'],
  ['Sun, 32 Nov 1994 08:49:37 GMT'],
  ['9'.repeat(400)],
])('refuses %j, which is neither whole seconds nor an HTTP date', (header) => {
  expect(retryAfterMs(header, NOW)).toBeUndefined();
});

test('refuses a missing header', () => {
  expect(retryAfterMs(null, NOW)).toBeUndefined();
  expect(retryAfterMs(undefined, NOW)).toBeUndefined();
});
