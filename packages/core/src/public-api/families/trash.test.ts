import type { StandardSchemaV1 } from '@standard-schema/spec';
import { describe, expect, test } from 'vitest';
import { createPublicApiClient } from '../client.ts';
import { publicApiContract } from '../contract.ts';
import { publicTrashEntry } from '../trash-entries.ts';

const { list, get } = publicApiContract.brains.trash;

function validatedBy(procedure: typeof list | typeof get, value: unknown) {
  const schema: StandardSchemaV1 | undefined = procedure['~orpc'].outputSchemas?.[0];
  if (schema === undefined) throw new Error('the operation declares no answer schema');
  const result = schema['~standard'].validate(value);
  if (result instanceof Promise) throw new Error('expected a synchronous schema');
  return result;
}

const ENTRY = publicTrashEntry({
  id: 'entry-1',
  kind: 'file',
  path: 'notes/plan.md',
  deletedAt: 1,
  expiresAt: 2,
  bytes: 3,
  fileCount: 1,
});

const LISTING = { items: [ENTRY], nextCursor: null, retentionDays: 30 };

describe("a brain's trash on the wire", () => {
  test('the server rejects an undeclared trash kind', () => {
    expect(validatedBy(get, { ...ENTRY, kind: 'bundle' }).issues).toBeDefined();
  });

  test.each(['full', 'except-outputs'] as const)(
    'keeps unfamiliar entries in place across trash operations with %s validation',
    async (validation) => {
      const raw = { ...ENTRY, id: 'bundle-1', kind: 'bundle', label: 'extra' };
      const unknown = { kind: 'unknown', raw };
      const answering = (body: unknown) =>
        createPublicApiClient({
          connection: { connectionType: 'cli' },
          validation,
          origin: 'https://api.example',
          fetch: async () => Response.json(body),
        }).brains;
      const input = { brainId: 'local', entryId: raw.id };
      const page = await answering({ ...LISTING, items: [ENTRY, raw] }).trash.list({
        brainId: input.brainId,
      });
      expect(page.items).toStrictEqual([ENTRY, unknown]);
      expect(await answering(raw).trash.get(input)).toStrictEqual(unknown);
      expect((await answering({ entry: raw }).trash.delete(input)).entry).toStrictEqual(unknown);
      const restored = await answering({
        entry: raw,
        restoredPath: raw.path,
        filesMissing: false,
      }).trash.restore(input);
      expect(restored.entry).toStrictEqual(unknown);

      const folder = {
        id: '00000000-0000-4000-8000-000000000001',
        brainId: '00000000-0000-4000-8000-000000000002',
        kind: 'folder',
        path: 'notes',
        createdAt: ENTRY.createdAt,
        updatedAt: ENTRY.createdAt,
        hasChildren: false,
      };
      const remove = (trashEntry: typeof raw | null) =>
        answering({ folder, trashEntry }).folders.delete({
          params: { brainId: folder.brainId, folderId: folder.id },
        });
      expect((await remove(raw)).trashEntry).toStrictEqual(unknown);
      expect((await remove(null)).trashEntry).toBeNull();
    },
  );

  test('a list answer pages its entries and carries the lifetime in days', () => {
    const result = validatedBy(list, { ...LISTING, nextCursor: 'next' });

    expect(result.issues).toBeUndefined();
  });

  test('a list answer says a size it does not know as null', () => {
    const result = validatedBy(list, { ...LISTING, items: [{ ...ENTRY, bytes: null }] });

    expect(result.issues).toBeUndefined();
  });

  test.each([
    ['left out', undefined],
    ['negative', -1],
    ['fractional', 1.5],
    ['a string', '0'],
  ])('a list answer whose entry size is %s is refused', (_case, bytes) => {
    const result = validatedBy(list, { ...LISTING, items: [{ ...ENTRY, bytes }] });

    expect(result.issues?.map((issue) => issue.path)).toEqual([['items', 0, 'bytes']]);
  });

  test('a list answer without a next cursor is refused', () => {
    const { nextCursor: _, ...unpaged } = LISTING;

    expect(validatedBy(list, unpaged).issues?.map((issue) => issue.path)).toEqual([['nextCursor']]);
  });

  test('reading one entry answers the shape a list item has', () => {
    expect(validatedBy(get, ENTRY).issues).toBeUndefined();
  });

  test('an entry whose deletion time is in epoch milliseconds is refused', () => {
    expect(validatedBy(get, { ...ENTRY, deletedAt: 1 }).issues?.map((issue) => issue.path)).toEqual(
      [['deletedAt']],
    );
  });
});
