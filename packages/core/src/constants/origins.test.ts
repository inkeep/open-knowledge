import { expect, test } from 'vitest';
import { CLOUD_BASE_URL, DOCS_BASE_URL, INTAKE_BASE_URL } from './origins.ts';

test.each([
  ['Cloud', CLOUD_BASE_URL],
  ['intake', INTAKE_BASE_URL],
])('uses a bare HTTPS origin for %s', (_name, origin) => {
  const url = new URL(origin);
  expect(url.protocol).toBe('https:');
  expect(url.origin).toBe(origin);
});

test('uses an HTTPS docs base without a trailing slash', () => {
  expect(DOCS_BASE_URL).toBe('https://openknowledge.com/docs');
  expect(new URL(DOCS_BASE_URL).protocol).toBe('https:');
  expect(DOCS_BASE_URL.endsWith('/')).toBe(false);
});
