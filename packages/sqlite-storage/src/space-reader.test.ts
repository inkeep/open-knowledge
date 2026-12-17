import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { type LeaseHandle, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from './archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from './brain-storage.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { insertUpdateFixture } from './doclog/append.test-helper.ts';
import { writeReplayedKeyframe } from './doclog/keyframes.ts';
import { assetEtagOf } from './registry/asset-records.ts';
import { readCountedBreakdown } from './space-reader.ts';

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

test('the breakdown splits live history from trash, which holds the text and history of deleted documents', async () => {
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

  const breakdown = await db.transaction((tx) => readCountedBreakdown(tx, brainId), {
    mode: 'deferred',
  });

  expect(breakdown).toEqual({
    historyBytes: plan.logBytes + planKeyframe + script.logBytes,
    trashBytes: gone.textBytes + gone.logBytes + goneKeyframe,
  });
});

test('a file listing carries the edit history of each document and the earlier versions of each asset', async () => {
  const plan = await writeDoc(storedDocumentPath('notes/plan.md'), [
    '# Plan\n',
    'step one\n',
    'step two\n',
  ]);
  const planKeyframe = await keyframe(plan);
  const fresh = await writeDoc(storedDocumentPath('notes/fresh.md'), ['one line\n']);
  const logo = await upload({ kind: 'create', folder: 'media', filename: 'logo.png' }, SHA.a, 3);
  await upload(
    { kind: 'replace', assetId: logo.assetId, expectedEtag: assetEtagOf(logo) },
    SHA.b,
    7,
  );
  await upload({ kind: 'create', folder: 'media', filename: 'photo.png' }, SHA.c, 20);

  const listed = await storage.namespaceRepository.listFiles({ folder: null, recursive: true });
  const historyOf = (path: string) => {
    const row = listed.rows.find((entry) => entry.path === path);
    if (row === undefined || !('historyBytes' in row)) throw new Error(`no history for ${path}`);
    return row.historyBytes;
  };

  expect({
    plan: historyOf('notes/plan.md'),
    fresh: historyOf('notes/fresh.md'),
    logo: historyOf('media/logo.png'),
    photo: historyOf('media/photo.png'),
  }).toEqual({
    plan: plan.logBytes + planKeyframe,
    fresh: fresh.logBytes,
    logo: 3,
    photo: 0,
  });
});
