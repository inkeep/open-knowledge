import { expect, test } from 'vitest';
import { fileEntryToTreePath } from './file-tree-adapter';
import {
  type PendingTreeRemoval,
  removalCovers,
  trackTrash,
  trashesTouching,
  withoutPendingTreeRemovals,
} from './file-tree-pending-removals';
import type { FileEntry } from './file-tree-utils';

const listed: FileEntry[] = [
  { kind: 'folder', path: 'notes', size: 0, modified: '' },
  { kind: 'folder', path: 'notes/old', size: 0, modified: '' },
  { kind: 'document', documentPath: 'notes/old/draft.md', docExt: '.md', size: 1, modified: '' },
  {
    kind: 'asset',
    path: 'notes/old/photo.png',
    assetExt: 'png',
    mediaKind: 'image',
    size: 1,
    modified: '',
  },
  { kind: 'document', documentPath: 'notes/plan.md', docExt: '.md', size: 1, modified: '' },
  { kind: 'document', documentPath: 'notes/test.py', docExt: '', size: 1, modified: '' },
  {
    kind: 'asset',
    path: 'notes/diagram.png',
    assetExt: 'png',
    mediaKind: 'image',
    size: 1,
    modified: '',
  },
  { kind: 'document', documentPath: 'notes/older.md', docExt: '.md', size: 1, modified: '' },
  { kind: 'document', documentPath: 'notes/old.md', docExt: '.md', size: 1, modified: '' },
];

test('a row being moved to the Trash leaves the tree with everything inside it', () => {
  const shown = withoutPendingTreeRemovals(listed, [
    { kind: 'folder', path: 'notes/old' },
    { kind: 'file', path: 'notes/test.py' },
    { kind: 'asset', path: 'notes/diagram.png' },
  ]);

  expect(shown.map(fileEntryToTreePath)).toEqual([
    'notes/',
    'notes/plan.md',
    'notes/older.md',
    'notes/old.md',
  ]);
});

test('with nothing being moved to the Trash the listing is shown as it is', () => {
  expect(withoutPendingTreeRemovals(listed, [])).toBe(listed);
});

test('a folder being moved to the Trash covers what is inside it, not a page of its name or a sibling that shares its prefix', () => {
  const folder: PendingTreeRemoval = { kind: 'folder', path: 'notes' };

  expect(removalCovers(folder, { kind: 'folder', path: 'notes' })).toBe(true);
  expect(removalCovers(folder, { kind: 'file', path: 'notes/plan.md' })).toBe(true);
  expect(removalCovers(folder, { kind: 'file', path: 'notes.md' })).toBe(false);
  expect(removalCovers(folder, { kind: 'file', path: 'notes-archive/plan.md' })).toBe(false);
});

test('a page being moved to the Trash covers only the page at exactly its path', () => {
  const page: PendingTreeRemoval = { kind: 'file', path: 'a.md' };

  expect(removalCovers(page, { kind: 'file', path: 'a.md' })).toBe(true);
  expect(removalCovers(page, { kind: 'file', path: 'a.mdx' })).toBe(false);
  expect(removalCovers(page, { kind: 'folder', path: 'a' })).toBe(false);
});

test('a change waits for a move to the Trash still in flight that is, holds or sits inside one of its paths, and no longer once it settles', async () => {
  const folderMove = Promise.withResolvers<readonly PendingTreeRemoval[]>();
  const pageMove = Promise.withResolvers<readonly PendingTreeRemoval[]>();
  trackTrash([{ kind: 'folder', path: 'notes' }], folderMove.promise);
  trackTrash([{ kind: 'file', path: 'plans/q1.md' }], pageMove.promise);

  expect(trashesTouching([{ kind: 'file', path: 'notes-archive/plan.md' }])).toBeNull();
  expect(trashesTouching([{ kind: 'file', path: 'plans.md' }])).toBeNull();
  expect(trashesTouching([{ kind: 'folder', path: 'plans' }])).not.toBeNull();
  const inside = trashesTouching([{ kind: 'file', path: 'notes/plan.md' }]);
  expect(inside).not.toBeNull();

  folderMove.resolve([{ kind: 'folder', path: 'notes' }]);
  pageMove.resolve([]);

  await expect(inside).resolves.toEqual([{ kind: 'folder', path: 'notes' }]);
  expect(trashesTouching([{ kind: 'file', path: 'notes/plan.md' }])).toBeNull();
  expect(trashesTouching([{ kind: 'folder', path: 'plans' }])).toBeNull();
});
