import { expect, test } from 'vitest';
import { PORTABLE_NAME_VERSION, portablePathKey } from './portable-name.ts';

test('portable namespace keys share case and Unicode normalization', () => {
  expect(PORTABLE_NAME_VERSION).toBe(1);
  expect(portablePathKey('Folder/Caf\u00e9')).toBe(portablePathKey('folder/Cafe\u0301'));
  expect(portablePathKey('STRASSE')).toBe(portablePathKey('Straße'));
});

test.each(['../escape', '/absolute', 'a//b', 'a/./b', 'a\0b'])('refuses path %j', (path) => {
  expect(() => portablePathKey(path)).toThrow();
});

test.each(['nul', 'CON.txt', 'a.', 'a ', 'a:b', 'What?', 'a\\b', 'bell\u0007'])(
  'keys %j, a name Windows refuses, by its folded spelling',
  (path) => {
    expect(portablePathKey(path)).toBe(path.toLowerCase());
  },
);
