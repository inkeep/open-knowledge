import { expect, test } from 'vitest';
import { normalizePathInput } from './path-input';

test.each([
  ['  a // b.md ', 'a/b.md'],
  [' planning .md ', 'planning .md'],
  [' .private ', '.private'],
  ['notes..v2', 'notes..v2'],
])('normalizes %j once', (raw, path) => {
  expect(normalizePathInput(raw, 'path')).toEqual({ ok: true, path });
});
test.each([
  '/a',
  ' //a',
  'a/',
  'a/   /b',
  '   ',
  'a/\tb',
  'a\n',
  'a/../b',
  'a/./b',
  'a\\b',
  'a/CON.md',
  'what?.md',
  'meeting:notes.md',
  'notes.md.',
])('cannot repair %j', (raw) => {
  expect(normalizePathInput(raw, 'path').ok).toBe(false);
});
test('inline rename cannot change the parent', () => {
  expect(normalizePathInput('a//b', 'name').ok).toBe(false);
});
