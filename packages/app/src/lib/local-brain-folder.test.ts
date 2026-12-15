import { expect, test } from 'vitest';
import { folderPathSeparator } from './local-brain-folder';

test.each([
  ['/Users/someone/notes', '/'],
  ['C:\\Users\\someone\\notes', '\\'],
  ['\\\\server\\share\\notes', '\\'],
] as const)('the folder %s separates paths with %s', (folder, separator) => {
  expect(folderPathSeparator(folder)).toBe(separator);
});
