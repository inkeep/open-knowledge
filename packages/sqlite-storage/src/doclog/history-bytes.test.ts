import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocMutationAttribution } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { pruneArchive } from './archive-prune.ts';
import { sealArchive } from './archive-seal.ts';
import {
  HISTORY_BYTES_SQL,
  type HistoryBytesField,
  readLineageHistoryBytes,
} from './history-bytes.ts';
import { writeReplayedKeyframe } from './keyframes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const T0 = Date.UTC(2026, 9, 13, 9, 0, 0);

const DELETION: DocMutationAttribution = {
  actor: 'agent-seal',
  session: 'session-seal',
  summary: undefined,
};

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

async function writeLines(doc: SealDoc, lines: readonly string[]): Promise<number> {
  let bytes = 0;
  for (const line of lines) {
    const update = await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, line);
      },
      { at: T0 },
    );
    bytes += update.byteLength;
  }
  return bytes;
}

async function seal(doc: SealDoc): Promise<void> {
  const run = await sealArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    now: () => T0,
  });
  if (run.outcome !== 'committed') throw new Error(`seal: ${run.outcome}`);
}

async function historyBytes(): Promise<Record<HistoryBytesField, number>> {
  const row = (await fixture.db.query<Record<HistoryBytesField, number>>(HISTORY_BYTES_SQL))
    .rows[0];
  if (row === undefined) throw new Error('the history bytes query returned no row');
  return row;
}

async function committedObjects(): Promise<{ count: number; uncompressed: number }> {
  const row = (
    await fixture.db.query<{ count: number; uncompressed: number }>(
      'SELECT COUNT(*) AS count, COALESCE(SUM(uncompressed_bytes), 0) AS uncompressed FROM doc_archive_objects WHERE committed_at IS NOT NULL',
    )
  ).rows[0];
  return { count: Number(row?.count), uncompressed: Number(row?.uncompressed) };
}

test('a seal adds its rows to the sealed-but-live total and its objects to the archived totals, and a cut takes them out of the live totals', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('notes.md'));
  const sealedBytes = await writeLines(doc, ['alpha\n', 'beta\n', 'gamma\n']);
  expect(await historyBytes()).toEqual({
    live_history_bytes: sealedBytes,
    sealed_live_history_bytes: 0,
    deleted_history_bytes: 0,
    archived_history_bytes: 0,
    archive_object_rows: 0,
    archive_receipt_bytes: 0,
  });

  await seal(doc);
  const pendingBytes = await writeLines(doc, ['delta\n', 'epsilon\n']);
  const afterSeal = await historyBytes();
  const objects = await committedObjects();

  expect(afterSeal).toMatchObject({
    live_history_bytes: sealedBytes + pendingBytes,
    sealed_live_history_bytes: sealedBytes,
    deleted_history_bytes: 0,
    archived_history_bytes: objects.uncompressed,
    archive_object_rows: objects.count,
  });
  expect(afterSeal.archived_history_bytes).toBeGreaterThan(sealedBytes);
  expect(afterSeal.archive_receipt_bytes).toBeGreaterThan(0);

  await fixture.db.transaction((tx) => writeReplayedKeyframe(tx, doc.docId, doc.epoch, 3));
  expect(
    await pruneArchive({
      db: fixture.db,
      archive: fixture.archive,
      leaseKey: fixture.brainId,
      docId: doc.docId,
      epoch: doc.epoch,
      overBudget: true,
      now: () => T0,
    }),
  ).toMatchObject({ outcome: 'truncated', bytes: sealedBytes });
  expect(await historyBytes()).toMatchObject({
    live_history_bytes: pendingBytes,
    sealed_live_history_bytes: 0,
    archive_object_rows: objects.count + 1,
  });
});

test('a soft-deleted document leaves the live totals for the deleted total, and its committed objects stay in the archived total', async () => {
  const kept = await createSealDoc(fixture, storedDocumentPath('kept.md'));
  const keptBytes = await writeLines(kept, ['one\n', 'two\n']);
  const gone = await createSealDoc(fixture, storedDocumentPath('gone.md'));
  const goneBytes = await writeLines(gone, ['three\n', 'four\n', 'five\n']);
  await seal(gone);
  const beforeDelete = await historyBytes();

  expect(
    (
      await fixture.registry.delete({
        scope: 'doc',
        path: storedDocumentPath('gone.md'),
        attribution: DELETION,
      })
    ).ok,
  ).toBe(true);

  expect(beforeDelete).toMatchObject({
    live_history_bytes: keptBytes + goneBytes,
    sealed_live_history_bytes: goneBytes,
    deleted_history_bytes: 0,
  });
  expect(await historyBytes()).toEqual({
    ...beforeDelete,
    live_history_bytes: keptBytes,
    sealed_live_history_bytes: 0,
    deleted_history_bytes: goneBytes,
  });
  expect(
    await fixture.db.transaction((tx) => readLineageHistoryBytes(tx), { mode: 'deferred' }),
  ).toEqual({
    live_history_bytes: keptBytes,
    deleted_history_bytes: goneBytes,
  });
});

test('the object bytes count every text column of the committed receipts', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('counted.md'));
  await writeLines(doc, ['alpha\n', 'beta\n']);
  await seal(doc);
  const receipts = await fixture.db.query<Record<string, string | null>>(
    `SELECT doc_id, epoch, archive_timeline, object_key, kind, payload_type, sha256, content_sha256
       FROM doc_archive_objects WHERE committed_at IS NOT NULL`,
  );

  expect((await historyBytes()).archive_receipt_bytes).toBe(
    receipts.rows
      .flatMap((row) => Object.values(row))
      .reduce((sum, value) => sum + (value?.length ?? 0), 0),
  );
});
