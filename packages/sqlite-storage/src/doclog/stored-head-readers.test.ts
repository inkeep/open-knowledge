import { randomUUID } from 'node:crypto';
import { getLogger } from '@inkeep/openknowledge-server';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import type { DocId, DocName, StoredHeadEntry } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { sealBrainImport } from '../brain-import/apply.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { HeadMirrorProjector } from '../persistence/head-mirror.ts';
import { createStoredHeadsReader } from '../persistence/head-mirror-read.ts';
import { selectStaleHeadMirrorDocs } from '../persistence/head-mirror-sweep.ts';
import { StoredMarkdownManifestError } from '../persistence/payloads.ts';
import { createSqlitePersistence } from '../persistence/persistence.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { ArchivedReadGate } from './archived-reads.ts';
import { pruneLogThroughHead } from './log-heads.test-helper.ts';

let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let appender: UpdateAppender;
let brainId: string;

beforeAll(() => {
  setRuntimeLoggerFactory(getLogger);
});

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
});

afterEach(() => {
  vi.restoreAllMocks();
  appender.destroy();
  db.close();
});

async function written(
  name: DocName,
  words: readonly string[],
): Promise<{ readonly id: DocId; readonly epoch: string }> {
  const created = await registry.create(name);
  if (!created.ok) throw new Error(`create ${name} failed: ${created.reason}`);
  const epoch = registry.currentEpochForName(name);
  if (epoch === undefined) throw new Error(`no epoch for ${name}`);
  const source = new Y.Doc();
  for (const word of words) {
    const before = Y.encodeStateVector(source);
    source.getText('source').insert(source.getText('source').length, word);
    await appender.append({
      epoch,
      bytes: Y.encodeStateAsUpdate(source, before),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brainId,
        doc: created.id,
        timestamp: Date.now(),
        summary: undefined,
      },
    });
  }
  source.destroy();
  return { id: created.id, epoch };
}

async function readHeads(name: DocName, docId: DocId) {
  const persistence = createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
    replayPendingSearchHeads: true,
  });
  const replayed = new Y.Doc();
  const replay = await persistence.replayStoredState?.(name, replayed);
  const stored = await persistence.readStoredHead(name);
  const pending = (await persistence.readStoredHeads()).find((head) => head.name === name);
  const stale = (await selectStaleHeadMirrorDocs(db, brainId)).find((row) => row.docId === docId);
  const reading = {
    replayed: {
      seq: replay?.ok ? replay.version.seq : undefined,
      content: replayed.getText('source').toString(),
    },
    stored: stored.ok ? { seq: stored.version?.seq, content: stored.content } : stored.reason,
    stat: (await persistence.statStoredHeads?.([name]))?.get(name)?.version?.seq,
    pending: { changeKey: pending?.changeKey, content: pending?.content },
    stale: stale?.headSeq,
  };
  replayed.destroy();
  return reading;
}

test('a document pruned through its head keeps that head in every stored-head reader', async () => {
  const doc = await written('notes/pruned', ['alpha ', 'beta ', 'gamma']);
  const before = await readHeads('notes/pruned', doc.id);
  expect(before).toEqual({
    replayed: { seq: 3, content: 'alpha beta gamma' },
    stored: { seq: 3, content: 'alpha beta gamma' },
    stat: 3,
    pending: { changeKey: `${doc.epoch}:3`, content: 'alpha beta gamma' },
    stale: 3,
  });

  await pruneLogThroughHead(db, doc, 3);

  expect(await readHeads('notes/pruned', doc.id)).toEqual(before);
  const projector = new HeadMirrorProjector({ db, registry });
  expect(await projector.project(doc.id)).toEqual({ projected: true, epoch: doc.epoch, seq: 3 });
  const mirrored = await createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
  }).readMirroredHead?.('notes/pruned');
  expect(mirrored).toEqual({
    ok: true,
    content: 'alpha beta gamma',
    version: { epoch: doc.epoch, seq: 3 },
  });
});

test('projecting a page whose mirror already holds its log head replays nothing', async () => {
  const page = await written('notes/current', ['alpha ', 'beta']);
  const projector = new HeadMirrorProjector({ db, registry });
  expect(await projector.project(page.id)).toEqual({ projected: true, epoch: page.epoch, seq: 2 });
  const [stored] = (
    await db.query<{ total_bytes: number }>(
      'SELECT total_bytes FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = 2',
      [page.id, page.epoch],
    )
  ).rows;
  if (!stored) throw new Error('the update is not stored');
  await db.query('UPDATE doc_updates SET bytes0 = ? WHERE doc_id = ? AND epoch = ? AND seq = 2', [
    new Uint8Array(stored.total_bytes).fill(0xff),
    page.id,
    page.epoch,
  ]);

  expect(await projector.project(page.id)).toEqual({ projected: false, reason: 'superseded' });
});

