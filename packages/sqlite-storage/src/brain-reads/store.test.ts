import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger } from '@inkeep/openknowledge-server';
import { createBrainReadService } from '@inkeep/openknowledge-server/brain-reads';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { FaultInjectingArchive } from '../archive/fault-injecting-archive.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import {
  appendText,
  createSealDoc,
  openSealFixture,
  sealCommitted,
} from '../doclog/seal.test-helper.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { HeadMirrorProjector } from '../persistence/head-mirror.ts';
import { createSqlitePersistence } from '../persistence/persistence.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { createSqliteBrainReadBackend, createSqliteBrainReadStore } from './store.ts';

let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let appender: UpdateAppender;
let brainId: string;
let statements: string[];

beforeAll(() => setRuntimeLoggerFactory(getLogger));
beforeEach(async () => {
  statements = [];
  db = openNodeSqliteDb(':memory:', { interceptor: (text) => statements.push(text) });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
});
afterEach(() => {
  appender.destroy();
  db.close();
});

function backend(maxEntries?: number) {
  return createSqliteBrainReadBackend({
    db,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
    ...(maxEntries === undefined ? {} : { maxEntries }),
  });
}

async function written(name: DocumentPath, parts: readonly string[]) {
  const created = await registry.create(name);
  if (!created.ok) throw new Error(created.reason);
  const epoch = registry.currentEpochForPath(name);
  if (!epoch) throw new Error('missing epoch');
  const document = new Y.Doc();
  for (const part of parts) {
    const before = Y.encodeStateVector(document);
    document.getText('source').insert(document.getText('source').length, part);
    await appender.append({
      epoch,
      bytes: Y.encodeStateAsUpdate(document, before),
      metadata: {
        actor: 'agent-exec',
        session: 'test',
        onBehalfOf: 'principal',
        workspace: brainId,
        doc: created.id,
        timestamp: 1_700_000_000_000,
        summary: undefined,
      },
    });
  }
  document.destroy();
  return { id: created.id, epoch };
}

test('reads current persisted content independently from a stale mirrored head', async () => {
  const page = await written(storedDocumentPath('notes/page.md'), ['alpha', ' beta']);
  const reads = backend();
  expect(await reads.read({ documentId: page.id, source: 'persisted' })).toEqual({
    ok: true,
    content: 'alpha beta',
    version: { epoch: page.epoch, seq: 2 },
  });
  expect(await reads.read({ documentId: page.id, source: 'mirror' })).toEqual({
    ok: false,
    reason: 'not-mirrored',
  });
  expect((await reads.catalog()).documents).toMatchObject([{ id: page.id, path: 'notes/page.md' }]);
});

async function append(name: DocumentPath, part: string) {
  const lineage = registry.lookupForLoad(name);
  if (!lineage) throw new Error('missing lineage');
  const persistence = createSqlitePersistence({
    db,
    registry,
    archive: NULL_ARCHIVE,
    archivedReads: new ArchivedReadGate(),
  });
  const document = new Y.Doc();
  if (!persistence.replayStoredState) throw new Error('missing stored replay');
  const read = await persistence.replayStoredState(name, document);
  if (!read.ok) throw new Error(read.reason);
  const before = Y.encodeStateVector(document);
  document.getText('source').insert(document.getText('source').length, part);
  await appender.append({
    epoch: lineage.epoch,
    bytes: Y.encodeStateAsUpdate(document, before),
    metadata: {
      actor: 'agent-exec',
      session: 'test',
      onBehalfOf: 'principal',
      workspace: brainId,
      doc: lineage.id,
      timestamp: 1_700_000_000_001,
      summary: undefined,
    },
  });
  document.destroy();
}

