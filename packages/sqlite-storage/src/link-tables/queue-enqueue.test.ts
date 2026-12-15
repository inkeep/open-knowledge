import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocTombstone } from '@inkeep/openknowledge-server/storage-runtime';
import { expect, test } from 'vitest';
import {
  attribution,
  createPage,
  drain,
  edges,
  editPage,
  fx,
  holdInlineDrain,
  mirrorAll,
  queued,
  queueState,
  required,
  rows,
  seed,
  seedBigFolder,
  uploadFile,
  useQueueFixture,
} from './queue.test-helper.ts';

useQueueFixture({ trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS });

test('every catalog change queues exactly the sources whose answers it may change', async () => {
  let fileEntryId: string | undefined;
  let folderTombstone: DocTombstone | undefined;
  let pageTombstone: DocTombstone | undefined;
  await seed();
  expect(
    await rows(
      "SELECT key, source_id FROM lg_dep WHERE key NOT LIKE 'r:%' ORDER BY key, source_id",
    ),
  ).toEqual([
    { key: 'b:area', source_id: 2 },
    { key: 'b:ghost', source_id: 2 },
    { key: 'b:target', source_id: 3 },
    { key: 'f:area', source_id: 2 },
    { key: 'f:ghost', source_id: 2 },
    { key: 'f:notes/target', source_id: 2 },
    { key: 'f:target', source_id: 3 },
    { key: 'p:area', source_id: 2 },
    { key: 'p:area-area', source_id: 2 },
    { key: 'p:area-index', source_id: 2 },
    { key: 'p:ghost', source_id: 2 },
    { key: 'p:ghost-ghost', source_id: 2 },
    { key: 'p:ghost-index', source_id: 2 },
    { key: 'p:notes-target', source_id: 2 },
    { key: 'p:notes-target-index', source_id: 2 },
    { key: 'p:notes-target-target', source_id: 2 },
    { key: 'p:target', source_id: 3 },
    { key: 'p:target-index', source_id: 3 },
    { key: 'p:target-target', source_id: 3 },
    { key: 'p:tools-makefile', source_id: 2 },
    { key: 'p:tools-makefile-copy', source_id: 2 },
    { key: 'x:tools/makefile', source_id: 2 },
    { key: 'x:tools/makefile copy', source_id: 2 },
  ]);
  const cases: Array<[string, () => Promise<unknown>, string[]]> = [
    [
      'create a dead target',
      () => createPage(storedDocumentPath('ghost.md'), '# Ghost\n'),
      ['notes/guide.md'],
    ],
    [
      'create a folder index',
      () => createPage(storedDocumentPath('area/index.md'), '# Area\n'),
      ['notes/guide.md'],
    ],
    [
      'rename a page',
      () =>
        fx.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath('notes/target.md'),
          to: storedDocumentPath('notes/moved.md'),
          attribution,
        }),
      ['notes/guide.md', 'notes/moved.md', 'other/linker.md'],
    ],
    [
      'duplicate a page under a basename others name',
      () => createPage(storedDocumentPath('other/target.md'), '# Copy\n'),
      ['other/linker.md'],
    ],
    [
      'move a folder',
      () =>
        fx.storage.docRegistry.rename({
          scope: 'subtree',
          from: 'other',
          to: 'archive/other',
          attribution,
        }),
      ['archive/other/linker.md', 'archive/other/plain.md', 'archive/other/target.md'],
    ],
    ['upload a linked file', () => uploadFile('tools/Makefile'), ['notes/guide.md']],
    [
      'delete a linked file',
      async () => {
        const deleted = await fx.storage.docRegistry.deleteAssetRecord({
          path: 'tools/Makefile',
          attribution,
        });
        fileEntryId = deleted.ok ? deleted.trashEntryId : undefined;
      },
      ['notes/guide.md'],
    ],
    [
      'restore the deleted file',
      () =>
        fx.storage.docRegistry.restoreTrashEntry({ entryId: required(fileEntryId), attribution }),
      ['notes/guide.md'],
    ],
    [
      'duplicate a file',
      () => fx.storage.docRegistry.duplicateAssetRecord({ path: 'tools/Makefile', attribution }),
      ['notes/guide.md'],
    ],
    [
      'delete a folder holding linked files',
      async () => {
        const deleted = await fx.storage.docRegistry.delete({
          scope: 'subtree',
          path: 'tools',
          attribution,
        });
        folderTombstone = deleted.ok ? deleted.tombstone : undefined;
      },
      ['notes/guide.md'],
    ],
    [
      'restore the deleted folder',
      () =>
        fx.storage.docRegistry.restoreDeleted({
          tombstone: required(folderTombstone),
          attribution,
        }),
      ['notes/guide.md'],
    ],
    [
      'rename a linked file',
      () =>
        fx.storage.docRegistry.renameAssetRecord({
          fromPath: 'tools/Makefile',
          toPath: 'tools/Build',
          attribution,
        }),
      ['notes/guide.md'],
    ],
    [
      'move a folder holding linked files',
      () =>
        fx.storage.docRegistry.rename({ scope: 'subtree', from: 'tools', to: 'kit', attribution }),
      ['notes/guide.md'],
    ],
    [
      'delete a page',
      async () => {
        const deleted = await fx.storage.docRegistry.delete({
          scope: 'doc',
          path: storedDocumentPath('ghost.md'),
          attribution,
        });
        pageTombstone = deleted.ok ? deleted.tombstone : undefined;
      },
      ['notes/guide.md'],
    ],
    [
      'restore the deleted page',
      () =>
        fx.storage.docRegistry.restoreDeleted({ tombstone: required(pageTombstone), attribution }),
      ['notes/guide.md'],
    ],
  ];
  const seen: Array<[string, string[]]> = [];
  for (const [label, change] of cases) {
    await holdInlineDrain();
    await change();
    seen.push([label, await queued()]);
    await drain();
  }
  expect(seen).toEqual(cases.map(([label, , expected]) => [label, expected]));
  expect(await edges('notes/guide.md')).toEqual([
    { target: 'area/index.md', resolved: 'area/index.md' },
    { target: 'ghost.md', resolved: 'ghost.md' },
    { target: 'notes/target', resolved: null },
    { target: 'tools/Makefile', resolved: null },
    { target: 'tools/Makefile copy', resolved: null },
  ]);
});

