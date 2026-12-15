import { expect, test } from 'vitest';
import { isRelativePathOutsideRoot } from './path-containment.ts';

test.each([
  ['', false],
  ['docs/private.md', false],
  ['..docs/private.md', false],
  ['..', true],
  ['../private.md', true],
  ['/private.md', true],
] as const)('containment checks directory boundaries for %s', (path, outside) => {
  expect(isRelativePathOutsideRoot(path, 'native')).toBe(outside);
  expect(isRelativePathOutsideRoot(path, 'posix')).toBe(outside);
});

test('POSIX filenames retain literal backslashes while native Windows paths use separators', () => {
  expect(isRelativePathOutsideRoot('..\\private.md', 'posix')).toBe(false);
  expect(isRelativePathOutsideRoot('..\\private.md', 'native')).toBe(process.platform === 'win32');
});