test('a stored head whose mirror trails its log is stated as lagging', async () => {
  const doc = await written('notes/behind', ['alpha ', 'beta ']);
  const projector = new HeadMirrorProjector({ db, registry });
  expect(await projector.project(doc.id)).toEqual({ projected: true, epoch: doc.epoch, seq: 2 });
  const persistence = createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
  });
  expect(
    (await persistence.statStoredHeads?.(['notes/behind']))?.get('notes/behind'),
  ).not.toHaveProperty('lagging');

  const source = new Y.Doc();
  const replayed = await persistence.replayStoredState?.('notes/behind', source);
  expect(replayed?.ok).toBe(true);
  const before = Y.encodeStateVector(source);
  source.getText('source').insert(source.getText('source').length, 'gamma');
  await appender.append({
    epoch: doc.epoch,
    bytes: Y.encodeStateAsUpdate(source, before),
    metadata: {
      actor: 'agent-exec',
      session: 'writer',
      onBehalfOf: 'principal',
      workspace: brainId,
      doc: doc.id,
      timestamp: Date.now(),
      summary: undefined,
    },
  });
  source.destroy();

  expect(
    (await persistence.statStoredHeads?.(['notes/behind']))?.get('notes/behind'),
  ).toMatchObject({
    version: { epoch: doc.epoch, seq: 3 },
    lagging: true,
  });
  expect(await persistence.readStoredHead('notes/behind')).toMatchObject({
    ok: true,
    content: 'alpha beta gamma',
  });
});

test('an import seal enqueues search at the stored head of a document pruned through its head', async () => {
  const doc = await written('notes/imported', ['alpha ', 'beta ', 'gamma']);
  await pruneLogThroughHead(db, doc, 3);
  await db.query('DELETE FROM search_jobs');

  await db.transaction((tx) => sealBrainImport(tx, { brainId, now: 1_700_000_000_000 }), {
    alarmScheduling: true,
  });

  const jobs = await db.query<{ doc_id: string; epoch: string; through_seq: number }>(
    'SELECT doc_id, epoch, through_seq FROM search_jobs',
  );
  expect(jobs.rows).toEqual([{ doc_id: doc.id, epoch: doc.epoch, through_seq: 3 }]);
});

async function appendText(name: DocName, text: string): Promise<number> {
  const lineage = registry.lookupForLoad(name);
  if (!lineage) throw new Error(`${name} is not registered`);
  const source = new Y.Doc();
  const replayed = await createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
  }).replayStoredState?.(name, source);
  if (!replayed?.ok) throw new Error(`${name} did not replay`);
  const before = Y.encodeStateVector(source);
  source.getText('source').insert(source.getText('source').length, text);
  await appender.append({
    epoch: lineage.epoch,
    bytes: Y.encodeStateAsUpdate(source, before),
    metadata: {
      actor: 'editor',
      session: 'socket',
      onBehalfOf: 'principal',
      workspace: brainId,
      doc: lineage.id,
      timestamp: Date.now(),
      summary: undefined,
    },
  });
  source.destroy();
  return replayed.version.seq + 1;
}

async function corruptUpdate(doc: { readonly id: DocId; readonly epoch: string }, seq: number) {
  await db.query('UPDATE doc_updates SET bytes0 = ? WHERE doc_id = ? AND epoch = ? AND seq = ?', [
    new Uint8Array([0xff, 0xff, 0xff, 0xff]),
    doc.id,
    doc.epoch,
    seq,
  ]);
}

function projectorPersistence(projector: HeadMirrorProjector) {
  return createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
    write: { appender, brainId, headMirror: projector },
  });
}

