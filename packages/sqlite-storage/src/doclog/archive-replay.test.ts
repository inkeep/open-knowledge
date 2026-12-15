import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { OBJECT_MAX_UNCOMPRESSED_BYTES } from '../archive/object-codec.ts';
import { pruneArchive } from './archive-prune.ts';
import { replayFromObjects } from './archive-replay.test-helper.ts';
import { sealArchive } from './archive-seal.ts';
import { writeReplayedKeyframe } from './keyframes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const T0 = Date.UTC(2026, 9, 13, 9, 0, 0);

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

async function write(doc: SealDoc, text: string, texts: string[]): Promise<void> {
  await appendEdit(fixture, doc, (source) => {
    const target = source.getText('source');
    target.insert(target.length, text);
  });
  texts.push(doc.source.getText('source').toString());
}

async function sealAll(doc: SealDoc): Promise<void> {
  for (;;) {
    const run = await sealArchive({
      db: fixture.db,
      archive: fixture.archive,
      leaseKey: fixture.brainId,
      docId: doc.docId,
      epoch: doc.epoch,
      now: () => T0,
    });
    if (run.outcome !== 'committed') return;
  }
}

async function cutAt(doc: SealDoc, seq: number): Promise<void> {
  await fixture.db.transaction((tx) => writeReplayedKeyframe(tx, doc.docId, doc.epoch, seq));
  const run = await pruneArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    overBudget: true,
    now: () => T0,
  });
  expect(run).toMatchObject({ outcome: 'truncated', attempt: { cut: seq } });
}

async function committedKeys(doc: SealDoc): Promise<string[]> {
  return (
    await fixture.db.query<{ object_key: string }>(
      'SELECT object_key FROM doc_archive_objects WHERE doc_id = ? AND epoch = ? AND committed_at IS NOT NULL',
      [doc.docId, doc.epoch],
    )
  ).rows.map((row) => row.object_key);
}

async function fetchArchived(key: string): Promise<Uint8Array> {
  const got = await fixture.archive.get(key);
  if (!got.ok) throw new Error(`${key} is not in the archive`);
  return got.bytes;
}

async function historyWithAnchorsAndAFragmentedRow() {
  const doc = await createSealDoc(fixture, storedDocumentPath('replayed.md'));
  const texts = [''];
  for (const line of ['one ', 'two ', 'three ']) await write(doc, line, texts);
  await sealAll(doc);
  await cutAt(doc, 2);
  await write(doc, 'x'.repeat(OBJECT_MAX_UNCOMPRESSED_BYTES + 99), texts);
  for (const line of ['five ', 'six ']) await write(doc, line, texts);
  await sealAll(doc);
  await cutAt(doc, 5);
  await write(doc, 'seven ', texts);
  await sealAll(doc);
  return { doc, texts };
}

test('a consumer given only the committed keys and the archive rebuilds every archived version', async () => {
  const { doc, texts } = await historyWithAnchorsAndAFragmentedRow();
  const keys = await committedKeys(doc);
  const kinds = await fixture.db.query<{ kind: string; payload_type: string | null }>(
    'SELECT DISTINCT kind, payload_type FROM doc_archive_objects WHERE doc_id = ? ORDER BY kind, payload_type',
    [doc.docId],
  );
  expect(kinds.rows).toEqual([
    { kind: 'fragment', payload_type: 'keyframe' },
    { kind: 'fragment', payload_type: 'row' },
    { kind: 'rows', payload_type: null },
  ]);

  for (let seq = 1; seq < texts.length; seq++) {
    const rebuilt = await replayFromObjects(keys, seq, fetchArchived);
    expect(rebuilt.getText('source').toString() === texts[seq], `seq ${seq}`).toBe(true);
    rebuilt.destroy();
  }
});

test('a consumer refuses an object whose bytes do not match its key', async () => {
  const { doc } = await historyWithAnchorsAndAFragmentedRow();
  const keys = await committedKeys(doc);
  const [first, second] = keys;
  if (first === undefined || second === undefined) throw new Error('too few objects');

  await expect(
    replayFromObjects(keys, 7, (key) => fetchArchived(key === first ? second : key)),
  ).rejects.toThrow(`${first} holds bytes that do not match its key`);
});

test('a consumer refuses a version no committed object holds', async () => {
  const { doc, texts } = await historyWithAnchorsAndAFragmentedRow();
  await write(doc, 'eight ', texts);

  await expect(replayFromObjects(await committedKeys(doc), 8, fetchArchived)).rejects.toThrow(
    'no committed object holds seq 8',
  );
});
