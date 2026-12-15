import { expect, test } from 'vitest';
import { catalogAccount, tokenSubject } from './token-subject.ts';

const jwt = (payload: unknown) =>
  `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;

test('reads the subject of a JWT access token and nothing from anything else', () => {
  expect(tokenSubject(jwt({ sub: 'user-alice' }))).toBe('user-alice');
  expect(tokenSubject(jwt({ sub: '' }))).toBeUndefined();
  expect(tokenSubject(jwt({ aud: 'x' }))).toBeUndefined();
  expect(tokenSubject('opaque-token')).toBeUndefined();
  expect(tokenSubject('a.%%%.c')).toBeUndefined();
  expect(tokenSubject(undefined)).toBeUndefined();
});

test('the catalog account names the deployment and the user, and ends empty when the user is unknown', () => {
  const pointer = { issuer: 'https://cloud.test', resource: 'https://cloud.test/mcp' };
  expect(catalogAccount(pointer, 'user-alice')).toBe(
    'https://cloud.test|https://cloud.test/mcp|user-alice',
  );
  expect(catalogAccount(pointer, undefined)).toBe('https://cloud.test|https://cloud.test/mcp|');
});