function summarized(heads: readonly StoredHeadEntry[]) {
  return heads
    .map(({ name, content, changeKey }) => ({ name, content, changeKey }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

test('a store whose head mirror is projected in the background reads pages the mirror has not caught up with from their log', async () => {
  const edited = await written('notes/edited', ['alpha ']);
  const projector = new HeadMirrorProjector({ db, registry, trailingMs: 60_000 });
  expect(await projector.project(edited.id)).toMatchObject({ projected: true, seq: 1 });
  expect(await appendText('notes/edited', '![](pic.png)')).toBe(2);
  const unmirrored = await written('notes/new', ['fresh']);
  const steady = await written('steady', ['same']);
  await projector.project(steady.id);
  const persistence = projectorPersistence(projector);

  expect(summarized(await persistence.readStoredHeads())).toEqual([
    { name: 'notes/edited', content: 'alpha ![](pic.png)', changeKey: `${edited.epoch}:2` },
    { name: 'notes/new', content: 'fresh', changeKey: `${unmirrored.epoch}:1` },
    { name: 'steady', content: 'same', changeKey: `${steady.epoch}:1` },
  ]);
  expect(await persistence.readStoredHeadsCapped?.({ limit: 1 })).toEqual({
    truncated: true,
    unindexedCounted: true,
  });
  expect(await persistence.readStoredHeadsCapped?.({ limit: 2 })).toEqual({
    truncated: true,
    unindexedCounted: true,
  });
  expect(await persistence.readStoredHeadsCapped?.({ limit: 3 })).toMatchObject({
    truncated: false,
  });
  expect(await persistence.readStoredHeadsMentioning?.(['pic.png'], { limit: 10 })).toEqual({
    truncated: false,
    heads: [
      { name: 'notes/edited', content: 'alpha ![](pic.png)', changeKey: `${edited.epoch}:2` },
    ],
  });
});

function unreplayableReports(warn: { mock: { calls: unknown[][] } }) {
  return warn.mock.calls
    .map(([fields]) => fields as { docId?: string; epoch?: string; seq?: number; outcome?: string })
    .filter((fields) => fields.docId !== undefined)
    .map(({ docId, epoch, seq, outcome }) => ({ docId, epoch, seq, outcome }))
    .sort((a, b) => String(a.docId).localeCompare(String(b.docId)));
}

test('a lagging page whose log cannot be replayed serves its last mirrored head and is logged once by id while every other page reads current', async () => {
  const warn = vi.spyOn(getLogger('sqlite-storage:head-mirror-read'), 'warn');
  const broken = await written('notes/broken', ['alpha']);
  const projector = new HeadMirrorProjector({ db, registry, trailingMs: 60_000 });
  await projector.project(broken.id);
  await corruptUpdate(broken, await appendText('notes/broken', ' beta'));
  const lost = await written('notes/lost', ['never mirrored']);
  await corruptUpdate(lost, 1);
  const fresh = await written('notes/fresh', ['fresh']);
  const persistence = projectorPersistence(projector);

  for (let read = 0; read < 2; read++)
    expect(summarized(await persistence.readStoredHeads())).toEqual([
      { name: 'notes/broken', content: 'alpha', changeKey: `${broken.epoch}:1` },
      { name: 'notes/fresh', content: 'fresh', changeKey: `${fresh.epoch}:1` },
    ]);
  expect(unreplayableReports(warn)).toEqual(
    [
      { docId: broken.id, epoch: broken.epoch, seq: 2, outcome: 'served-mirror' },
      { docId: lost.id, epoch: lost.epoch, seq: 1, outcome: 'omitted' },
    ].sort((a, b) => a.docId.localeCompare(b.docId)),
  );
});

test('a lagging page whose log cannot be replayed and whose mirrored head is corrupt rejects the read and logs both errors', async () => {
  const warn = vi.spyOn(getLogger('sqlite-storage:head-mirror-read'), 'warn');
  const broken = await written('notes/broken', ['alpha']);
  const projector = new HeadMirrorProjector({ db, registry, trailingMs: 60_000 });
  await projector.project(broken.id);
  await corruptUpdate(broken, await appendText('notes/broken', ' beta'));
  await db.query('UPDATE doc_md_heads SET total_bytes = total_bytes + 1 WHERE doc_id = ?', [
    broken.id,
  ]);

  const read = projectorPersistence(projector).readStoredHeads();
  await expect(read).rejects.toBeInstanceOf(StoredMarkdownManifestError);
  await expect(read).rejects.toMatchObject({
    message: 'Stored markdown chunks are missing or do not match manifest',
  });
  expect(unreplayableReports(warn)).toEqual([
    { docId: broken.id, epoch: broken.epoch, seq: 2, outcome: 'mirror-read-failed' },
  ]);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      err: expect.objectContaining({ name: 'StoredPayloadIntegrityError' }),
      mirrorErr: expect.objectContaining({ name: 'StoredMarkdownManifestError' }),
    }),
    expect.any(String),
  );
});

test('a lagging page whose stored update does not decode logs the decoder reason with its replay failure', async () => {
  const warn = vi.spyOn(getLogger('sqlite-storage:head-mirror-read'), 'warn');
  const page = await written('notes/garbled', ['alpha']);
  const projector = new HeadMirrorProjector({ db, registry, trailingMs: 60_000 });
  await projector.project(page.id);
  const seq = await appendText('notes/garbled', ' beta');
  const [stored] = (
    await db.query<{ total_bytes: number }>(
      'SELECT total_bytes FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = ?',
      [page.id, page.epoch, seq],
    )
  ).rows;
  if (!stored) throw new Error('the appended update is not stored');
  const garbage = new Uint8Array(stored.total_bytes).fill(0xff);
  const decoderReason = (() => {
    const scratch = new Y.Doc();
    try {
      Y.applyUpdate(scratch, garbage);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      scratch.destroy();
    }
    throw new Error('the garbage update decoded');
  })();
  await db.query('UPDATE doc_updates SET bytes0 = ? WHERE doc_id = ? AND epoch = ? AND seq = ?', [
    garbage,
    page.id,
    page.epoch,
    seq,
  ]);

  expect(summarized(await projectorPersistence(projector).readStoredHeads())).toEqual([
    { name: 'notes/garbled', content: 'alpha', changeKey: `${page.epoch}:1` },
  ]);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      docId: page.id,
      outcome: 'served-mirror',
      err: expect.objectContaining({
        name: 'StoredPayloadIntegrityError',
        message: `Stored update does not apply: ${decoderReason}`,
      }),
    }),
    expect.any(String),
  );
});

