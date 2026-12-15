import { expect, test } from 'vitest';
import { parseTrashEntryId, trashEntryId } from './trash.ts';

test.each(['doc', 'folder', 'asset'] as const)(
  '%s entry IDs round-trip representable millisecond timestamps',
  (kind) => {
    for (const deletedAt of [0, 1_800_000_000_000, 8_640_000_000_000_000]) {
      const ref = { kind, id: 'stored-item', deletedAt };
      expect(parseTrashEntryId(trashEntryId(ref))).toEqual(ref);
    }
  },
);

test.each([
  'not-an-entry',
  'doc::1800000000000',
  'doc:stored-item:-1',
  'doc:stored-item:1.5',
  'doc:stored-item:1e12',
  'doc:stored-item:01800000000000',
  'doc:stored-item:8640000000000001',
  'doc:stored-item:99999999999999999999',
  `doc:stored-item:${'9'.repeat(400)}`,
])('refuses malformed or unrepresentable entry ID %s', (entryId) => {
  expect(parseTrashEntryId(entryId)).toBeUndefined();
});
