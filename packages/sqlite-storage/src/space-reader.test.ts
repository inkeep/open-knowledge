import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { type LeaseHandle, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from './archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from './brain-storage.ts';
import type { BrainDb, BrainTransaction } from './db/contract.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { insertUpdateFixture } from './doclog/append.test-helper.ts';
import { writeReplayedKeyframe } from './doclog/keyframes.ts';
import { assetEtagOf } from './registry/asset-records.ts';
import { createBrainSpaceReader } from './space-reader.ts';

const attribution = { actor: 'tester', session: 'space-reader', summary: undefined };
const SHA = { a: 'a1'.repeat(32), b: 'b2'.repeat(32), c: 'c3'.repeat(32) } as const;
const leafOf = (sha256: string) => `assets/sha256-${sha256}.png`;
const SOURCE_CLIENT_ID = 1;

let db: NodeBrainDb;
let storage: BrainStorageBundle;
let lease: LeaseHandle;
let brainId: string;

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
    recordsAssetVersions: true,
  });
  lease = await storage.lease.acquire();
});

afterEach(async () => {
  await storage.collaborationPersistence.drain?.(5000);
  await lease.release();
  db.close();
});

interface WrittenDoc {
  readonly docId: string;
  readonly epoch: string;
  readonly logBytes: number;
  readonly textBytes: number;
  readonly seq: number;
}

