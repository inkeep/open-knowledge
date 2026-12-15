import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocId, LeaseHandle } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { type AppendInput, UpdateAppender } from '../persistence/append.ts';
import { replayDocState } from '../persistence/replay.ts';
import { insertUpdateFixture } from './append.test-helper.ts';
import { appendLogUpdate } from './append.ts';
import { highestLogSeqs, pruneLogThroughHead, storedLogHeads } from './log-heads.test-helper.ts';

let db: NodeBrainDb;
let storage: BrainStorageBundle;
let lease: LeaseHandle;
let appender: UpdateAppender;
let brainId: string;
const source = new Map<string, Y.Doc>();

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  lease = await storage.lease.acquire();
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
});

afterEach(async () => {
  appender.destroy();
  await storage.collaborationPersistence.drain?.(5000);
  await lease.release();
  for (const doc of source.values()) doc.destroy();
  source.clear();
  db.close();
});

function nextUpdate(doc: string, text: string): Uint8Array {
  const ydoc = source.get(doc) ?? new Y.Doc();
  source.set(doc, ydoc);
  const before = Y.encodeStateVector(ydoc);
  ydoc.getText('source').insert(ydoc.getText('source').length, text);
  return Y.encodeStateAsUpdate(ydoc, before);
}

async function created(
  name: DocumentPath,
): Promise<{ readonly doc: DocId; readonly epoch: string }> {
  const result = await storage.docRegistry.create(name);
  if (!result.ok) throw new Error(`create ${name} failed: ${result.reason}`);
  const epoch = storage.docRegistry.currentEpochForPath(name);
  if (epoch === undefined) throw new Error(`no epoch for ${name}`);
  return { doc: result.id, epoch };
}

function update(
  target: { readonly doc: DocId; readonly epoch: string },
  text: string,
): AppendInput {
  return {
    epoch: target.epoch,
    bytes: nextUpdate(target.doc, text),
    metadata: {
      actor: 'agent-exec',
      session: 'writer',
      onBehalfOf: 'principal',
      workspace: brainId,
      doc: target.doc,
      timestamp: Date.now(),
      summary: 'Edit file',
    },
  };
}

async function expectStoredHeads(expected: Record<string, number>): Promise<void> {
  const stored = await storedLogHeads(db);
  expect(stored).toEqual(await highestLogSeqs(db));
  expect(Object.fromEntries(stored.map(({ doc, head }) => [doc, head]))).toEqual(expected);
}

test('a single append, a batch append and an atomic multi-document append each leave the stored head at the highest seq', async () => {
  const notes = await created(storedDocumentPath('notes.md'));
  const guide = await created(storedDocumentPath('guide.md'));

  await appender.append(update(notes, '# Notes\n'), 'fail-fast');
  await expectStoredHeads({ [notes.doc]: 1 });

  await appender.appendBatch(
    [update(notes, 'two\n'), update(notes, 'three\n'), update(notes, 'four\n')],
    'fail-fast',
  );
  await expectStoredHeads({ [notes.doc]: 4 });

  await appender.appendAtomic([
    update(guide, '# Guide\n'),
    update(notes, 'five\n'),
    update(guide, 'step\n'),
  ]);
  await expectStoredHeads({ [notes.doc]: 5, [guide.doc]: 2 });
});

test('creating a document with initial content sets its stored head to 1', async () => {
  const seed = new Y.Doc();
  seed.getText('source').insert(0, '# Seeded\n');
  const result = await storage.docRegistry.createSeeded(
    storedDocumentPath('seeded.md'),
    { actor: 'agent-test', session: 'session-test', summary: undefined },
    Y.encodeStateAsUpdate(seed),
  );
  seed.destroy();
  if (!result.ok) throw new Error(`seeded create failed: ${result.reason}`);

  await expectStoredHeads({ [result.id]: 1 });
});

test('a caller-sequenced insert advances the stored head, and a later append continues above it', async () => {
  const notes = await created(storedDocumentPath('notes.md'));
  await appender.append(update(notes, '# Notes\n'), 'fail-fast');
  await db.transaction((tx) =>
    insertUpdateFixture(tx, {
      docId: notes.doc,
      epoch: notes.epoch,
      seq: 2,
      bytes: nextUpdate(notes.doc, 'from disk\n'),
      principal: 'file-system',
      session: 'filesync:test',
      brainId,
      actorTimestamp: Date.now(),
    }),
  );
  await expectStoredHeads({ [notes.doc]: 2 });

  expect(await appender.append(update(notes, 'three\n'), 'fail-fast')).toMatchObject({
    firstSeq: 3,
    lastSeq: 3,
  });
  await expectStoredHeads({ [notes.doc]: 3 });
});

test('a DocLog append takes the seq after the stored head even when every row has been pruned', async () => {
  const notes = await created(storedDocumentPath('notes.md'));
  await appender.append(update(notes, '# Notes\n'), 'fail-fast');
  await appender.append(update(notes, 'two\n'), 'fail-fast');
  await pruneLogThroughHead(db, { id: notes.doc, epoch: notes.epoch }, 2);

  const seq = await db.transaction((tx) =>
    appendLogUpdate(tx, {
      docId: notes.doc,
      epoch: notes.epoch,
      bytes: nextUpdate(notes.doc, 'three\n'),
      principal: 'file-system',
      session: 'filesync:test',
      brainId,
      actorTimestamp: Date.now(),
    }),
  );

  expect(seq).toBe(3);
  expect(await storedLogHeads(db)).toEqual([{ doc: notes.doc, epoch: notes.epoch, head: 3 }]);
  const replayed = new Y.Doc();
  await replayDocState(db, replayed, notes.doc, notes.epoch, 3);
  expect(replayed.getText('source').toString()).toBe('# Notes\ntwo\nthree\n');
  replayed.destroy();
});