test('a page whose corrupt log keeps growing warns again when its log head moves', async () => {
  const warn = vi.spyOn(getLogger('sqlite-storage:head-mirror-read'), 'warn');
  const broken = await written('notes/broken', ['alpha']);
  const projector = new HeadMirrorProjector({ db, registry, trailingMs: 60_000 });
  await projector.project(broken.id);
  await corruptUpdate(broken, await appendText('notes/broken', ' beta'));
  const persistence = projectorPersistence(projector);

  expect(summarized(await persistence.readStoredHeads())).toEqual([
    { name: 'notes/broken', content: 'alpha', changeKey: `${broken.epoch}:1` },
  ]);
  const grown = new Y.Doc();
  grown.getText('source').insert(0, ' more');
  await appender.append({
    epoch: broken.epoch,
    bytes: Y.encodeStateAsUpdate(grown),
    metadata: {
      actor: 'editor',
      session: 'socket',
      onBehalfOf: 'principal',
      workspace: brainId,
      doc: broken.id,
      timestamp: Date.now(),
      summary: undefined,
    },
  });
  grown.destroy();
  expect(summarized(await persistence.readStoredHeads())).toEqual([
    { name: 'notes/broken', content: 'alpha', changeKey: `${broken.epoch}:1` },
  ]);
  expect(unreplayableReports(warn)).toEqual([
    { docId: broken.id, epoch: broken.epoch, seq: 2, outcome: 'served-mirror' },
    { docId: broken.id, epoch: broken.epoch, seq: 3, outcome: 'served-mirror' },
  ]);
});

test('a lagging page the registry cannot name is reported as dropped like a live row it cannot name', async () => {
  const warn = vi.spyOn(getLogger('sqlite-storage:head-mirror-read'), 'warn');
  const unnamed = await written('notes/unnamed', ['never mirrored']);
  const named = await written('notes/named', ['also unmirrored']);
  const reader = createStoredHeadsReader({
    db,
    registry: {
      brainId,
      nameForId: (id) => (id === unnamed.id ? undefined : registry.nameForId(id)),
    },
    replayLagging: 'stale-mirror',
  });

  expect(summarized(await reader())).toEqual([
    { name: 'notes/named', content: 'also unmirrored', changeKey: `${named.epoch}:1` },
  ]);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ dropped: 1, served: 1, brainId }),
    'corpus read dropped pages the registry replica cannot name',
  );
});

test.each([
  [
    'a busy database',
    () => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }),
  ],
  ['an error no classifier recognizes', () => new Error('BrainTransaction is no longer active')],
])(
  '%s while replaying a lagging page rejects the read instead of serving its mirror',
  async (_, failure) => {
    const edited = await written('notes/edited', ['alpha']);
    const projector = new HeadMirrorProjector({ db, registry, trailingMs: 60_000 });
    await projector.project(edited.id);
    await appendText('notes/edited', ' beta');
    const persistence = projectorPersistence(projector);
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation(((...args: unknown[]) => {
      if (new Error().stack?.includes('at replayDocState ')) return Promise.reject(failure());
      return (transaction as (...rest: unknown[]) => unknown)(...args);
    }) as typeof db.transaction);

    await expect(persistence.readStoredHeads()).rejects.toMatchObject({
      message: failure().message,
    });
    spy.mockRestore();
    expect(summarized(await persistence.readStoredHeads())).toEqual([
      { name: 'notes/edited', content: 'alpha beta', changeKey: `${edited.epoch}:2` },
    ]);
  },
);

test('a persistence with a background head mirror refuses to also replay pending search heads', () => {
  expect(() =>
    createSqlitePersistence({
      archivedReads: new ArchivedReadGate(),
      archive: NULL_ARCHIVE,
      db,
      registry,
      replayPendingSearchHeads: true,
      write: { appender, brainId, headMirror: new HeadMirrorProjector({ db, registry }) },
    }),
  ).toThrow('replayPendingSearchHeads cannot be combined with write.headMirror');
});
