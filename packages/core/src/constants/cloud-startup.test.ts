import { expect, test } from 'vitest';
import { brainStartupPaths, parseCloudStartupPart, readyStartupBrainId } from './cloud-startup.ts';

test('a startup part keeps what it carries', () => {
  const part = {
    path: '/v1/me',
    status: 200,
    headers: [['content-type', 'application/json']],
    body: '{"userId":"u1"}',
  };
  expect(parseCloudStartupPart(part)).toEqual(part);
});

test('a startup part keeps how long after the startup request it may be served', () => {
  const part = {
    path: '/brains/brn_1/v1/brains/brn_1/bootstrap',
    status: 503,
    headers: [['retry-after', '2']],
    body: '{}',
    usableForMs: 5000,
  };
  expect(parseCloudStartupPart(part)).toEqual(part);
  expect(parseCloudStartupPart({ ...part, usableForMs: -1 })).toEqual({
    ...part,
    usableForMs: undefined,
  });
});

test.each([
  ['a relative path', { path: 'v1/me', status: 200, headers: [], body: '' }],
  ['no status', { path: '/v1/me', headers: [], body: '' }],
  ['a broken header', { path: '/v1/me', status: 200, headers: [['a']], body: '' }],
  ['a parsed body', { path: '/v1/me', status: 200, headers: [], body: {} }],
])('a startup part with %s is refused', (_label, value) => {
  expect(parseCloudStartupPart(value)).toBeNull();
});

test('the brain startup paths name the configuration and the whole-brain file list', () => {
  expect(brainStartupPaths('brn_1', 5000)).toEqual([
    '/brains/brn_1/v1/brains/brn_1/bootstrap',
    '/brains/brn_1/v1/brains/brn_1/files?recursive=true&limit=5000',
  ]);
});

test.each([
  ['a ready brain', 200, { id: 'brn_1', status: 'ready' }, 'brn_1'],
  ['a brain being set up', 200, { id: 'brn_1', status: 'pending' }, null],
  ['a refused lookup', 404, { id: 'brn_1', status: 'ready' }, null],
  ['a lookup with no brain id', 200, { status: 'ready' }, null],
])('the startup brain lookup names %s', (_label, status, body, brainId) => {
  expect(readyStartupBrainId({ status, body: JSON.stringify(body) })).toBe(brainId);
});