test('keeps persisted and mirrored versions separate and refuses stale catalog candidates', async () => {
  const page = await written(storedDocumentPath('page.md'), ['first']);
  const projector = new HeadMirrorProjector({ db, registry });
  await projector.project(page.id);
  const reads = backend();
  const before = await reads.catalog();
  await append(storedDocumentPath('page.md'), ' second');
  expect(await reads.read({ documentId: page.id, source: 'mirror' })).toEqual({
    ok: true,
    content: 'first',
    version: { epoch: page.epoch, seq: 1 },
  });
  expect(await reads.read({ documentId: page.id, source: 'persisted' })).toEqual({
    ok: true,
    content: 'first second',
    version: { epoch: page.epoch, seq: 2 },
  });
  expect((await reads.metadata([page.id])).get(page.id)).toEqual({
    persistedVersion: { epoch: page.epoch, seq: 2 },
    modifiedAt: expect.any(Number),
    mirrored: { version: { epoch: page.epoch, seq: 1 }, byteLength: 5 },
  });
  const after = await reads.catalog();
  expect(after.revision).not.toBe(before.revision);
  expect(
    await reads.candidates({
      revision: before.revision,
      documentIds: [page.id],
      needles: ['second'],
    }),
  ).toEqual({ ok: false, reason: 'revision-changed', revision: after.revision });
  expect(
    await reads.candidates({
      revision: after.revision,
      documentIds: [page.id],
      needles: ['second'],
    }),
  ).toMatchObject({ ok: true, documentIds: [page.id] });
});

test('reads an exact earlier sequence and refuses a different epoch or mirrored version', async () => {
  const page = await written(storedDocumentPath('page.md'), ['first', ' second']);
  const reads = backend();
  expect(
    await reads.read({
      documentId: page.id,
      source: 'persisted',
      version: { epoch: page.epoch, seq: 1 },
    }),
  ).toEqual({ ok: true, content: 'first', version: { epoch: page.epoch, seq: 1 } });
  expect(
    await reads.read({
      documentId: page.id,
      source: 'persisted',
      version: { epoch: randomUUID(), seq: 1 },
    }),
  ).toEqual({ ok: false, reason: 'version-mismatch' });
  await new HeadMirrorProjector({ db, registry }).project(page.id);
  expect(
    await reads.read({
      documentId: page.id,
      source: 'mirror',
      version: { epoch: page.epoch, seq: 1 },
    }),
  ).toEqual({ ok: false, reason: 'version-mismatch' });
});

test('narrows ASCII mirrors but retains Unicode and unmirrored candidates within this brain', async () => {
  const matching = await written(storedDocumentPath('matching.md'), ['a needle here']);
  const absent = await written(storedDocumentPath('absent.md'), ['ordinary text']);
  const unicode = await written(storedDocumentPath('unicode.md'), ['Kelvin']);
  const missing = await written(storedDocumentPath('missing.md'), ['new text']);
  const projector = new HeadMirrorProjector({ db, registry });
  for (const page of [matching, absent, unicode]) await projector.project(page.id);
  const otherRegistry = await createSqliteDocRegistry({ db, brainId: randomUUID() });
  const other = await otherRegistry.create(storedDocumentPath('other.md'));
  if (!other.ok) throw new Error(other.reason);
  const reads = backend();
  const { revision } = await reads.catalog();
  const documentIds = [matching.id, absent.id, unicode.id, missing.id, other.id];
  expect(await reads.candidates({ revision, documentIds, needles: ['needle'] })).toMatchObject({
    ok: true,
    documentIds: [matching.id, unicode.id, missing.id],
  });
  expect(await reads.candidates({ revision, documentIds, needles: ['k'] })).toMatchObject({
    ok: true,
    documentIds: [unicode.id, missing.id],
  });
  expect(await reads.candidates({ revision, documentIds, needles: ['É'] })).toMatchObject({
    ok: true,
    documentIds: documentIds.slice(0, 4),
  });
  expect(await reads.read({ documentId: other.id, source: 'persisted' })).toEqual({
    ok: false,
    reason: 'not-found',
  });
  expect((await reads.metadata([other.id, absent.id])).has(other.id)).toBe(false);
});

