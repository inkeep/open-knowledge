import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { slidevEntryPath } from '../../../slidev-toolchain/runner/slidev-path.mjs';

const entry = fileURLToPath(import.meta.url);

afterEach(() => vi.restoreAllMocks());

test('Slidev uses the expanded Windows path for a short directory name', () => {
  vi.spyOn(realpathSync, 'native').mockReturnValueOnce('C:\\Long Folder\\deck.md');
  expect(slidevEntryPath('C:\\LONGFO~1\\deck.md')).toBe('C:\\Long Folder\\deck.md');
});

test('a mapped drive keeps its local path when native resolution returns a network share', () => {
  vi.spyOn(realpathSync, 'native').mockReturnValueOnce('\\\\server\\share\\deck.md');
  expect(slidevEntryPath(entry)).toBe(realpathSync(entry));
});

test('a readable file still resolves on a volume without native realpath support', () => {
  vi.spyOn(realpathSync, 'native').mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: 'EISDIR' });
  });
  expect(slidevEntryPath(entry)).toBe(realpathSync(entry));
});

test('native access errors still stop the compiler', () => {
  const denied = Object.assign(new Error('Access denied'), { code: 'EACCES' });
  vi.spyOn(realpathSync, 'native').mockImplementationOnce(() => {
    throw denied;
  });
  expect(() => slidevEntryPath(entry)).toThrow(denied);
});