async function writeDoc(name: DocumentPath, edits: readonly string[]): Promise<WrittenDoc> {
  const created = await storage.docRegistry.create(name);
  if (!created.ok) throw new Error(`could not create ${name}`);
  const epoch = storage.docRegistry.currentEpochForPath(name);
  if (epoch === undefined) throw new Error(`no epoch for ${name}`);
  const source = new Y.Doc();
  source.clientID = SOURCE_CLIENT_ID;
  const text = source.getText('source');
  let logBytes = 0;
  for (const [index, edit] of edits.entries()) {
    const before = Y.encodeStateVector(source);
    text.insert(text.length, edit);
    const bytes = Y.encodeStateAsUpdate(source, before);
    logBytes += bytes.byteLength;
    await storage.transactCanonical((tx) =>
      insertUpdateFixture(tx, {
        docId: created.id,
        epoch,
        seq: index + 1,
        bytes,
        principal: 'file-system',
        session: 'filesync',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
  }
  const textBytes = Buffer.byteLength(text.toString());
  source.destroy();
  const written = { docId: created.id, epoch, logBytes, textBytes, seq: edits.length };
  await expect.poll(() => headSeq(written.docId)).toBe(written.seq);
  return written;
}

async function storedCreatedAt(table: 'docs' | 'assets', id: string): Promise<string> {
  const idColumn = table === 'docs' ? 'doc_id' : 'asset_id';
  const { rows } = await db.query<{ created_at: number }>(
    `SELECT created_at FROM ${table} WHERE ${idColumn} = ?`,
    [id],
  );
  const [row] = rows;
  if (row === undefined) throw new Error(`no ${table} row for ${id}`);
  return new Date(Number(row.created_at)).toISOString();
}

function within(earliest: number, latest: number) {
  return (iso: string) => Date.parse(iso) >= earliest && Date.parse(iso) <= latest;
}

async function headSeq(docId: string): Promise<number | undefined> {
  const { rows } = await db.query<{ seq: number }>(
    'SELECT seq FROM doc_md_heads WHERE doc_id = ?',
    [docId],
  );
  return rows[0]?.seq;
}

async function keyframe(doc: WrittenDoc): Promise<number> {
  const written = await storage.transactCanonical((tx) =>
    writeReplayedKeyframe(tx, parseDocId(doc.docId), doc.epoch, doc.seq),
  );
  if (!written.written) throw new Error('keyframe not written');
  const { rows } = await db.query<{ bytes: number }>(
    'SELECT total_bytes AS bytes FROM doc_keyframes WHERE doc_id = ? AND upto_seq = ?',
    [doc.docId, doc.seq],
  );
  return Number(rows[0]?.bytes);
}

async function trash(name: DocumentPath): Promise<void> {
  const deleted = await storage.docRegistry.delete({ scope: 'doc', path: name, attribution });
  if (!deleted.ok) throw new Error(`could not delete ${name}`);
}

async function upload(
  target:
    | {
        readonly kind: 'create';
        readonly folder: string;
        readonly filename: string;
        readonly assetId?: string;
      }
    | { readonly kind: 'replace'; readonly assetId: string; readonly expectedEtag: string },
  sha256: string,
  byteLength: number,
) {
  const reserved = await storage.docRegistry.reserveUpload({
    assertCurrent() {},
    uploadId: randomUUID(),
    now: Date.now(),
    expiresAt: Date.now() + 60_000,
    hardExpiresAt: Date.now() + 600_000,
    declaredSize: byteLength,
    declaredContentType: 'image/png',
    declaredExt: 'png',
    mode: 'single',
    partSize: byteLength,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: undefined,
    idempotencyKey: undefined,
    requestHash: randomUUID(),
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target:
      target.kind === 'create'
        ? { ...target, assetId: target.assetId ?? randomUUID(), sha256Claim: undefined }
        : target,
  });
  if (reserved.kind !== 'created') throw new Error(`reserve refused: ${reserved.kind}`);
  const committed = await storage.docRegistry.commitUpload({
    assertCurrent() {},
    uploadId: reserved.upload.uploadId,
    digest: { kind: 'sha256', value: sha256 },
    storedKey: leafOf(sha256),
    byteLength,
    ext: 'png',
    contentType: 'image/png',
    now: Date.now(),
    declaredSource: 'upload',
    result: () => '{}',
  });
  if (committed.kind !== 'committed') throw new Error(`commit refused: ${committed.kind}`);
  return committed.record;
}

test('the breakdown splits live text, live history and trash', async () => {
  const plan = await writeDoc(storedDocumentPath('notes/plan.md'), [
    '# Plan\n',
    'step one\n',
    'step two\n',
  ]);
  const planKeyframe = await keyframe(plan);
  const script = await writeDoc(storedDocumentPath('scripts/run.sh'), ['echo hi\n']);
  const gone = await writeDoc(storedDocumentPath('gone.md'), ['soon deleted\n', 'really\n']);
  const goneKeyframe = await keyframe(gone);
  await trash(storedDocumentPath('gone.md'));

  const measured = await storage.spaceReader.measure();

  expect(measured.breakdown).toEqual({
    textBytes: plan.textBytes + script.textBytes,
    historyBytes: plan.logBytes + planKeyframe + script.logBytes,
    trashBytes: gone.textBytes + gone.logBytes + goneKeyframe,
  });
  expect(measured.capacity.bytes).toBeGreaterThan(
    measured.breakdown.textBytes + measured.breakdown.historyBytes + measured.breakdown.trashBytes,
  );
});

test('a measurement reports the database growth from a write before it', async () => {
  const before = (await storage.spaceReader.measure()).capacity.bytes;
  await writeDoc(storedDocumentPath('big.md'), ['x'.repeat(200_000)]);

  expect((await storage.spaceReader.measure()).capacity.bytes).toBeGreaterThan(before + 200_000);
});

test('documents list live documents by ID and path with extension, largest first, ties by ID, leaving out trash and the SKILL file of a skill', async () => {
  const before = Date.now();
  const plan = await writeDoc(storedDocumentPath('notes/plan.md'), ['# Plan\n', 'step one\n']);
  const planKeyframe = await keyframe(plan);
  const script = await writeDoc(storedDocumentPath('scripts/run.sh'), ['echo hi\n']);
  const slides = await writeDoc(storedDocumentPath('deck.mdx'), [
    '---\ntitle: Deck\n---\n',
    '<Slide />\n',
  ]);
  const twinA = await writeDoc(storedDocumentPath('twins/a.md'), ['same\n']);
  const twinB = await writeDoc(storedDocumentPath('twins/b.md'), ['same\n']);
  await writeDoc(storedDocumentPath('.claude/skills/helper/SKILL.md'), [
    '---\nname: helper\n---\n',
  ]);
  const reference = await writeDoc(
    storedDocumentPath('.claude/skills/helper/references/usage.md'),
    ['Use it.\n'],
  );
  await writeDoc(storedDocumentPath('gone.md'), ['soon deleted\n']);
  await trash(storedDocumentPath('gone.md'));
  const after = Date.now();

  const items = await storage.spaceReader.largestDocuments({ limit: 50 });

  const documentOf = async (doc: WrittenDoc, path: string, historyBytes = doc.logBytes) => ({
    id: doc.docId,
    path,
    bytes: doc.textBytes,
    historyBytes,
    createdAt: await storedCreatedAt('docs', doc.docId),
  });
  expect(items).toEqual(
    (
      await Promise.all([
        documentOf(plan, 'notes/plan.md', plan.logBytes + planKeyframe),
        documentOf(script, 'scripts/run.sh'),
        documentOf(slides, 'deck.mdx'),
        documentOf(twinA, 'twins/a.md'),
        documentOf(twinB, 'twins/b.md'),
        documentOf(reference, '.claude/skills/helper/references/usage.md'),
      ])
    ).sort(
      (a, b) => b.bytes + b.historyBytes - (a.bytes + a.historyBytes) || (a.id < b.id ? -1 : 1),
    ),
  );
  expect(items.map((item) => item.createdAt).filter(within(before, after))).toHaveLength(6);
  const ids = items.map((item) => item.id);
  const [firstTwin, secondTwin] = [twinA.docId, twinB.docId].sort();
  expect(ids.indexOf(String(secondTwin)) - ids.indexOf(String(firstTwin))).toBe(1);
  expect(await storage.spaceReader.largestDocuments({ limit: 2 })).toEqual(items.slice(0, 2));
});

async function everyPage<Item extends { bytes: number; historyBytes: number; id: string }>(
  read: (request: { limit: number; after?: { keptBytes: number; id: string } }) => Promise<Item[]>,
  limit: number,
  between: (page: number) => Promise<void> = async () => {},
): Promise<Item[][]> {
  const pages: Item[][] = [];
  let after: { keptBytes: number; id: string } | undefined;
  for (;;) {
    const page = await read({ limit, ...(after === undefined ? {} : { after }) });
    if (page.length === 0) return pages;
    pages.push(page);
    const last = page.at(-1);
    if (last === undefined || pages.length > 20) return pages;
    after = { keptBytes: last.bytes + last.historyBytes, id: last.id };
    await between(pages.length);
  }
}

test('documents read page after page continue after the last one read, full pages past the SKILL file and trash, and never repeat', async () => {
  await writeDoc(storedDocumentPath('.claude/skills/helper/SKILL.md'), [
    '---\nname: helper\n---\n',
    'x'.repeat(5_000),
  ]);
  await writeDoc(storedDocumentPath('.claude/skills/writer/SKILL.md'), [
    '---\nname: writer\n---\n',
    'x'.repeat(4_000),
  ]);
  for (const name of ['a', 'b', 'c', 'd', 'e'])
    await writeDoc(storedDocumentPath(`same/${name}.md`), ['same\n']);
  await writeDoc(storedDocumentPath('big.md'), ['b'.repeat(2_000)]);
  await writeDoc(storedDocumentPath('gone.md'), ['g'.repeat(3_000)]);
  await trash(storedDocumentPath('gone.md'));

  const all = await storage.spaceReader.largestDocuments({ limit: 100 });
  expect(all).toHaveLength(6);
  const pages = await everyPage((request) => storage.spaceReader.largestDocuments(request), 2);
  expect(pages.map((page) => page.length)).toEqual([2, 2, 2]);
  expect(pages.flat()).toEqual(all);
});

function recordingDocumentReads(source: BrainDb) {
  const reads: number[] = [];
  const recordingTransaction = (tx: BrainTransaction): BrainTransaction => ({
    query: <R>(text: string, params?: readonly unknown[]) => {
      const result = tx.query<R>(text, params);
      if (text.includes('doc_storage')) reads.push(result.rows.length);
      return result;
    },
    nested: (body) => tx.nested(body),
    wrote: (entity) => tx.wrote(entity),
  });
  const db = new Proxy(source, {
    get(target, property) {
      if (property === 'transaction')
        return (fn: Parameters<BrainDb['transaction']>[0], options?: object) =>
          target.transaction((tx) => fn(recordingTransaction(tx)), options);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { reader: createBrainSpaceReader(db, brainId), reads };
}

test('a small document page sizes the documents once and reads about a page of rows, even past many SKILL files', async () => {
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f'])
    await writeDoc(storedDocumentPath(`.claude/skills/${name}/SKILL.md`), [
      `---\nname: ${name}\n---\n`,
      'x'.repeat(5_000),
    ]);
  const kept = await writeDoc(storedDocumentPath('kept.md'), ['k'.repeat(2_000)]);
  for (let index = 0; index < 260; index += 1) {
    const created = await storage.docRegistry.create(
      storedDocumentPath(`empty/${String(index).padStart(3, '0')}.md`),
    );
    if (!created.ok) throw new Error(`could not create empty/${index}`);
  }
  const { reader, reads } = recordingDocumentReads(db);

  const page = await reader.largestDocuments({ limit: 2 });

  expect(page.map((item) => item.path)).toEqual(['kept.md', expect.stringMatching(/^empty\//)]);
  expect(page[0]?.id).toBe(kept.docId);
  expect(reads).toHaveLength(1);
  expect(reads[0]).toBeLessThan(260);
});

test('a document page keeps reading past more SKILL files than one read takes, and still sizes the documents only a few times', async () => {
  for (let index = 0; index < 205; index += 1)
    await writeDoc(
      storedDocumentPath(`.claude/skills/s${String(index).padStart(3, '0')}/SKILL.md`),
      ['x'.repeat(200)],
    );
  const kept = await storage.docRegistry.create(storedDocumentPath('kept.md'));
  if (!kept.ok) throw new Error('could not create kept');
  const { reader, reads } = recordingDocumentReads(db);

  const page = await reader.largestDocuments({ limit: 1 });

  expect(page.map((item) => item.id)).toEqual([kept.id]);
  expect(reads).toHaveLength(2);
});

test('a document page continues after a last document that was trashed since, and lists one added after the boundary', async () => {
  for (const [name, size] of [
    ['one', 900],
    ['two', 800],
    ['three', 700],
    ['four', 600],
  ] as const)
    await writeDoc(storedDocumentPath(`${name}.md`), ['x'.repeat(size)]);

  const pages = await everyPage(
    (request) => storage.spaceReader.largestDocuments(request),
    2,
    async (page) => {
      if (page !== 1) return;
      await trash(storedDocumentPath('two.md'));
      await writeDoc(storedDocumentPath('added-above.md'), ['x'.repeat(950)]);
      await writeDoc(storedDocumentPath('added-below.md'), ['x'.repeat(650)]);
    },
  );
  expect(pages.map((page) => page.map((item) => item.path))).toEqual([
    ['one.md', 'two.md'],
    ['three.md', 'added-below.md'],
    ['four.md'],
  ]);
});

test('the document count is what a walk at either limit lists, leaving out SKILL files, trash and a trashed folder', async () => {
  await writeDoc(storedDocumentPath('.claude/skills/helper/SKILL.md'), [
    '---\nname: helper\n---\n',
  ]);
  await writeDoc(storedDocumentPath('.claude/skills/helper/references/usage.md'), ['Use it.\n']);
  for (const name of ['a', 'b', 'c', 'd'])
    await writeDoc(storedDocumentPath(`notes/${name}.md`), [`${name}\n`]);
  await writeDoc(storedDocumentPath('scripts/run.sh'), ['echo hi\n']);
  await writeDoc(storedDocumentPath('gone.md'), ['soon deleted\n']);
  await trash(storedDocumentPath('gone.md'));
  await writeDoc(storedDocumentPath('archive/old.md'), ['in a trashed folder\n']);
  const folder = await storage.docRegistry.delete({
    scope: 'subtree',
    path: 'archive',
    attribution,
  });
  if (!folder.ok) throw new Error('could not delete archive');

  for (const limit of [2, 3]) {
    const pages = await everyPage(
      (request) => storage.spaceReader.largestDocuments(request),
      limit,
    );
    expect(pages.length, `limit ${limit}`).toBeGreaterThan(1);
    expect(pages.flat(), `limit ${limit}`).toHaveLength(6);
  }
  expect(await storage.spaceReader.documentCount()).toBe(6);
});

test('the uploaded file count is what a walk at either limit lists, leaving out a deleted file', async () => {
  for (const [index, name] of ['f0', 'f1', 'f2', 'f3', 'f4'].entries())
    await upload(
      { kind: 'create', folder: 'media', filename: `${name}.png` },
      String(index + 1).repeat(64),
      10 * (index + 1),
    );
  const deleted = await storage.docRegistry.deleteAssetRecord({
    path: 'media/f2.png',
    attribution,
  });
  if (!deleted.ok) throw new Error('could not delete media/f2.png');

  for (const limit of [2, 3]) {
    const pages = await everyPage((request) => storage.spaceReader.largestAssets(request), limit);
    expect(pages.length, `limit ${limit}`).toBeGreaterThan(1);
    expect(pages.flat(), `limit ${limit}`).toHaveLength(4);
  }
  expect(await storage.spaceReader.assetCount()).toBe(4);
});

test('one document read by its ID matches its row in the list, and a trashed, skill-entry or unknown ID reads nothing, as does one in a trashed folder', async () => {
  const plan = await writeDoc(storedDocumentPath('notes/plan.md'), ['# Plan\n', 'step one\n']);
  await keyframe(plan);
  await writeDoc(storedDocumentPath('scripts/run.sh'), ['echo hi\n']);
  const skill = await writeDoc(storedDocumentPath('.claude/skills/helper/SKILL.md'), [
    '---\nname: helper\n---\n',
  ]);
  const reference = await writeDoc(
    storedDocumentPath('.claude/skills/helper/references/usage.md'),
    ['Use it.\n'],
  );
  const gone = await writeDoc(storedDocumentPath('gone.md'), ['soon deleted\n']);
  await trash(storedDocumentPath('gone.md'));
  const filed = await writeDoc(storedDocumentPath('archive/old.md'), ['in a trashed folder\n']);
  const folder = await storage.docRegistry.delete({
    scope: 'subtree',
    path: 'archive',
    attribution,
  });
  if (!folder.ok) throw new Error('could not delete archive');

  const listed = await storage.spaceReader.largestDocuments({ limit: 50 });
  expect(listed.map((item) => item.path).sort()).toEqual([
    '.claude/skills/helper/references/usage.md',
    'notes/plan.md',
    'scripts/run.sh',
  ]);
  for (const item of listed) expect(await storage.spaceReader.document(item.id)).toEqual(item);
  expect(await storage.spaceReader.document(reference.docId)).toMatchObject({
    path: '.claude/skills/helper/references/usage.md',
  });
  for (const missing of [skill.docId, gone.docId, filed.docId, randomUUID()])
    expect(await storage.spaceReader.document(missing), missing).toBeUndefined();
  expect(await storage.spaceReader.asset(plan.docId)).toBeUndefined();
});

test('one document read by its ID answers it when it ranks below the longest list', async () => {
  for (let index = 0; index < 100; index += 1)
    await writeDoc(storedDocumentPath(`filler/${String(index).padStart(3, '0')}.md`), ['filler\n']);
  const last = await storage.docRegistry.create(storedDocumentPath('zz/last.md'));
  if (!last.ok) throw new Error('could not create zz/last');

  const listed = await storage.spaceReader.largestDocuments({ limit: 100 });
  expect(listed).toHaveLength(100);
  expect(listed.map((item) => item.id)).not.toContain(last.id);
  expect(await storage.spaceReader.document(last.id)).toEqual({
    id: last.id,
    path: 'zz/last.md',
    bytes: 0,
    historyBytes: 0,
    createdAt: await storedCreatedAt('docs', last.id),
  });
});

test('a document keeps the time it was added to the brain when it is renamed', async () => {
  const before = Date.now();
  const plan = await writeDoc(storedDocumentPath('notes/plan.md'), ['# Plan\n']);
  const after = Date.now();
  const [added] = await storage.spaceReader.largestDocuments({ limit: 1 });
  if (added === undefined) throw new Error('the new document is not listed');

  const renamed = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/plan.md'),
    to: storedDocumentPath('archive/plan.md'),
    attribution,
  });
  if (!renamed.ok) throw new Error('could not rename notes/plan');

  expect(within(before, after)(added.createdAt)).toBe(true);
  expect(await storage.spaceReader.document(plan.docId)).toMatchObject({
    path: 'archive/plan.md',
    createdAt: added.createdAt,
  });
});

test('assets list live uploads by ID with the stored bytes of their current file and of their earlier versions', async () => {
  const before = Date.now();
  const logo = await upload({ kind: 'create', folder: 'media', filename: 'logo.png' }, SHA.a, 3);
  const firstUpload = Date.now();
  const [uploaded] = await storage.spaceReader.largestAssets({ limit: 1 });
  if (uploaded === undefined) throw new Error('the uploaded file is not listed');
  await upload(
    { kind: 'replace', assetId: logo.assetId, expectedEtag: assetEtagOf(logo) },
    SHA.b,
    7,
  );
  const photo = await upload({ kind: 'create', folder: 'media', filename: 'photo.png' }, SHA.c, 20);
  const gone = await upload(
    { kind: 'create', folder: 'old', filename: 'gone.png' },
    'd4'.repeat(32),
    50,
  );
  const deleted = await storage.docRegistry.deleteAssetRecord({
    path: 'old/gone.png',
    attribution,
  });
  if (!deleted.ok) throw new Error('could not delete old/gone.png');

  const photoItem = {
    id: photo.assetId,
    path: 'media/photo.png',
    bytes: 20,
    historyBytes: 0,
    createdAt: await storedCreatedAt('assets', photo.assetId),
  };
  expect(within(before, firstUpload)(uploaded.createdAt)).toBe(true);
  expect(await storedCreatedAt('assets', logo.assetId)).toBe(uploaded.createdAt);
  expect(await storage.spaceReader.largestAssets({ limit: 50 })).toEqual([
    photoItem,
    {
      id: logo.assetId,
      path: 'media/logo.png',
      bytes: 7,
      historyBytes: 3,
      createdAt: uploaded.createdAt,
    },
  ]);
  expect(await storage.spaceReader.largestAssets({ limit: 1 })).toEqual([photoItem]);
  for (const item of await storage.spaceReader.largestAssets({ limit: 50 }))
    expect(await storage.spaceReader.asset(item.id)).toEqual(item);
  expect(await storage.spaceReader.asset(gone.assetId)).toBeUndefined();
  expect(await storage.spaceReader.document(photo.assetId)).toBeUndefined();
});

test('uploaded files read page after page are ordered by stored bytes then ID, and continue after a last file that was deleted since', async () => {
  const files = [
    { name: 'f0', size: 40, id: '00000000-0000-4000-8000-000000000001' },
    { name: 'f1', size: 30, id: '00000000-0000-4000-8000-00000000000c' },
    { name: 'f2', size: 30, id: '00000000-0000-4000-8000-00000000000a' },
    { name: 'f3', size: 30, id: '00000000-0000-4000-8000-00000000000b' },
    { name: 'f4', size: 10, id: '00000000-0000-4000-8000-000000000002' },
  ];
  for (const [index, file] of files.entries())
    await upload(
      { kind: 'create', folder: 'media', filename: `${file.name}.png`, assetId: file.id },
      String(index + 1).repeat(64),
      file.size,
    );
  const all = await storage.spaceReader.largestAssets({ limit: 100 });
  expect(all.map((item) => item.path)).toEqual([
    'media/f0.png',
    'media/f2.png',
    'media/f3.png',
    'media/f1.png',
    'media/f4.png',
  ]);

  const pages = await everyPage(
    (request) => storage.spaceReader.largestAssets(request),
    2,
    async (page) => {
      if (page !== 1) return;
      const deleted = await storage.docRegistry.deleteAssetRecord({
        path: 'media/f2.png',
        attribution,
      });
      if (!deleted.ok) throw new Error('could not delete media/f2.png');
    },
  );
  expect(pages.map((page) => page.map((item) => item.path))).toEqual([
    ['media/f0.png', 'media/f2.png'],
    ['media/f3.png', 'media/f1.png'],
    ['media/f4.png'],
  ]);
});