test('excludes projected ASCII misses with whitespace while retaining uncertain sources and literal matches', async () => {
  const matching = await written(storedDocumentPath('matching.md'), ['# Title\nneedle\tvalue\r\n']);
  const absent = await written(storedDocumentPath('absent.md'), ['# Ordinary\n\ttext\r\n']);
  const kelvin = await written(storedDocumentPath('kelvin.md'), ['Kelvin\n']);
  const accented = await written(storedDocumentPath('accented.md'), ['café\n']);
  const stale = await written(storedDocumentPath('stale.md'), ['ordinary\n']);
  const missing = await written(storedDocumentPath('missing.md'), ['ordinary\n']);
  const literal = await written(storedDocumentPath('literal.md'), ['# Paths\n100%_done\\path\n']);
  const wildcardMiss = await written(storedDocumentPath('wildcard-miss.md'), [
    '# Paths\n100XXdone/path\n',
  ]);
  const historicalNul = await written(storedDocumentPath('historical-nul.md'), ['ordinary\0text']);
  const projector = new HeadMirrorProjector({ db, registry });
  for (const page of [
    matching,
    absent,
    kelvin,
    accented,
    stale,
    literal,
    wildcardMiss,
    historicalNul,
  ]) {
    await projector.project(page.id);
  }
  await append(storedDocumentPath('stale.md'), 'needle');
  const reads = backend();
  const { revision } = await reads.catalog();
  const documentIds = [
    matching.id,
    absent.id,
    kelvin.id,
    accented.id,
    stale.id,
    missing.id,
    literal.id,
    wildcardMiss.id,
    historicalNul.id,
  ];
  expect(await reads.candidates({ revision, documentIds, needles: ['needle'] })).toMatchObject({
    ok: true,
    documentIds: [matching.id, kelvin.id, accented.id, stale.id, missing.id, historicalNul.id],
  });
  expect(
    await reads.candidates({ revision, documentIds, needles: ['100%_done\\path'] }),
  ).toMatchObject({
    ok: true,
    documentIds: [kelvin.id, accented.id, stale.id, missing.id, literal.id, historicalNul.id],
  });
});

test('refuses an oversized catalog rather than silently returning a partial listing', async () => {
  await written(storedDocumentPath('one.md'), ['a']);
  await written(storedDocumentPath('two.md'), ['b']);
  await expect(backend(1).catalog()).rejects.toMatchObject({
    name: 'ProjectReadBackendLimitError',
    maxEntries: 1,
  });
});

test('reads one page and its metadata without listing the whole brain', async () => {
  const page = await written(storedDocumentPath('notes/page.md'), ['original']);
  await written(storedDocumentPath('one.md'), ['a']);
  await written(storedDocumentPath('two.md'), ['b']);
  const store = createSqliteBrainReadStore({
    db,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
    maxEntries: 1,
  });
  await expect(store.catalog()).rejects.toMatchObject({ name: 'ProjectReadBackendLimitError' });
  expect(await store.metadata([page.id])).toEqual([
    {
      status: 'ok',
      documentId: page.id,
      path: 'notes/page.md',
      persistedVersion: { epoch: page.epoch, seq: 1 },
      mirror: null,
    },
  ]);
  expect(await store.read({ documentId: page.id, source: 'persisted' })).toMatchObject({
    status: 'ok',
    text: 'original',
  });
  expect(
    await store.read({
      documentId: page.id,
      source: 'persisted',
      version: { epoch: page.epoch, seq: 9 },
    }),
  ).toMatchObject({
    status: 'version-unavailable',
    currentVersion: { epoch: page.epoch, seq: 1 },
  });
});

test('retains ASCII matches crossing stored markdown chunk boundaries', async () => {
  const page = await written(storedDocumentPath('large.md'), [
    `${'x'.repeat(512 * 1024 - 3)}boundary-needle`,
  ]);
  await new HeadMirrorProjector({ db, registry }).project(page.id);
  const reads = backend();
  const { revision } = await reads.catalog();
  expect(
    await reads.candidates({ revision, documentIds: [page.id], needles: ['boundary-needle'] }),
  ).toMatchObject({ ok: true, documentIds: [page.id] });
});

test('normalizes actual folder identities, filenames and metadata for the shared service', async () => {
  const page = await written(storedDocumentPath('notes/page.md'), ['original']);
  const store = createSqliteBrainReadStore({
    db,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
  });
  const catalog = await store.catalog();
  const folder = (
    await db.query<{ folder_id: string }>('SELECT folder_id FROM folders WHERE brain_id = ?', [
      brainId,
    ])
  ).rows[0];
  if (!folder) throw new Error('missing folder');
  expect(catalog.entries).toEqual([
    { kind: 'folder', folderId: folder.folder_id, path: 'notes' },
    { kind: 'document', documentId: page.id, path: 'notes/page.md' },
  ]);
  expect(await store.read({ documentId: page.id, source: 'persisted' })).toEqual({
    status: 'ok',
    text: 'original',
    version: { epoch: page.epoch, seq: 1 },
  });
  expect(
    await store.read({
      documentId: page.id,
      source: 'persisted',
      version: { epoch: page.epoch, seq: 5 },
    }),
  ).toEqual({
    status: 'version-unavailable',
    requestedVersion: { epoch: page.epoch, seq: 5 },
    currentVersion: { epoch: page.epoch, seq: 1 },
  });
  expect(await store.read({ documentId: page.id, source: 'mirror' })).toEqual({
    status: 'mirror-unavailable',
  });
  expect(await store.metadata([page.id, 'unknown'])).toEqual([
    {
      status: 'ok',
      documentId: page.id,
      path: 'notes/page.md',
      persistedVersion: { epoch: page.epoch, seq: 1 },
      mirror: null,
    },
    { status: 'not-found', documentId: 'unknown' },
  ]);
});

