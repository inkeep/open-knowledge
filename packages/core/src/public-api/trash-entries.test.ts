import { describe, expect, test } from 'vitest';
import { publicTrashEntry } from './trash-entries.ts';

const RECORD = {
  id: 'entry-1',
  kind: 'folder',
  path: 'notes',
  deletedAt: 1,
  expiresAt: 2,
  bytes: 3,
  fileCount: 4,
} as const;

describe('publicTrashEntry', () => {
  test('publishes the contract fields of a host trash record, with ISO times, and nothing else', () => {
    const stored = { ...RECORD, storedLeaf: 'notes', actor: 'agent-internal' };

    expect(publicTrashEntry(stored)).toEqual({
      id: 'entry-1',
      kind: 'folder',
      path: 'notes',
      deletedAt: '1970-01-01T00:00:00.001Z',
      createdAt: '1970-01-01T00:00:00.001Z',
      expiresAt: '1970-01-01T00:00:00.002Z',
      bytes: 3,
      fileCount: 4,
    });
  });

  test.each([
    ['file', 'document'],
    ['folder', 'folder'],
    ['asset', 'asset'],
  ] as const)('publishes a stored %s entry as kind %s', (stored, published) => {
    expect(publicTrashEntry({ ...RECORD, kind: stored }).kind).toBe(published);
  });
});
