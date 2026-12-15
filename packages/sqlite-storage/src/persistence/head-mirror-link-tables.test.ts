import { randomUUID } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { LeaseHandle } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { linkTablesReader } from '../link-tables/reads.ts';

let db: NodeBrainDb;
let lease: LeaseHandle | undefined;
let storage: BrainStorageBundle | undefined;
let brainId: string;

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
});

afterEach(async () => {
  await storage?.collaborationPersistence.drain?.(5000);
  await lease?.release();
  lease = undefined;
  storage = undefined;
  db.close();
});

async function projectPageLinkingBAndC(): Promise<void> {
  const opened = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  storage = opened;
  lease = await opened.lease.acquire();
  for (const name of [storedDocumentPath('b.md'), storedDocumentPath('c.md')]) {
    const created = await opened.docRegistry.create(name);
    if (!created.ok) throw new Error(`could not create ${name}`);
  }
  const created = await opened.docRegistry.create(storedDocumentPath('a.md'));
  if (!created.ok) throw new Error('could not create a');
  const epoch = opened.docRegistry.currentEpochForPath(storedDocumentPath('a.md'));
  if (!epoch) throw new Error('a has no epoch');
  const source = new Y.Doc();
  source.getText('source').insert(0, '# A\n\nSee [[b]] and [c](c.md).\n');
  await opened.transactCanonical((tx) =>
    insertUpdateFixture(tx, {
      docId: created.id,
      epoch,
      seq: 1,
      bytes: Y.encodeStateAsUpdate(source),
      principal: 'file-system',
      session: 'filesync',
      brainId,
      actorTimestamp: Date.now(),
    }),
  );
  source.destroy();
  await expect
    .poll(
      async () =>
        (
          await db.query<{ seq: number }>(
            "SELECT h.seq FROM doc_md_heads h JOIN docs d ON d.doc_id = h.doc_id WHERE d.name = 'a.md'",
          )
        ).rows[0]?.seq,
    )
    .toBe(1);
}

test('the head mirror writes the links of a page to the link tables', async () => {
  await projectPageLinkingBAndC();

  const backlinks = await db.transaction((tx) => {
    const reader = linkTablesReader(tx, brainId);
    return { b: reader.backlinks('b.md').answer, c: reader.backlinks('c.md').answer };
  });
  expect(backlinks).toEqual({
    b: [{ source: 'a.md', anchor: null, snippet: null }],
    c: [{ source: 'a.md', anchor: null, snippet: null }],
  });
});