test('replays a current persisted head when its mirrored payload fails integrity validation', async () => {
  const page = await written(storedDocumentPath('page.md'), ['intact text']);
  await new HeadMirrorProjector({ db, registry }).project(page.id);
  await db.query('UPDATE doc_md_heads SET total_bytes = total_bytes + 1 WHERE doc_id = ?', [
    page.id,
  ]);
  const reads = backend();
  await expect(reads.read({ documentId: page.id, source: 'mirror' })).rejects.toMatchObject({
    name: 'StoredMarkdownManifestError',
  });
  expect(await reads.read({ documentId: page.id, source: 'persisted' })).toEqual({
    ok: true,
    content: 'intact text',
    version: { epoch: page.epoch, seq: 1 },
  });
});

test('catalog, metadata, candidates and exact text acquisition perform no SQLite writes', async () => {
  const page = await written(storedDocumentPath('notes/page.md'), ['first', ' second']);
  await new HeadMirrorProjector({ db, registry }).project(page.id);
  const reads = backend();
  statements.length = 0;
  const { revision } = await reads.catalog();
  expect(await reads.read({ documentId: page.id, source: 'persisted' })).toMatchObject({
    ok: true,
  });
  expect(await reads.read({ documentId: page.id, source: 'mirror' })).toMatchObject({ ok: true });
  expect(
    await reads.read({
      documentId: page.id,
      source: 'persisted',
      version: { epoch: page.epoch, seq: 1 },
    }),
  ).toMatchObject({ ok: true, content: 'first' });
  expect((await reads.metadata([page.id])).has(page.id)).toBe(true);
  expect(
    await reads.candidates({ revision, documentIds: [page.id], needles: ['second'] }),
  ).toMatchObject({ ok: true, documentIds: [page.id] });
  expect(statements.some((statement) => /SELECT/i.test(statement))).toBe(true);
  expect(
    statements.filter((statement) =>
      /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(statement),
    ),
  ).toEqual([]);
});