test('a page cataloged by its first mirror write queues the pages that already link to its name', async () => {
  const linking = await createPage(storedDocumentPath('notes/a.md'), '# A\n\nSee [[notes/b]].\n');
  const target = await createPage(storedDocumentPath('notes/b.md'), '# B\n');
  await mirrorAll();
  for (const table of ['lg_edge', 'lg_ext', 'lg_dep', 'lg_tag', 'lg_doc'])
    await fx.db.query(`DELETE FROM ${table}`);

  await editPage(linking, '# A\n\nSee [[notes/b]] again.\n');
  await mirrorAll();
  expect(await edges('notes/a.md')).toEqual([{ target: 'notes/b', resolved: null }]);

  await editPage(target, '# B\n\nBody.\n');
  await mirrorAll();
  expect(await queued()).toEqual(['notes/a.md']);

  await drain();
  expect(await edges('notes/a.md')).toEqual([{ target: 'notes/b.md', resolved: 'notes/b.md' }]);
});

test('moved pages beyond the per-transaction share wait under the pending marker with the keys', async () => {
  await seedBigFolder(1_100);

  await fx.storage.docRegistry.rename({
    scope: 'subtree',
    from: 'big',
    to: 'archive/big',
    attribution,
  });

  expect(
    await rows(
      `SELECT (SELECT count(*) FROM link_resolve_queue) AS queued,
              (SELECT sum(json_array_length(items)) FROM link_resolve_pending WHERE kind = 'docs') AS docs,
              (SELECT sum(json_array_length(items)) FROM link_resolve_pending WHERE kind = 'keys') AS keys`,
    ),
  ).toEqual([{ queued: 1_024, docs: 76, keys: 3_300 }]);

  await drain();

  expect(await queueState()).toEqual({ queued: 0, pendingKeys: null });
  expect(await edges('outside/watcher.md')).toEqual([
    { target: 'archive/big/p-399.md', resolved: 'archive/big/p-399.md' },
    { target: 'big/p-398', resolved: null },
  ]);
}, 120_000);
