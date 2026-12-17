import { createHash, randomUUID } from 'node:crypto';
import { createBrainReadsClient } from '@inkeep/openknowledge-core/brain-reads';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createBrainReadService } from '@inkeep/openknowledge-server/brain-reads';
import {
  createBrainReadRouterClient,
  createBrainReadRpcHandler,
} from '@inkeep/openknowledge-server/brain-reads-rpc';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runBrainCommand } from '../../../server/src/bash/brain-shell.ts';
import { ConnectionViews } from '../../../server/src/bash/connection-views.ts';
import { memoryStore } from '../../../server/src/bash/crdt-fs.test-helper.ts';
import type { Archive } from '../archive/archive.ts';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { FaultInjectingArchive } from '../archive/fault-injecting-archive.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import {
  appendText,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
  sealCommitted,
} from '../doclog/seal.test-helper.ts';
import { HeadMirrorProjector } from '../persistence/head-mirror.ts';
import { createSqlitePersistence } from '../persistence/persistence.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { createSqliteBrainReadStore } from './store.ts';

let fixture: SealFixture;
let documents: SealDoc[];
let closeScopes: (() => void)[];

beforeEach(async () => {
  fixture = await openSealFixture();
  documents = [];
  closeScopes = [];
});

afterEach(() => {
  for (const close of closeScopes) close();
  for (const document of documents) document.source.destroy();
  fixture.close();
});

async function written(name: DocumentPath, parts: readonly string[]) {
  const document = await createSealDoc(fixture, name);
  documents.push(document);
  await appendText(fixture, document, parts);
  return document;
}

function clients(
  options: { registry?: SqliteDocRegistry; archive?: Archive; maxEntries?: number } = {},
) {
  const registry = options.registry ?? fixture.registry;
  const store = createSqliteBrainReadStore({
    db: fixture.db,
    registry,
    persistence: createSqlitePersistence({
      db: fixture.db,
      registry,
      archive: options.archive ?? NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
    }),
    ...(options.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }),
  });
  const directScope = createBrainReadService(store, { authorize: async () => {} });
  const remoteScope = createBrainReadService(store, { authorize: async () => {} });
  closeScopes.push(directScope.close, remoteScope.close);
  const direct = createBrainReadRouterClient(directScope.service);
  const handler = createBrainReadRpcHandler(remoteScope.service);
  const remote = createBrainReadsClient({
    url: 'http://internal/project-reads',
    fetch: async (url, init) => {
      const result = await handler.handle(new Request(url, init), { prefix: '/project-reads' });
      return result.matched ? result.response : new Response(null, { status: 404 });
    },
  });
  return { direct, remote };
}

