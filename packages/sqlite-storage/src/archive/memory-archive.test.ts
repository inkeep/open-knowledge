import { describe, expect, test } from 'vitest';
import { NULL_ARCHIVE } from './archive.ts';
import { describeArchiveContract } from './archive-contract.test-helper.ts';
import { MemoryArchive } from './memory-archive.test-helper.ts';

describeArchiveContract('the in-memory archive', async () => ({
  archive: new MemoryArchive(),
  dispose: async () => undefined,
}));

describe('the null archive', () => {
  test('reports the archive as off and offers no operation that could reach storage', () => {
    expect(NULL_ARCHIVE).toStrictEqual({ state: 'off' });
    expect(Object.isFrozen(NULL_ARCHIVE)).toBe(true);
  });
});