test('a temporary archived exact-version read failure stays service-unavailable and can recover', async () => {
  const fixture = await openSealFixture();
  const page = await createSealDoc(fixture, storedDocumentPath('archived.md'));
  try {
    await appendText(fixture, page, ['first', ' second']);
    await sealCommitted(fixture, page, Date.UTC(2026, 9, 21));
    await fixture.db.transaction((tx) => {
      tx.query('DELETE FROM doc_update_chunks WHERE doc_id = ?', [page.docId]);
      tx.query('DELETE FROM doc_updates WHERE doc_id = ?', [page.docId]);
      tx.query('DELETE FROM doc_keyframe_chunks WHERE doc_id = ?', [page.docId]);
      tx.query('DELETE FROM doc_keyframes WHERE doc_id = ?', [page.docId]);
    });
    const archive = new FaultInjectingArchive(fixture.archive);
    const store = createSqliteBrainReadStore({
      db: fixture.db,
      registry: fixture.registry,
      persistence: createSqlitePersistence({
        db: fixture.db,
        registry: fixture.registry,
        archive,
        archivedReads: new ArchivedReadGate(),
      }),
    });
    const request = {
      documentId: page.docId,
      source: 'persisted' as const,
      version: { epoch: page.epoch, seq: 1 },
    };
    expect(await store.read(request)).toMatchObject({ status: 'ok', text: 'first' });
    archive.failNext(1);
    await expect(store.read(request)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(await store.read(request)).toMatchObject({ status: 'ok', text: 'first' });
  } finally {
    page.source.destroy();
    fixture.close();
  }
});

test('a normalized candidate scan rejects an obsolete SQLite revision with a typed precondition', async () => {
  const page = await written(storedDocumentPath('page.md'), ['first']);
  const store = createSqliteBrainReadStore({
    db,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
  });
  const { revision } = await store.catalog();
  await append(storedDocumentPath('page.md'), ' second');
  await expect(
    store.candidates({ revision, documentIds: [page.id], texts: ['second'] }),
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

test('reuses saved text across callers while observing new heads and keeping stale mirrors separate', async () => {
  const page = await written(storedDocumentPath('reuse.md'), ['one']);
  const sources: string[] = [];
  const reads = createSqliteBrainReadBackend({
    db,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
    textReuse: { maxBytes: 4096, maxEntries: 2 },
    onStoredHeadRead: (source) => sources.push(source),
  });
  const input = { documentId: page.id, source: 'persisted' as const };
  expect(await reads.read(input)).toMatchObject({ ok: true, content: 'one', version: { seq: 1 } });
  expect(await reads.read(input)).toMatchObject({ ok: true, content: 'one', version: { seq: 1 } });
  expect(sources).toEqual(['replay', 'reuse']);
  await new HeadMirrorProjector({ db, registry }).project(page.id);
  await append(storedDocumentPath('reuse.md'), ' two');
  expect(await reads.read(input)).toMatchObject({
    ok: true,
    content: 'one two',
    version: { seq: 2 },
  });
  expect(await reads.read({ ...input, source: 'mirror' })).toMatchObject({
    ok: true,
    content: 'one',
    version: { seq: 1 },
  });
  expect(await reads.read(input)).toMatchObject({
    ok: true,
    content: 'one two',
    version: { seq: 2 },
  });
  expect(await reads.read({ ...input, version: { epoch: page.epoch, seq: 1 } })).toMatchObject({
    ok: true,
    content: 'one',
    version: { seq: 1 },
  });
  expect(sources).toEqual(['replay', 'reuse', 'replay', 'reuse']);
});

test('bounds reused text by both bytes and entries without changing results', async () => {
  const a = await written(storedDocumentPath('a.md'), ['alpha']);
  const b = await written(storedDocumentPath('b.md'), ['beta']);
  const c = await written(storedDocumentPath('c.md'), ['x'.repeat(2048)]);
  const sources: string[] = [];
  const reads = createSqliteBrainReadBackend({
    db,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
    textReuse: { maxBytes: 1024, maxEntries: 1 },
    onStoredHeadRead: (source) => sources.push(source),
  });
  for (const [page, content] of [
    [a, 'alpha'],
    [b, 'beta'],
    [a, 'alpha'],
    [c, 'x'.repeat(2048)],
    [c, 'x'.repeat(2048)],
  ] as const) {
    expect(await reads.read({ documentId: page.id, source: 'persisted' })).toMatchObject({
      ok: true,
      content,
    });
  }
  expect(sources).toEqual(['replay', 'replay', 'replay', 'replay', 'replay']);
});

test('cannot return reused text for a deleted document or a recreated path and leaves stored state unchanged', async () => {
  const page = await written(storedDocumentPath('recreated.md'), ['old']);
  const sources: string[] = [];
  const reads = createSqliteBrainReadBackend({
    db,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
    textReuse: { maxBytes: 4096, maxEntries: 4 },
    onStoredHeadRead: (source) => sources.push(source),
  });
  const state = async () => ({
    updates: (await db.query('SELECT * FROM doc_updates ORDER BY doc_id,epoch,seq')).rows,
    mirrors: (await db.query('SELECT * FROM doc_md_heads ORDER BY doc_id')).rows,
  });
  const before = await state();
  for (let i = 0; i < 16; i++)
    expect(await reads.read({ documentId: page.id, source: 'persisted' })).toMatchObject({
      ok: true,
      content: 'old',
    });
  expect(await state()).toEqual(before);
  expect(sources.filter((source) => source === 'reuse')).toHaveLength(15);
  expect(
    await registry.delete({
      scope: 'doc',
      path: storedDocumentPath('recreated.md'),
      attribution: { actor: 'test', session: 'delete', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  expect(await reads.read({ documentId: page.id, source: 'persisted' })).toEqual({
    ok: false,
    reason: 'not-found',
  });
  const replacement = await written(storedDocumentPath('recreated.md'), ['new']);
  expect(replacement.id).not.toBe(page.id);
  expect(await reads.read({ documentId: replacement.id, source: 'persisted' })).toMatchObject({
    ok: true,
    content: 'new',
  });
  expect(await reads.read({ documentId: page.id, source: 'persisted' })).toEqual({
    ok: false,
    reason: 'not-found',
  });
});

test('evicts reused text when aggregate string bytes exceed the budget before the entry limit', async () => {
  const a = await written(storedDocumentPath('byte-a.md'), ['a'.repeat(300)]);
  const b = await written(storedDocumentPath('byte-b.md'), ['b'.repeat(300)]);
  const sources: string[] = [];
  const reads = createSqliteBrainReadBackend({
    db,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
    textReuse: { maxBytes: 1024, maxEntries: 16 },
    onStoredHeadRead: (source) => sources.push(source),
  });
  for (const [page, content] of [
    [a, 'a'.repeat(300)],
    [b, 'b'.repeat(300)],
    [a, 'a'.repeat(300)],
  ] as const) {
    expect(await reads.read({ documentId: page.id, source: 'persisted' })).toMatchObject({
      ok: true,
      content,
    });
  }
  expect(sources).toEqual(['replay', 'replay', 'replay']);
});

test('keeps reused text bytes exact when two overlapping reads of one version both miss', async () => {
  const a = await written(storedDocumentPath('overlap-a.md'), ['a'.repeat(300)]);
  const b = await written(storedDocumentPath('overlap-b.md'), ['b'.repeat(300)]);
  const sources: string[] = [];
  let held = 0;
  const { promise: both, resolve: open } = Promise.withResolvers<void>();
  let gating = false;
  const gated: NodeBrainDb = Object.create(db, {
    transaction: {
      value: async (...args: Parameters<NodeBrainDb['transaction']>) => {
        const result = await db.transaction(...args);
        if (gating) {
          held++;
          if (held === 2) open();
          await both;
        }
        return result;
      },
    },
  });
  const reads = createSqliteBrainReadBackend({
    db: gated,
    registry,
    persistence: createSqlitePersistence({
      db,
      registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
    textReuse: { maxBytes: 1600, maxEntries: 16 },
    onStoredHeadRead: (source) => sources.push(source),
  });
  const first = { documentId: a.id, source: 'persisted' as const };
  gating = true;
  await Promise.all([reads.read(first), reads.read(first)]);
  gating = false;
  expect(held).toBe(2);
  expect(sources).toEqual(['replay', 'replay']);
  await reads.read({ documentId: b.id, source: 'persisted' });
  sources.length = 0;
  expect(await reads.read(first)).toMatchObject({ ok: true, content: 'a'.repeat(300) });
  expect(await reads.read({ documentId: b.id, source: 'persisted' })).toMatchObject({
    ok: true,
    content: 'b'.repeat(300),
  });
  expect(sources).toEqual(['reuse', 'reuse']);
});

test('services sharing a store keep fresh persisted reads, stale mirror choice and held older snapshots', async () => {
  const page = await written(storedDocumentPath('shared-byte-page.md'), ['first generation bytes']);
  const persistence = createSqlitePersistence({
    db,
    registry,
    archive: NULL_ARCHIVE,
    archivedReads: new ArchivedReadGate(),
  });
  const store = createSqliteBrainReadStore({ db, registry, persistence });
  const a = createBrainReadService(store, { authorize: async () => {} });
  const b = createBrainReadService(store, { authorize: async () => {} });
  try {
    await a.service.readDocumentTexts({
      documents: [{ documentId: page.id, source: 'persisted' }],
    });
    const second = (
      await b.service.readDocumentTexts({
        documents: [{ documentId: page.id, source: 'persisted' }],
      })
    ).documents[0];
    expect(second).toMatchObject({ status: 'ok', text: 'first generation bytes' });
    const held = await a.service.streamDocumentTexts({
      documents: [{ documentId: page.id, source: 'persisted' }],
    });
    expect((await held.next()).value).toMatchObject({
      kind: 'begin',
      version: { epoch: page.epoch, seq: 1 },
    });
    await append(storedDocumentPath('shared-byte-page.md'), ' changed');
    const fresh = (
      await b.service.readDocumentTexts({
        documents: [{ documentId: page.id, source: 'persisted' }],
      })
    ).documents[0];
    expect(fresh).toMatchObject({
      status: 'ok',
      version: { epoch: page.epoch, seq: 2 },
      totalBytes: 30,
    });
    const mirror = (
      await b.service.readDocumentTexts({ documents: [{ documentId: page.id, source: 'mirror' }] })
    ).documents[0];
    expect(mirror).toMatchObject({ status: 'mirror-unavailable' });
    const rest = [];
    for await (const event of held) rest.push(event);
    expect(rest).toMatchObject([
      { kind: 'chunk', text: 'first generation bytes' },
      { kind: 'end', totalBytes: 22 },
    ]);
  } finally {
    a.close();
    b.close();
  }
});