test('shell text reads preserve mirror choice, recent writes and exact edit bases through either client', async () => {
  const page = await written(storedDocumentPath('plan.md'), ['first\n']);
  await new HeadMirrorProjector({ db: fixture.db, registry: fixture.registry }).project(page.docId);
  await appendText(fixture, page, ['second\n']);
  const { direct, remote } = clients();
  for (const brainReads of [direct, remote]) {
    const fallback = memoryStore({ 'plan.md': 'wrong local text\n' });
    const store = { ...fallback, registry: fixture.registry };
    const mirrored = await runBrainCommand({
      store,
      projectReads: brainReads,
      command: 'cat plan.md',
    });
    expect(mirrored.refusal).toBeUndefined();
    expect(mirrored.stdout).toBe('first\n');
    expect(mirrored.reads).toEqual([
      { path: 'plan.md', documentPath: 'plan.md', version: { epoch: page.epoch, seq: 1 } },
    ]);
    const current = await runBrainCommand({
      store: {
        ...store,
        ledger: {
          ...store.ledger,
          recentlyWrittenDocs: async () => [storedDocumentPath('plan.md')],
        },
      },
      projectReads: brainReads,
      connection: { id: 'self', views: new ConnectionViews() },
      command: 'cat plan.md',
    });
    expect(current.refusal).toBeUndefined();
    expect(current.stdout).toBe('first\nsecond\n');
    const edited = await runBrainCommand({
      store,
      projectReads: brainReads,
      base: new Map([['plan.md', { epoch: page.epoch, seq: 1 }]]),
      command: "printf 'edit\\n' > plan.md",
    });
    expect(edited.refusal).toBeUndefined();
    expect(edited.changes?.documents).toMatchObject([
      { baseVersion: { epoch: page.epoch, seq: 1 }, text: 'edit\n' },
    ]);
    const appended = await runBrainCommand({
      store,
      projectReads: brainReads,
      base: new Map([['plan.md', { epoch: page.epoch, seq: 1 }]]),
      command: "printf 'append\\n' >> plan.md",
    });
    expect(appended.refusal).toBeUndefined();
    expect(appended.changes?.documents).toMatchObject([
      { baseVersion: { epoch: page.epoch, seq: 2 }, text: 'first\nsecond\nappend\n' },
    ]);
    const invalidBase = await runBrainCommand({
      store,
      projectReads: brainReads,
      base: new Map([['plan.md', { epoch: 'wrong-epoch', seq: 1 }]]),
      command: "printf 'edit\\n' > plan.md",
    });
    expect(invalidBase.refusal).toBeDefined();
    expect(invalidBase.changes).toBeUndefined();
  }
});

test('real SQLite current, mirror, exact history and wire metadata agree through direct and RPC clients', async () => {
  const page = await written(storedDocumentPath('notes/page.md'), ['first']);
  await new HeadMirrorProjector({ db: fixture.db, registry: fixture.registry }).project(page.docId);
  await appendText(fixture, page, [' second café 🌍']);
  const { direct, remote } = clients();
  const request = {
    documents: [
      { documentId: page.docId, source: 'persisted' as const },
      { documentId: page.docId, source: 'mirror' as const },
      {
        documentId: page.docId,
        source: 'persisted' as const,
        version: { epoch: page.epoch, seq: 1 },
      },
    ],
  };
  const actual = await remote.readDocumentTexts(request);
  expect(actual).toEqual(await direct.readDocumentTexts(request));
  expect(actual.documents).toMatchObject([
    { status: 'ok', text: 'first second café 🌍', version: { epoch: page.epoch, seq: 2 } },
    { status: 'ok', text: 'first', version: { epoch: page.epoch, seq: 1 } },
    { status: 'ok', text: 'first', version: { epoch: page.epoch, seq: 1 } },
  ]);
  expect(await remote.listProjectEntries({})).toEqual(await direct.listProjectEntries({}));
  const metadata = await remote.getDocumentMetadata({ documentIds: [page.docId, 'missing'] });
  expect(metadata).toEqual(
    await direct.getDocumentMetadata({ documentIds: [page.docId, 'missing'] }),
  );
  expect(metadata.documents).toEqual([
    {
      status: 'ok',
      documentId: page.docId,
      path: 'notes/page.md',
      persistedVersion: { epoch: page.epoch, seq: 2 },
      mirror: { version: { epoch: page.epoch, seq: 1 }, sizeBytes: 5 },
    },
    { status: 'not-found', documentId: 'missing' },
  ]);
});

test('real SQLite Unicode candidate coverage and identical-ID brain isolation hold over RPC', async () => {
  const unicode = await written(storedDocumentPath('unicode.md'), ['Kelvin café']);
  const ordinary = await written(storedDocumentPath('ordinary.md'), ['ordinary text']);
  const projector = new HeadMirrorProjector({ db: fixture.db, registry: fixture.registry });
  await projector.project(unicode.docId);
  await projector.project(ordinary.docId);
  const { direct, remote } = clients();
  const candidates = await remote.findDocumentsPossiblyContainingText({ texts: ['k'] });
  expect(candidates).toEqual(await direct.findDocumentsPossiblyContainingText({ texts: ['k'] }));
  expect(candidates.documentIds).toEqual([unicode.docId]);
  expect(candidates.coverage).toBe('complete');
  const otherRegistry = await createSqliteDocRegistry({ db: fixture.db, brainId: randomUUID() });
  const other = await otherRegistry.create(storedDocumentPath('local-to-other.md'));
  if (!other.ok) throw new Error(other.reason);
  const isolated = clients({ registry: otherRegistry });
  expect((await isolated.remote.listProjectEntries({})).entries).toEqual([
    { kind: 'document', documentId: other.id, path: 'local-to-other.md' },
  ]);
  const request = { documents: [{ documentId: unicode.docId }] };
  expect(await isolated.remote.readDocumentTexts(request)).toEqual(
    await isolated.direct.readDocumentTexts(request),
  );
  expect((await isolated.remote.readDocumentTexts(request)).documents).toEqual([
    { status: 'not-found', documentId: unicode.docId },
  ]);
  expect(
    (await isolated.remote.getDocumentMetadata({ documentIds: [unicode.docId] })).documents,
  ).toEqual([{ status: 'not-found', documentId: unicode.docId }]);
  expect(
    (await isolated.remote.findDocumentsPossiblyContainingText({ texts: ['k'] })).documentIds,
  ).not.toContain(unicode.docId);
});

test('a real SQLite 4 MiB Unicode document is automatically assembled and verified through RPC', async () => {
  const text = '🌍'.repeat(1024 * 1024);
  expect(Buffer.byteLength(text)).toBe(4 * 1024 * 1024);
  const page = await written(storedDocumentPath('large.md'), [text]);
  const { remote } = clients();
  const output = await remote.readDocumentTexts({ documents: [{ documentId: page.docId }] });
  expect(output.documents).toEqual([
    {
      status: 'ok',
      documentId: page.docId,
      source: 'persisted',
      version: { epoch: page.epoch, seq: 1 },
      text,
      totalBytes: 4 * 1024 * 1024,
      sha256: createHash('sha256').update(text).digest('hex'),
    },
  ]);
});

test('real SQLite catalog capacity errors preserve their code through direct and RPC clients', async () => {
  await written(storedDocumentPath('one.md'), ['first']);
  await written(storedDocumentPath('two.md'), ['second']);
  const { direct, remote } = clients({ maxEntries: 1 });
  await expect(direct.listProjectEntries({})).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  await expect(remote.listProjectEntries({})).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
});

test('an actual archived SQLite version reports temporary archive failure over both clients then recovers', async () => {
  const page = await written(storedDocumentPath('archived.md'), ['first', ' second']);
  await sealCommitted(fixture, page, Date.UTC(2026, 9, 21));
  await fixture.db.transaction((tx) => {
    tx.query('DELETE FROM doc_update_chunks WHERE doc_id = ?', [page.docId]);
    tx.query('DELETE FROM doc_updates WHERE doc_id = ?', [page.docId]);
    tx.query('DELETE FROM doc_keyframe_chunks WHERE doc_id = ?', [page.docId]);
    tx.query('DELETE FROM doc_keyframes WHERE doc_id = ?', [page.docId]);
  });
  const archive = new FaultInjectingArchive(fixture.archive);
  const { direct, remote } = clients({ archive });
  const request = {
    documents: [
      {
        documentId: page.docId,
        source: 'persisted' as const,
        version: { epoch: page.epoch, seq: 1 },
      },
    ],
  };
  expect((await remote.readDocumentTexts(request)).documents).toMatchObject([
    { status: 'ok', text: 'first' },
  ]);
  archive.failNext(1);
  await expect(direct.readDocumentTexts(request)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  archive.failNext(1);
  await expect(remote.readDocumentTexts(request)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect((await remote.readDocumentTexts(request)).documents).toMatchObject([
    { status: 'ok', text: 'first' },
  ]);
});
