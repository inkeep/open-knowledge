import { createHash, randomUUID } from 'node:crypto';
import {
  isResourceId,
  resourceIdFromUuid,
  uuidFromResourceId,
} from '@inkeep/openknowledge-core/resource-ids';
import { AssetVersionIdSchema } from '@inkeep/openknowledge-core/uploads';
import {
  commentThreadIdsInUpdates,
  commentThreadMarkKey,
  rewriteCommentThreadMarks,
} from '@inkeep/openknowledge-server/comments-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { MemoryArchive } from '../archive/memory-archive.test-helper.ts';
import { OBJECT_MAX_UNCOMPRESSED_BYTES } from '../archive/object-codec.ts';
import {
  applyBrainImportBatch,
  readFolderContentTimes,
  recountImportedDirectoryChildren,
  restoreFolderContentTimes,
  sealBrainImport,
} from '../brain-import/apply.ts';
import { insertImportedAsset } from '../brain-import/assets.ts';
import { computeExpectedImportReceipt } from '../brain-import/expected-receipt.ts';
import { decodeImportValue } from '../brain-import/format.ts';
import { computeBrainImportReceipt } from '../brain-import/receipt.ts';
import type { BrainQueryable } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import { pruneArchive } from '../doclog/archive-prune.ts';
import { sealArchive } from '../doclog/archive-seal.ts';
import { runCleanupPass } from '../doclog/cleanup-pass.ts';
import { writeReplayedKeyframe } from '../doclog/keyframes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from '../doclog/seal.test-helper.ts';
import { encodeArtifactTree, recordArtifactVersion } from '../history/artifact-versions.ts';
import { copiedFilesReceipt, insertCopiedFileBatch } from './files.ts';
import { BrainCopyRefusedError, copiedBrainId } from './ids.ts';
import {
  BRAIN_COPY_LIVE_ROWS_PER_QUERY,
  type BrainCopyCatalog,
  brainCopyDigest,
  readBrainCopyCatalog,
  readBrainCopyLogPage,
} from './source.ts';
import { surveyBrainForCopy } from './survey.ts';
import { type BrainCopyPlan, type BrainCopySourceLog, planBrainCopy } from './transform.ts';
import { type BrainCopyStoredFile, verifyBrainCopy } from './verify.ts';

const minting = vi.hoisted(() => ({ value: 'legacy' as 'legacy' | 'prefixed' }));

vi.mock('../../../core/src/resource-id-minting.ts', () => ({
  get RESOURCE_ID_MINTING() {
    return minting.value;
  },
}));

const T0 = Date.UTC(2026, 10, 14, 9, 0, 0);
const OWNER = 'usr_owner00000001';
const MEMBER = 'usr_member0000002';
const ANCHOR = 'launch date';
const PAGE_BYTES = 1024 * 1024;

let fixture: SealFixture;

beforeEach(async () => {
  minting.value = 'legacy';
  fixture = await openSealFixture({ now: () => T0 });
});

afterEach(() => {
  fixture.close();
});

function paragraph(doc: Y.Doc, text: string): Y.XmlText {
  const fragment = doc.getXmlFragment('default');
  const element = new Y.XmlElement('paragraph');
  const body = new Y.XmlText();
  element.insert(0, [body]);
  fragment.insert(fragment.length, [element]);
  body.insert(0, text);
  return body;
}

async function edit(doc: SealDoc, change: (source: Y.Doc) => void, actor = OWNER): Promise<void> {
  await appendEdit(fixture, doc, change, { actor, session: `s-${randomUUID()}` });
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

interface SourceBrain {
  readonly plan: SealDoc;
  readonly big: SealDoc;
  readonly threadId: string;
  readonly elementThreadId: string;
  readonly replyId: string;
  readonly assetSha: string;
}

async function buildSource(): Promise<SourceBrain> {
  const threadId = randomUUID();
  const elementThreadId = randomUUID();
  const replyId = randomUUID();
  await fixture.db.transaction((tx) => {
    for (const [id, name] of [
      [OWNER, 'Owner'],
      [MEMBER, 'Member'],
    ])
      tx.query(
        "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, ?, NULL, 'okcloud')",
        [id, name],
      );
  });
  const plan = await createSealDoc(fixture, 'notes/plan');
  let body: Y.XmlText | undefined;
  await edit(plan, (source) => {
    source.getText('source').insert(0, `The ${ANCHOR} is Friday.\n`);
    body = paragraph(source, `The ${ANCHOR} is Friday.`);
  });
  await edit(
    plan,
    (source) => source.getText('source').insert(source.getText('source').length, 'Member line.\n'),
    MEMBER,
  );
  await edit(plan, () => {
    body?.format(4, ANCHOR.length, { [commentThreadMarkKey({ threadId })]: { threadId } });
  });
  await edit(plan, (source) => {
    const image = new Y.XmlElement('image');
    image.setAttribute('src', 'diagram.png');
    image.setAttribute(`ymark:${commentThreadMarkKey({ threadId: elementThreadId })}`, {
      threadId: elementThreadId,
    } as never);
    source.getXmlFragment('default').insert(1, [image]);
  });
  await edit(plan, (source) => {
    const text = source.getText('source');
    text.insert(text.length, 'x'.repeat(PAYLOAD_CHUNK_BYTES + 4096));
  });
  await edit(plan, (source) => {
    const text = source.getText('source');
    text.delete(text.length - PAYLOAD_CHUNK_BYTES - 4096, PAYLOAD_CHUNK_BYTES + 4096);
  });

  const big = await createSealDoc(fixture, 'journal');
  await edit(big, (source) => source.getText('source').insert(0, 'one\n'));
  await edit(big, (source) =>
    source.getText('source').insert(4, 'y'.repeat(OBJECT_MAX_UNCOMPRESSED_BYTES + 99)),
  );
  await edit(big, (source) =>
    source.getText('source').delete(4, OBJECT_MAX_UNCOMPRESSED_BYTES + 99),
  );
  await edit(big, (source) => source.getText('source').insert(4, 'two\n'));
  await sealAll(big);
  await cutAt(big, 3);
  await edit(big, (source) => source.getText('source').insert(8, 'three\n'));

  const assetBytes = new TextEncoder().encode('png bytes');
  const assetSha = createHash('sha256').update(assetBytes).digest('hex');
  await fixture.db.transaction((tx) => {
    const created = insertImportedAsset(
      tx,
      {
        path: 'notes/diagram.png',
        sha256: assetSha,
        ext: '.png',
        byteLength: assetBytes.byteLength,
        contentType: 'image/png',
        uploadedBy: MEMBER,
      },
      { brainId: fixture.brainId, now: () => T0 },
    );
    if (!created.ok) throw new Error('asset fixture failed');
    tx.query(
      `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at)
       VALUES (?, ?, ?, 'shared', ?, 'open', ?), (?, ?, '{"kind":"document"}', 'private', ?, 'open', ?)`,
      [
        threadId,
        plan.docId,
        JSON.stringify({ kind: 'text', quote: ANCHOR }),
        OWNER,
        T0,
        elementThreadId,
        plan.docId,
        MEMBER,
        T0,
      ],
    );
    tx.query(
      `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at)
       VALUES (?, ?, ?, 'Is Friday right?', ?), (?, ?, ?, 'Yes.', ?), (?, ?, ?, 'Image note', ?)`,
      [
        threadId,
        threadId,
        OWNER,
        T0,
        replyId,
        threadId,
        MEMBER,
        T0 + 1,
        elementThreadId,
        elementThreadId,
        MEMBER,
        T0,
      ],
    );
  });
  return { plan, big, threadId, elementThreadId, replyId, assetSha };
}

async function readLogs(
  db: BrainQueryable,
  archive: MemoryArchive,
  catalog: BrainCopyCatalog,
  maxBytes = PAGE_BYTES,
  maxRows?: number,
  pageSizes: number[] = [],
): Promise<BrainCopySourceLog[]> {
  const logs: BrainCopySourceLog[] = [];
  for (const ref of catalog.logs) {
    const rows = [];
    for (let fromSeq: number | null = 1; fromSeq !== null; ) {
      const page = await readBrainCopyLogPage(db, archive, {
        docId: ref.docId,
        epoch: ref.epoch,
        fromSeq,
        maxBytes,
        ...(maxRows === undefined ? {} : { maxRows }),
      });
      pageSizes.push(page.rows.length);
      rows.push(...page.rows);
      fromSeq = page.nextSeq;
      if (page.rows.length === 0) break;
    }
    logs.push({ ref, rows });
  }
  return logs;
}

async function importInto(plan: BrainCopyPlan): Promise<NodeBrainDb> {
  const db = openNodeSqliteDb(':memory:', { now: () => T0 });
  try {
    await fillCopy(db, plan);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function fillCopy(db: NodeBrainDb, plan: BrainCopyPlan): Promise<void> {
  await applyLocalBrainMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [
      plan.destinationBrainId,
      'copy',
    ]);
  });
  const context = {
    brainId: plan.destinationBrainId,
    principals: {
      ownerSubject: OWNER,
      ownerLocalIds: new Set<string>(),
      mode: 'verbatim' as const,
    },
  };
  for (const batch of plan.batches)
    await db.transaction((tx) => applyBrainImportBatch(tx, batch, context));
  await db.transaction(
    (tx) => {
      const folderTimes = readFolderContentTimes(tx);
      for (const batch of plan.fileBatches)
        insertCopiedFileBatch(tx, batch, plan.destinationBrainId);
      restoreFolderContentTimes(tx, folderTimes);
      recountImportedDirectoryChildren(tx);
      for (const setting of plan.settings)
        tx.query('INSERT INTO brain_settings (brain_id, name, value) VALUES (?, ?, ?)', [
          plan.destinationBrainId,
          setting.name,
          setting.value,
        ]);
      sealBrainImport(tx, { brainId: plan.destinationBrainId, now: T0 });
    },
    { alarmScheduling: true },
  );
}

const MARKS = { rewrite: rewriteCommentThreadMarks, threadIdsIn: commentThreadIdsInUpdates };

function twinOf(catalog: BrainCopyCatalog): string {
  return copiedBrainId(catalog.sourceBrainId);
}

async function copyOf(
  rewrite = rewriteCommentThreadMarks,
  destinationOf: (catalog: BrainCopyCatalog) => string = twinOf,
) {
  const catalog = await readBrainCopyCatalog(fixture.db);
  const sourceLogs = await readLogs(fixture.db, fixture.archive, catalog);
  const plan = planBrainCopy(catalog, sourceLogs, { ...MARKS, rewrite }, destinationOf(catalog));
  const destination = await importInto(plan);
  return { catalog, sourceLogs, plan, destination };
}

function storedFilesOf(
  plan: BrainCopyPlan,
  stored: (leaf: string) => Partial<BrainCopyStoredFile> | null = () => ({}),
): Map<string, BrainCopyStoredFile | null> {
  return new Map(
    plan.objects.map((object) => {
      const changed = stored(object.leaf);
      return [
        object.leaf,
        changed === null
          ? null
          : {
              sha256: object.digestKind === 'sha256' ? object.sha256 : 'e'.repeat(64),
              partsSha256: object.digestKind === 'sha256-parts' ? object.sha256 : null,
              byteLength: object.byteLength,
              ...changed,
            },
      ];
    }),
  );
}

async function verify(
  copy: Awaited<ReturnType<typeof copyOf>>,
  stored?: (leaf: string) => Partial<BrainCopyStoredFile> | null,
) {
  const destinationCatalog = await readBrainCopyCatalog(copy.destination);
  const destinationLogs = await readLogs(copy.destination, new MemoryArchive(), destinationCatalog);
  const storedFiles = storedFilesOf(copy.plan, stored);
  return verifyBrainCopy({
    plan: copy.plan,
    sourceLogs: copy.sourceLogs,
    sourceDigestNow: await brainCopyDigest(fixture.db),
    destination: { catalog: destinationCatalog, logs: destinationLogs },
    storedFiles,
    threadIdsIn: commentThreadIdsInUpdates,
  });
}

function shownSkill(name: string): string {
  return `#${createHash('sha256').update(JSON.stringify(name)).digest('hex').slice(0, 12)}`;
}

describe('copying a brain into one with prefixed ids', () => {
  test('history read back from the archive, chunked rows, marks, comments and files all carry, and the copy verifies', async () => {
    const source = await buildSource();
    const copy = await copyOf();
    try {
      const bigRef = copy.catalog.logs.find((ref) => ref.docId === source.big.docId);
      expect(bigRef?.truncatedThrough).toBe(3);
      const kinds = (
        await fixture.db.query<{ kind: string; payload_type: string | null }>(
          'SELECT DISTINCT kind, payload_type FROM doc_archive_objects WHERE doc_id = ? ORDER BY kind, payload_type',
          [source.big.docId],
        )
      ).rows;
      expect(kinds).toContainEqual({ kind: 'fragment', payload_type: 'row' });
      const chunked = (
        await fixture.db.query<{ n: number }>(
          'SELECT COUNT(*) AS n FROM doc_updates WHERE doc_id = ? AND chunk_count > 1',
          [source.plan.docId],
        )
      ).rows[0]?.n;
      expect(Number(chunked)).toBeGreaterThan(0);

      expect(copy.plan.destinationBrainId).toBe(resourceIdFromUuid('brain', fixture.brainId));
      expect(copy.plan.rewrittenMarks).toBeGreaterThanOrEqual(2);
      const verification = await verify(copy);
      expect(verification.differences).toEqual([]);
      expect(verification.ok).toBe(true);

      const docs = (
        await copy.destination.query<{ doc_id: string; name: string }>(
          'SELECT doc_id, name FROM docs ORDER BY name',
        )
      ).rows;
      expect(docs).toEqual([
        { doc_id: resourceIdFromUuid('document', source.big.docId), name: 'journal.md' },
        { doc_id: resourceIdFromUuid('document', source.plan.docId), name: 'plan.md' },
      ]);
      const messages = (
        await copy.destination.query<{ message_id: string; thread_id: string; created_by: string }>(
          'SELECT message_id, thread_id, created_by FROM comment_messages ORDER BY created_at, message_id',
        )
      ).rows;
      expect(messages).toContainEqual({
        message_id: resourceIdFromUuid('commentMessage', source.replyId),
        thread_id: resourceIdFromUuid('commentThread', source.threadId),
        created_by: MEMBER,
      });
      const privateThread = (
        await copy.destination.query<{ created_by: string }>(
          'SELECT created_by FROM comment_threads WHERE thread_id = ?',
          [resourceIdFromUuid('commentThread', source.elementThreadId)],
        )
      ).rows;
      expect(privateThread).toEqual([{ created_by: MEMBER }]);
      const principals = (
        await copy.destination.query<{ principal_id: string; display_name: string }>(
          'SELECT principal_id, display_name FROM principals ORDER BY principal_id',
        )
      ).rows;
      expect(principals).toEqual([
        { principal_id: MEMBER, display_name: 'Member' },
        { principal_id: OWNER, display_name: 'Owner' },
      ]);
      const files = (
        await copy.destination.query<{ asset_id: string; uploaded_by: string; version_id: string }>(
          'SELECT a.asset_id, a.uploaded_by, v.version_id FROM assets a JOIN asset_versions v ON v.asset_id = a.asset_id',
        )
      ).rows;
      const sourceFile = (
        await fixture.db.query<{ asset_id: string; version_id: string }>(
          'SELECT a.asset_id, v.version_id FROM assets a JOIN asset_versions v ON v.asset_id = a.asset_id',
        )
      ).rows[0];
      expect(files).toEqual([
        {
          asset_id: resourceIdFromUuid('asset', sourceFile?.asset_id ?? ''),
          uploaded_by: MEMBER,
          version_id: copy.plan.ids.get(`assetVersion:${sourceFile?.version_id}`),
        },
      ]);
      expect(isResourceId('assetVersion', files[0]?.version_id ?? '')).toBe(true);
      expect(sourceFile?.version_id).toMatch(/^[0-9a-f]{32}$/);
      for (const versionId of [sourceFile?.version_id, files[0]?.version_id])
        expect(AssetVersionIdSchema.parse(versionId)).toBe(versionId);
      expect(
        uuidFromResourceId('assetVersion', files[0]?.version_id ?? '').replaceAll('-', ''),
      ).toBe(sourceFile?.version_id);
      const directories = (
        await copy.destination.query<{ parent_folder_key: string; child_count: number }>(
          'SELECT parent_folder_key, child_count FROM directory_revisions ORDER BY parent_folder_key',
        )
      ).rows;
      expect(directories.map((row) => Number(row.child_count)).sort()).toEqual([2, 2]);

      const planLog = (
        await copy.destination.query<{ seq: number; chunk_count: number }>(
          'SELECT seq, chunk_count FROM doc_updates WHERE doc_id = ? ORDER BY seq',
          [resourceIdFromUuid('document', source.plan.docId)],
        )
      ).rows;
      expect(planLog.map((row) => Number(row.seq))).toEqual([1, 2, 3, 4, 5, 6]);
      expect(planLog.some((row) => Number(row.chunk_count) > 1)).toBe(true);
      const bigLog = (
        await copy.destination.query<{ seq: number }>(
          'SELECT seq FROM doc_updates WHERE doc_id = ? ORDER BY seq',
          [resourceIdFromUuid('document', source.big.docId)],
        )
      ).rows;
      expect(bigLog.map((row) => Number(row.seq))).toEqual([1, 2, 3, 4, 5]);

      const expected = await computeExpectedImportReceipt(copy.plan.manifest, copy.plan.batches, {
        ownerSubject: OWNER,
        principalMode: 'verbatim',
      });
      const actual = await copy.destination.transaction((tx) => computeBrainImportReceipt(tx));
      expect(actual.digest).toBe(expected.digest);
    } finally {
      copy.destination.close();
    }
  });

  test("a document's stored lineage names its copied id, and the verifier reports a copy whose lineage still names the source document", async () => {
    await buildSource();
    const stamped = await createSealDoc(fixture, 'stamped');
    await edit(stamped, (source) => {
      source.getMap('lifecycle').set('docId', stamped.docId);
      source.getMap('lifecycle').set('epoch', stamped.epoch);
      source.getText('source').insert(0, '# Stamped\n');
    });
    const copy = await copyOf();
    try {
      const copiedId = resourceIdFromUuid('document', stamped.docId);
      const catalog = await readBrainCopyCatalog(copy.destination);
      const logs = await readLogs(copy.destination, new MemoryArchive(), catalog);
      const copied = logs.find((log) => log.ref.docId === copiedId);
      if (copied === undefined) throw new Error('the stamped document was not copied');
      const replayed = new Y.Doc();
      try {
        for (const row of copied.rows)
          Y.applyUpdate(replayed, decodeImportValue(row.bytes0 ?? null) as Uint8Array);
        expect(replayed.getMap('lifecycle').toJSON()).toEqual({
          docId: copiedId,
          epoch: stamped.epoch,
        });
        expect(replayed.getText('source').toString()).toBe('# Stamped\n');
      } finally {
        replayed.destroy();
      }
      expect((await verify(copy)).differences).toEqual([]);

      const source = copy.sourceLogs.find((log) => log.ref.docId === stamped.docId);
      if (source === undefined) throw new Error('the stamped document has no source history');
      const stale = logs.map((log) =>
        log === copied
          ? {
              ...log,
              rows: log.rows.map((row, index) => ({
                ...row,
                bytes0: source.rows[index]?.bytes0 ?? null,
              })),
            }
          : log,
      );
      const verification = verifyBrainCopy({
        plan: copy.plan,
        sourceLogs: copy.sourceLogs,
        sourceDigestNow: await brainCopyDigest(fixture.db),
        destination: { catalog, logs: stale },
        storedFiles: storedFilesOf(copy.plan),
        threadIdsIn: commentThreadIdsInUpdates,
      });
      expect(verification.differences).toContain(
        `document ${copiedId} still carries the lineage of document ${stamped.docId}`,
      );
    } finally {
      copy.destination.close();
    }
  });

  test('without the mark rewrite the copied threads lose their anchors, and the verifier says so', async () => {
    const source = await buildSource();
    const copy = await copyOf((updates) => ({
      updates,
      rewrittenUpdates: 0,
      rewrittenMarks: 0,
      unknownThreadIds: [],
      unrecognisedMarkKeys: [],
    }));
    try {
      const verification = await verify(copy);
      expect(verification.ok).toBe(false);
      expect(verification.differences).toContain(
        `document ${resourceIdFromUuid('document', source.plan.docId)} still anchors the old thread id ${source.threadId}`,
      );
      expect(verification.differences).toContain(
        `document ${resourceIdFromUuid('document', source.plan.docId)} still anchors the old thread id ${source.elementThreadId}`,
      );
    } finally {
      copy.destination.close();
    }
  });

  test('the verifier reports a chunked update whose bytes were changed in the copy', async () => {
    const source = await buildSource();
    const copy = await copyOf();
    try {
      const docId = resourceIdFromUuid('document', source.plan.docId);
      const chunk = (
        await copy.destination.query<{ seq: number; chunk_index: number; bytes: Uint8Array }>(
          'SELECT seq, chunk_index, bytes FROM doc_update_chunks WHERE doc_id = ? ORDER BY seq, chunk_index LIMIT 1',
          [docId],
        )
      ).rows[0];
      if (chunk === undefined) throw new Error('the fixture has no chunked update');
      const changed = Uint8Array.from(chunk.bytes);
      for (let at = 0; at < 64; at++) if (changed[at] === 0x78) changed[at] = 0x79;
      expect(changed).not.toEqual(Uint8Array.from(chunk.bytes));
      await copy.destination.transaction((tx) => {
        tx.query(
          'UPDATE doc_update_chunks SET bytes = ? WHERE doc_id = ? AND seq = ? AND chunk_index = ?',
          [changed, docId, chunk.seq, chunk.chunk_index],
        );
      });
      const verification = await verify(copy);
      expect(verification.ok).toBe(false);
      expect(verification.differences).toContain(
        `doc_updates ${JSON.stringify(docId)}|${JSON.stringify(source.plan.epoch)}|${chunk.seq} differs in bytes0`,
      );
    } finally {
      copy.destination.close();
    }
  });

  test('the verifier reports a copied update whose summary differs and a file whose stored bytes differ', async () => {
    await buildSource();
    const copy = await copyOf();
    try {
      await copy.destination.transaction((tx) => {
        tx.query(
          "UPDATE doc_updates SET summary = 'tampered' WHERE seq = 1 AND doc_id = (SELECT doc_id FROM docs WHERE name = 'plan.md')",
        );
      });
      const verification = await verify(copy, () => ({ sha256: 'f'.repeat(64) }));
      expect(verification.ok).toBe(false);
      expect(verification.differences.some((line) => line.endsWith('differs in summary'))).toBe(
        true,
      );
      expect(verification.differences).toContain(
        `the bytes stored as ${copy.plan.objects[0]?.leaf} differ in the copy's storage from what the source records`,
      );
      expect(verification.differences.join('\n')).not.toContain('diagram');
    } finally {
      copy.destination.close();
    }
  });

  async function markThenDeleteThread(name: string): Promise<{ doc: SealDoc; threadId: string }> {
    const doc = await createSealDoc(fixture, name);
    const threadId = randomUUID();
    await fixture.db.transaction((tx) => {
      tx.query(
        "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Owner', NULL, 'okcloud') ON CONFLICT DO NOTHING",
        [OWNER],
      );
      tx.query(
        `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at)
         VALUES (?, ?, '{"kind":"document"}', 'shared', ?, 'open', ?)`,
        [threadId, doc.docId, OWNER, T0],
      );
    });
    await edit(doc, (source) => {
      paragraph(source, 'deleted thread mark').format(0, 7, {
        [commentThreadMarkKey({ threadId })]: { threadId },
      });
    });
    await fixture.db.transaction((tx) => {
      tx.query('DELETE FROM comment_threads WHERE thread_id = ?', [threadId]);
    });
    return { doc, threadId };
  }

  async function threadIdsInCopy(destination: NodeBrainDb, docId: string) {
    const rows = (
      await destination.query<{ bytes0: Uint8Array }>(
        'SELECT bytes0 FROM doc_updates WHERE doc_id = ? ORDER BY seq',
        [resourceIdFromUuid('document', docId)],
      )
    ).rows;
    return commentThreadIdsInUpdates(rows.map((row) => row.bytes0));
  }

  test.each([
    ['other threads remain', true],
    ['no thread remains', false],
  ])('marks left by a deleted comment thread are re-keyed by value when %s', async (_, others) => {
    if (others) await buildSource();
    const { doc, threadId } = await markThenDeleteThread('deleted-thread');
    const copy = await copyOf();
    try {
      expect(copy.plan.deletedThreadMarks).toEqual({ threads: 1, documents: 1 });
      expect(await threadIdsInCopy(copy.destination, doc.docId)).toEqual([
        resourceIdFromUuid('commentThread', threadId),
      ]);
      const verification = await verify(copy);
      expect(verification.differences).toEqual([]);
      expect(verification.checked.deletedThreadMarks).toBe(1);
    } finally {
      copy.destination.close();
    }
  });

  test('a mark whose thread id is not an id this copy can re-key refuses the copy', async () => {
    const stray = await createSealDoc(fixture, 'stray');
    await edit(stray, (source) => {
      paragraph(source, 'odd mark').format(0, 3, {
        [commentThreadMarkKey({ threadId: 'not-an-id' })]: { threadId: 'not-an-id' },
      });
    });
    const catalog = await readBrainCopyCatalog(fixture.db);
    const logs = await readLogs(fixture.db, fixture.archive, catalog);
    expect(() => planBrainCopy(catalog, logs, MARKS, twinOf(catalog))).toThrow(
      expect.objectContaining({ code: 'unknown-thread-mark' }),
    );
  });

  test('a source on an older schema is refused and reported, not migrated', async () => {
    await buildSource();
    await fixture.db.transaction((tx) => {
      tx.query(
        'DELETE FROM __drizzle_migrations WHERE created_at = (SELECT MAX(created_at) FROM __drizzle_migrations)',
      );
    });
    const before = await fixture.db.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM __drizzle_migrations',
    );
    await expect(readBrainCopyCatalog(fixture.db)).rejects.toThrow(BrainCopyRefusedError);
    await expect(readBrainCopyCatalog(fixture.db)).rejects.toMatchObject({
      code: 'source-schema-older',
    });
    const survey = await surveyBrainForCopy(fixture.db);
    expect(survey.schema.state).toBe('behind');
    expect(survey.refusals.map((refusal) => refusal.code)).toEqual(['source-schema-older']);
    const after = await fixture.db.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM __drizzle_migrations',
    );
    expect(after.rows).toEqual(before.rows);
  });

  test('the preview classifies every table of the current schema and counts what stays behind', async () => {
    const source = await buildSource();
    await fixture.db.transaction((tx) => {
      tx.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [T0, source.big.docId]);
    });
    const survey = await surveyBrainForCopy(fixture.db);
    expect(survey.refusals).toEqual([]);
    expect(survey.tables.filter((table) => table.role === 'unclassified')).toEqual([]);
    expect(survey.leftBehind.deletedDocuments).toBe(1);
    expect(survey.leftBehind.historyOfDeletedDocuments).toBeGreaterThan(0);
    expect(survey.digest).toBe(await brainCopyDigest(fixture.db));
  });

  test('a pending stored-file delete stays behind with the source, and the copy starts with none', async () => {
    await buildSource();
    await fixture.db.transaction((tx) => {
      tx.query(
        `INSERT INTO stored_object_deletes (brain_id, stored_key, byte_length, created_at, retry_at, attempts)
         VALUES (?, 'assets/sha256-gone.png', 3, ?, ?, 2)`,
        [fixture.brainId, T0, T0],
      );
    });
    expect((await surveyBrainForCopy(fixture.db)).leftBehind.stored_object_deletes).toBe(1);

    const copy = await copyOf();
    try {
      expect(
        (
          await copy.destination.query<{ n: number }>(
            'SELECT COUNT(*) AS n FROM stored_object_deletes',
          )
        ).rows[0]?.n,
      ).toBe(0);
      expect((await verify(copy)).ok).toBe(true);
    } finally {
      copy.destination.close();
    }
  });

  test('a completed erase leaves its record with the source, and the copy starts with none', async () => {
    await buildSource();
    const scratch = await createSealDoc(fixture, 'scratch');
    expect(
      await fixture.registry.delete({
        scope: 'doc',
        name: 'scratch',
        attribution: { actor: OWNER, session: 'erase', summary: undefined },
        permanent: true,
      }),
    ).toMatchObject({ ok: true });
    const erased = await runCleanupPass({
      db: fixture.db,
      archive: fixture.archive,
      files: { deleteStoredFile: async () => ({ ok: true }) },
      brainId: fixture.brainId,
      leaseKey: fixture.brainId,
      now: () => T0,
    });
    expect(erased.run).toMatchObject({ outcome: 'ran', run: { outcome: 'erased' } });

    expect((await surveyBrainForCopy(fixture.db)).leftBehind.erased_items).toBe(1);

    const copy = await copyOf();
    try {
      expect(
        (await copy.destination.query<{ n: number }>('SELECT COUNT(*) AS n FROM erased_items'))
          .rows[0]?.n,
      ).toBe(0);
      expect((await verify(copy)).ok).toBe(true);
      expect(
        (await fixture.db.query<{ item_id: string }>('SELECT item_id FROM erased_items')).rows,
      ).toEqual([{ item_id: scratch.docId }]);
    } finally {
      copy.destination.close();
    }
  });

  test('each named loss counts only what its sentence names, present and absent', async () => {
    const source = await buildSource();
    expect((await surveyBrainForCopy(fixture.db)).namedLosses).toEqual({
      unfinishedUploads: 0,
      pageRenamesUnderDeletedFolders: 0,
    });
    await fixture.db.transaction((tx) => {
      const copyRow = (table: string, where: string, changes: Record<string, unknown>) => {
        const row = tx.query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE ${where}`)
          .rows[0];
        if (row === undefined) throw new Error(`no ${table} row matches ${where}`);
        const copied = { ...row, ...changes };
        const columns = Object.keys(copied);
        tx.query(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
          columns.map((column) => copied[column]),
        );
      };
      const notes = tx.query<{ parent_folder_id: string }>(
        'SELECT parent_folder_id FROM docs WHERE doc_id = ?',
        [source.plan.docId],
      ).rows[0]?.parent_folder_id;
      copyRow('folders', `folder_id = '${notes}'`, {
        folder_id: 'fld-gone',
        name: 'gone',
        name_fold: 'gone',
        deleted_at: T0,
      });
      for (const [eventId, folderId] of [
        ['evt-rename-gone', 'fld-gone'],
        ['evt-rename-live', notes],
      ])
        tx.query(
          `INSERT INTO catalog_events (event_id, brain_id, doc_id, folder_id, op, principal_id, session, actor_timestamp)
           VALUES (?, ?, ?, ?, 'rename', ?, 'test', ?)`,
          [eventId, fixture.brainId, source.plan.docId, folderId, OWNER, T0],
        );
      for (const [uploadId, state] of [
        ['upl-open', 'uploading'],
        ['upl-done', 'discarded'],
      ])
        tx.query(
          `INSERT INTO uploads (upload_id, brain_id, asset_id, state, mode, declared_size, declared_content_type,
             declared_ext, name, name_fold, part_size, part_count, uploaded_by, created_at, last_progress_at,
             expires_at, hard_expires_at)
           VALUES (?, ?, ?, ?, 'single', 3, 'image/png', 'png', ?, ?, 3, 1, ?, ?, ?, ?, ?)`,
          [
            uploadId,
            fixture.brainId,
            `ast-${uploadId}`,
            state,
            `${uploadId}.png`,
            `${uploadId}.png`,
            OWNER,
            T0,
            T0,
            T0 + 1,
            T0 + 2,
          ],
        );
    });
    expect((await surveyBrainForCopy(fixture.db)).namedLosses).toEqual({
      unfinishedUploads: 1,
      pageRenamesUnderDeletedFolders: 1,
    });
  });

  test('brain settings come across, and the verifier reports a setting that differs', async () => {
    await buildSource();
    await fixture.db.transaction((tx) => {
      tx.query(
        `INSERT INTO brain_settings (brain_id, name, value)
         VALUES (?, 'validation.links', '"off"'), (?, 'content.attachmentFolderPath', '"files"')`,
        [fixture.brainId, fixture.brainId],
      );
    });
    const copy = await copyOf();
    try {
      const settings = (
        await copy.destination.query<{ brain_id: string; name: string; value: string }>(
          'SELECT brain_id, name, value FROM brain_settings ORDER BY name',
        )
      ).rows;
      expect(settings).toEqual([
        {
          brain_id: copy.plan.destinationBrainId,
          name: 'content.attachmentFolderPath',
          value: '"files"',
        },
        { brain_id: copy.plan.destinationBrainId, name: 'validation.links', value: '"off"' },
      ]);
      expect(await verify(copy)).toMatchObject({ ok: true, checked: { settings: 2 } });
      await copy.destination.transaction((tx) => {
        tx.query("UPDATE brain_settings SET value = '\"warn\"' WHERE name = 'validation.links'");
      });
      expect((await verify(copy)).differences).toEqual([
        'the brain setting validation.links differs in the copy',
      ]);
    } finally {
      copy.destination.close();
    }
  });

  test('the survey counts restorable trash as the trash view lists it, with the earliest deadline', async () => {
    const source = await buildSource();
    const DAY = 86_400_000;
    await fixture.db.transaction((tx) => {
      const notes = tx.query<{ parent_folder_id: string }>(
        'SELECT parent_folder_id FROM docs WHERE doc_id = ?',
        [source.plan.docId],
      ).rows[0]?.parent_folder_id;
      for (const table of ['folders', 'docs', 'assets'])
        tx.query(
          `UPDATE ${table} SET deleted_at = ?, restorable_until = ? WHERE ${table === 'folders' ? 'folder_id' : 'parent_folder_id'} = ?`,
          [T0, T0 + 7 * DAY, notes],
        );
      tx.query('UPDATE docs SET deleted_at = ?, restorable_until = ? WHERE doc_id = ?', [
        T0 - 1,
        T0 + 3 * DAY,
        source.big.docId,
      ]);
    });
    expect((await surveyBrainForCopy(fixture.db, T0 + 1000)).trash).toEqual({
      pages: 1,
      folders: 1,
      files: 0,
      earliestRestorableUntil: T0 + 3 * DAY,
    });
    expect((await surveyBrainForCopy(fixture.db, T0 + 4 * DAY)).trash).toEqual({
      pages: 0,
      folders: 1,
      files: 0,
      earliestRestorableUntil: T0 + 7 * DAY,
    });
  });

  test('a source whose history is larger than one digest read may hash is refused by name, before any digest', async () => {
    await buildSource();
    const surveyed = await surveyBrainForCopy(fixture.db);
    expect(surveyed.refusals).toEqual([]);
    expect(surveyed.digest).not.toBeNull();
    const queries: string[] = [];
    const watched: BrainQueryable = {
      query: (text, params) => {
        queries.push(text);
        return fixture.db.query(text, params);
      },
    };
    const limited = await surveyBrainForCopy(watched, T0, {
      maxDigestedBytes: surveyed.digestedBytes - 1,
    });
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.filter((text) => text.includes('digest_rowid'))).toEqual([]);
    expect(limited.refusals).toEqual([
      {
        code: 'source-too-large',
        message: expect.stringContaining(`${surveyed.digestedBytes} bytes of history`),
      },
    ]);
    expect(limited.digest).toBeNull();
  });

  test('a log page stops at its row bound as well as its byte bound, for archived and live rows', async () => {
    await buildSource();
    const catalog = await readBrainCopyCatalog(fixture.db);
    const maxBytes = 8 * 1024 * 1024;
    const unbounded: number[] = [];
    const whole = await readLogs(
      fixture.db,
      fixture.archive,
      catalog,
      maxBytes,
      undefined,
      unbounded,
    );
    expect(Math.max(...unbounded)).toBeGreaterThan(2);
    const bounded: number[] = [];
    expect(await readLogs(fixture.db, fixture.archive, catalog, maxBytes, 2, bounded)).toEqual(
      whole,
    );
    expect(Math.max(...bounded)).toBe(2);
    expect(catalog.logs.some((ref) => ref.truncatedThrough > 2)).toBe(true);
  });

  test('a seal of live history leaves the source copy digest unchanged', async () => {
    const journal = await createSealDoc(fixture, 'journal');
    for (const line of ['one', 'two', 'three', 'four']) {
      await edit(journal, (doc) => paragraph(doc, line));
    }
    await sealAll(journal);
    await cutAt(journal, 3);
    await edit(journal, (doc) => paragraph(doc, 'five'));
    const notes = await createSealDoc(fixture, 'notes');
    for (const line of ['one', 'two']) {
      await edit(notes, (doc) => paragraph(doc, line));
    }
    const before = await readBrainCopyCatalog(fixture.db);

    const sealed = await sealArchive({
      db: fixture.db,
      archive: fixture.archive,
      leaseKey: fixture.brainId,
      docId: journal.docId,
      epoch: journal.epoch,
    });

    expect(sealed).toMatchObject({ outcome: 'committed', attempt: { from: 5, through: 5 } });
    expect(await brainCopyDigest(fixture.db)).toBe(before.digest);

    const sealedNotes = await sealArchive({
      db: fixture.db,
      archive: fixture.archive,
      leaseKey: fixture.brainId,
      docId: notes.docId,
      epoch: notes.epoch,
    });

    expect(sealedNotes).toMatchObject({ outcome: 'committed', attempt: { from: 1, through: 2 } });
    expect(await brainCopyDigest(fixture.db)).toBe(before.digest);
  });

  test('pruning and losing a receipt for truncated history change the source copy digest', async () => {
    const journal = await createSealDoc(fixture, 'journal');
    await edit(journal, (doc) => paragraph(doc, 'one'));
    await edit(journal, (doc) =>
      doc.getText('source').insert(0, 'y'.repeat(OBJECT_MAX_UNCOMPRESSED_BYTES + 99)),
    );
    await sealAll(journal);
    for (const line of ['three', 'four']) {
      await edit(journal, (doc) => paragraph(doc, line));
    }
    await sealAll(journal);
    const before = await brainCopyDigest(fixture.db);

    await cutAt(journal, 3);
    const afterPrune = await brainCopyDigest(fixture.db);
    expect(afterPrune).not.toBe(before);
    const pruned = await readBrainCopyCatalog(fixture.db);
    expect(pruned.logs.find((ref) => ref.docId === journal.docId)?.truncatedThrough).toBe(3);

    const digestAfterLosing = async (receipts: string): Promise<string> => {
      const lost = await fixture.db.query<{ object_key: string }>(
        `DELETE FROM doc_archive_objects WHERE doc_id = ? AND ${receipts} RETURNING object_key`,
        [journal.docId],
      );
      expect(lost.rows.length).toBeGreaterThan(0);
      return brainCopyDigest(fixture.db);
    };
    const afterFragmentLoss = await digestAfterLosing(
      "kind = 'fragment' AND payload_type = 'row' AND from_seq = 2",
    );
    expect(afterFragmentLoss).not.toBe(afterPrune);
    const afterCutReceiptLoss = await digestAfterLosing("kind = 'rows' AND from_seq = 3");
    expect(afterCutReceiptLoss).not.toBe(afterFragmentLoss);
    const afterFirstReceiptLoss = await digestAfterLosing("kind = 'rows' AND from_seq = 1");
    expect(afterFirstReceiptLoss).not.toBe(afterCutReceiptLoss);
  });

  test('every source read holds at most one page of rows, on a source larger than one page', async () => {
    const source = await buildSource();
    for (let line = 0; line < 2 * BRAIN_COPY_LIVE_ROWS_PER_QUERY; line++)
      await edit(source.plan, (doc) => doc.getText('source').insert(0, `${line}\n`));
    const rowsPerPage = 2;
    let largest = 0;
    const counting: BrainQueryable = {
      async query<R>(text: string, params?: readonly unknown[]) {
        const result = await fixture.db.query<R>(text, params);
        if (!text.includes('__drizzle_migrations')) largest = Math.max(largest, result.rows.length);
        return result;
      },
    };
    const whole = await readBrainCopyCatalog(fixture.db);
    const perTable = new Map<string, number>();
    for (const { table } of [...whole.head, ...whole.trailing])
      perTable.set(table, (perTable.get(table) ?? 0) + 1);
    expect(Math.max(...perTable.values())).toBeGreaterThan(rowsPerPage);
    const paged = await readBrainCopyCatalog(counting, { rowsPerPage });
    expect(paged).toEqual(whole);
    expect(largest).toBeLessThanOrEqual(rowsPerPage);
    largest = 0;
    expect(await brainCopyDigest(counting, { rowsPerPage })).toBe(whole.digest);
    expect(largest).toBeLessThanOrEqual(rowsPerPage);
    largest = 0;
    const logs = await readLogs(counting, fixture.archive, paged, 1);
    expect(logs).toEqual(await readLogs(fixture.db, fixture.archive, whole));
    expect(largest).toBeLessThanOrEqual(BRAIN_COPY_LIVE_ROWS_PER_QUERY);
    const live = (
      await fixture.db.query<{ n: number }>(
        'SELECT COUNT(*) AS n FROM doc_updates WHERE doc_id = ?',
        [source.plan.docId],
      )
    ).rows[0];
    expect(Number(live?.n)).toBeGreaterThan(BRAIN_COPY_LIVE_ROWS_PER_QUERY);

    await fixture.db.transaction((tx) => {
      tx.query(
        "UPDATE doc_updates SET summary = 'changed late' WHERE rowid = (SELECT MAX(rowid) FROM doc_updates)",
      );
    });
    expect(await brainCopyDigest(counting, { rowsPerPage })).not.toBe(whole.digest);
  });

  test('a table whose row count cannot be read refuses the copy', async () => {
    await buildSource();
    const failing = {
      query: <R>(text: string, params?: readonly unknown[]) =>
        text === 'SELECT COUNT(*) AS n FROM "comment_threads"'
          ? Promise.reject(new Error('storage unavailable'))
          : fixture.db.query<R>(text, params),
    };
    const survey = await surveyBrainForCopy(failing);
    expect(survey.refusals).toContainEqual({
      code: 'table-unreadable',
      message:
        'The rows of comment_threads could not be counted, so the copy cannot say what it holds',
    });
    expect(survey.tables).toContainEqual({ table: 'comment_threads', role: 'carried', rows: null });
  });

  test('a carried id that is neither a UUID nor a prefixed id refuses the copy', async () => {
    await buildSource();
    await fixture.db.transaction((tx) => {
      tx.query("UPDATE comment_messages SET message_id = 'not-an-id' WHERE body = 'Yes.'");
    });
    const catalog = await readBrainCopyCatalog(fixture.db);
    const logs = await readLogs(fixture.db, fixture.archive, catalog);
    expect(() => planBrainCopy(catalog, logs, MARKS, twinOf(catalog))).toThrow(
      expect.objectContaining({ code: 'unmappable-id' }),
    );
  });

  test('an id embedded in a carried row that the re-key does not cover refuses the copy', async () => {
    const source = await buildSource();
    await fixture.db.transaction((tx) => {
      tx.query(
        `INSERT INTO skill_imports (brain_id, skill_name, entry_json, updated_at) VALUES (?, 'leaky', ?, ?)`,
        [
          fixture.brainId,
          JSON.stringify({
            source: 'test',
            contentHash: 'h',
            importedAt: new Date(T0).toISOString(),
            note: source.plan.docId,
          }),
          T0,
        ],
      );
    });
    const catalog = await readBrainCopyCatalog(fixture.db);
    const logs = await readLogs(fixture.db, fixture.archive, catalog);
    expect(() => planBrainCopy(catalog, logs, MARKS, twinOf(catalog))).toThrow(
      expect.objectContaining({ code: 'unmapped-id-reference' }),
    );
  });

  test('a skill import whose baseline names a history capture names the copied capture in the copy', async () => {
    await buildSource();
    const captured = await fixture.db.transaction((tx) =>
      recordArtifactVersion(tx, {
        bytes: encodeArtifactTree([
          { path: 'SKILL.md', bytes: new TextEncoder().encode('# PDF\n') },
        ]),
        brainId: fixture.brainId,
        subjectKey: 'pdf',
        path: '.agents/skills/pdf',
        createdBy: OWNER,
      }),
    );
    if (!('captureId' in captured)) throw new Error('the skill baseline was not recorded');
    await fixture.db.transaction((tx) => {
      tx.query(
        'INSERT INTO skill_imports (brain_id, skill_name, entry_json, updated_at) VALUES (?, ?, ?, ?)',
        [
          fixture.brainId,
          'pdf',
          JSON.stringify({
            source: 'test',
            contentHash: 'h',
            baselineRef: `a.${captured.captureId}`,
            importedAt: new Date(T0).toISOString(),
          }),
          T0,
        ],
      );
    });

    const copy = await copyOf();
    try {
      const copiedCapture = resourceIdFromUuid('historyCapture', captured.captureId);
      const skills = (
        await copy.destination.query<{ entry_json: string }>(
          "SELECT entry_json FROM skill_imports WHERE skill_name = 'pdf'",
        )
      ).rows.map((row) => JSON.parse(row.entry_json) as { baselineRef?: string });
      expect(skills).toEqual([expect.objectContaining({ baselineRef: `a.${copiedCapture}` })]);
      const captures = (
        await copy.destination.query<{ capture_id: string }>(
          'SELECT capture_id FROM skill_baselines',
        )
      ).rows.map((row) => row.capture_id);
      expect(captures).toContain(copiedCapture);
      const verification = await verify(copy);
      expect(verification.differences).toEqual([]);
      await copy.destination.transaction((tx) => {
        tx.query("UPDATE skill_imports SET entry_json = '{}' WHERE skill_name = 'pdf'");
      });
      expect((await verify(copy)).differences).toEqual([
        expect.stringMatching(/^skill_imports #[0-9a-f]{12} differs in entry_json$/),
      ]);
      await copy.destination.transaction((tx) => {
        tx.query("UPDATE skill_imports SET skill_name = 'acme-merger' WHERE skill_name = 'pdf'");
      });
      expect((await verify(copy)).differences).toEqual([
        `skill_imports ${shownSkill('pdf')} is missing from the copy`,
        `skill_imports ${shownSkill('acme-merger')} is in the copy but not in the source`,
      ]);
    } finally {
      copy.destination.close();
    }
  });

  test('a skill import only the copy holds and stored files the copy lacks are named without the skill name or the file path', async () => {
    await buildSource();
    const copy = await copyOf();
    try {
      expect(copy.plan.objects.length).toBeGreaterThan(0);
      await copy.destination.transaction((tx) => {
        tx.query(
          'INSERT INTO skill_imports (brain_id, skill_name, entry_json, updated_at) VALUES (?, ?, ?, ?)',
          [copy.plan.destinationBrainId, 'acme-merger', '{}', T0],
        );
      });
      const verification = await verify(copy, () => null);
      expect(verification.differences).toEqual([
        `skill_imports ${shownSkill('acme-merger')} is in the copy but not in the source`,
        ...copy.plan.objects.map(
          (object) => `the bytes stored as ${object.leaf} are not in the copy's storage`,
        ),
      ]);
      expect(verification.differences.join('\n')).not.toContain('diagram');
    } finally {
      copy.destination.close();
    }
  });

  test.each([
    { by: 'with', importedBy: OWNER },
    { by: 'without', importedBy: undefined },
  ])(
    'a skill import written in the order skill provenance writes it, $by importedBy and baseline last, comes across byte for byte and verifies',
    async ({ importedBy }) => {
      await buildSource();
      const captured = await fixture.db.transaction((tx) =>
        recordArtifactVersion(tx, {
          bytes: encodeArtifactTree([
            { path: 'SKILL.md', bytes: new TextEncoder().encode('# PDF\n') },
          ]),
          brainId: fixture.brainId,
          subjectKey: 'pdf',
          path: '.agents/skills/pdf',
          createdBy: OWNER,
        }),
      );
      if (!('captureId' in captured)) throw new Error('the skill baseline was not recorded');
      const record = {
        source: 'acme/skills',
        ref: 'main',
        contentHash: 'h',
        files: ['SKILL.md'],
        publisher: 'acme',
        importedAt: new Date(T0).toISOString(),
        ...(importedBy === undefined ? {} : { importedBy }),
        skill: 'pdf',
        baselineRef: `a.${captured.captureId}`,
      };
      await fixture.db.transaction((tx) => {
        tx.query(
          'INSERT INTO skill_imports (brain_id, skill_name, entry_json, updated_at) VALUES (?, ?, ?, ?)',
          [fixture.brainId, 'pdf', JSON.stringify(record), T0],
        );
      });

      const copy = await copyOf();
      try {
        expect((await verify(copy)).differences).toEqual([]);
        const copiedCapture = resourceIdFromUuid('historyCapture', captured.captureId);
        expect(
          (
            await copy.destination.query<{ entry_json: string }>(
              "SELECT entry_json FROM skill_imports WHERE skill_name = 'pdf'",
            )
          ).rows.map((row) => row.entry_json),
        ).toEqual([JSON.stringify({ ...record, baselineRef: `a.${copiedCapture}` })]);
      } finally {
        copy.destination.close();
      }
    },
  );

  test('archived payload rows decode to the bytes the document was written with', async () => {
    const source = await buildSource();
    const catalog = await readBrainCopyCatalog(fixture.db);
    const logs = await readLogs(fixture.db, fixture.archive, catalog);
    const big = logs.find((log) => log.ref.docId === source.big.docId);
    expect(big?.rows.map((row) => decodeImportValue(row.bytes0 ?? null))).toEqual(
      source.big.updates.map((update) => Buffer.from(update)),
    );
  });
});

describe('copying every version of each live file', () => {
  const PART_SIZE = 8 * 1024 * 1024;
  const AGENT_SHA = 'd'.repeat(64);
  const PARTS_SHA = 'c'.repeat(64);

  interface FileHistory {
    readonly assetId: string;
    readonly firstLeaf: string;
    readonly uploadId: string;
    readonly renameEventId: string;
  }

  async function fileWithHistory(): Promise<FileHistory> {
    await buildSource();
    const uploadId = randomUUID();
    const renameEventId = randomUUID();
    return fixture.db.transaction((tx) => {
      const first = tx.query<{
        asset_id: string;
        stored_key: string;
        sha256: string;
        byte_length: number;
      }>('SELECT asset_id, stored_key, sha256, byte_length FROM asset_versions WHERE seq = 1')
        .rows[0];
      if (first === undefined) throw new Error('the source file has no first version');
      const version = (
        seq: number,
        fields: {
          sha256: string;
          digestKind: 'sha256' | 'sha256-parts';
          partSize: number | null;
          storedKey: string;
          byteLength: number;
          source: string;
          principalId: string;
          connectionType: string;
          sessionName: string | null;
          session: string;
          restoredFromSeq: number | null;
          name: string;
        },
      ) =>
        tx.query(
          `INSERT INTO asset_versions (asset_id, seq, version_id, sha256, digest_kind, part_size, stored_key,
             ext, content_type, byte_length, name, executable, scan_verdict, source, principal_id,
             actor_connection_type, actor_session_name, session, created_at, restored_from_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, '.png', 'image/png', ?, ?, 0, 'flagged', ?, ?, ?, ?, ?, ?, ?)`,
          [
            first.asset_id,
            seq,
            randomUUID().replaceAll('-', ''),
            fields.sha256,
            fields.digestKind,
            fields.partSize,
            fields.storedKey,
            fields.byteLength,
            fields.name,
            fields.source,
            fields.principalId,
            fields.connectionType,
            fields.sessionName,
            fields.session,
            T0 + seq * 10,
            fields.restoredFromSeq,
          ],
        );
      version(2, {
        sha256: AGENT_SHA,
        digestKind: 'sha256',
        partSize: null,
        storedKey: `assets/sha256-${AGENT_SHA}..png`,
        byteLength: 5,
        source: 'agent',
        principalId: OWNER,
        connectionType: 'local_mcp',
        sessionName: 'Claude Code',
        session: 'mcp-connection-1',
        restoredFromSeq: null,
        name: 'diagram.png',
      });
      version(3, {
        sha256: PARTS_SHA,
        digestKind: 'sha256-parts',
        partSize: PART_SIZE,
        storedKey: `assets/upload-${uploadId}.png`,
        byteLength: PART_SIZE + 7,
        source: 'synced-folder',
        principalId: OWNER,
        connectionType: 'folder_sync',
        sessionName: null,
        session: 'daemon-binding',
        restoredFromSeq: null,
        name: 'diagram.png',
      });
      version(5, {
        sha256: first.sha256,
        digestKind: 'sha256',
        partSize: null,
        storedKey: first.stored_key,
        byteLength: Number(first.byte_length),
        source: 'restored',
        principalId: MEMBER,
        connectionType: 'browser',
        sessionName: null,
        session: 'browser-tab',
        restoredFromSeq: 1,
        name: 'chart.png',
      });
      tx.query(
        "UPDATE assets SET name = 'chart.png', name_fold = 'chart.png', content_revision = 4, path_revision = 1 WHERE asset_id = ?",
        [first.asset_id],
      );
      const event = (
        id: string,
        op: string,
        principalId: string,
        at: number,
        names: [string | null, string | null],
      ) =>
        tx.query(
          `INSERT INTO catalog_events (event_id, brain_id, asset_id, op, from_name, to_name, principal_id, session, actor_timestamp, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)`,
          [id, fixture.brainId, first.asset_id, op, names[0], names[1], principalId, at, at],
        );
      event(randomUUID(), 'replace', OWNER, T0 + 20, [null, 'notes/diagram.png']);
      event(randomUUID(), 'replace', OWNER, T0 + 30, [null, 'notes/diagram.png']);
      event(renameEventId, 'rename', MEMBER, T0 + 40, ['notes/diagram.png', 'notes/chart.png']);
      event(randomUUID(), 'replace', MEMBER, T0 + 50, [null, 'notes/chart.png']);

      const gone = randomUUID();
      tx.query(
        `INSERT INTO assets (asset_id, brain_id, parent_folder_id, name, name_fold, ext, sha256, byte_length,
           content_type, uploaded_by, deleted_at)
         VALUES (?, ?, NULL, 'old.png', 'old.png', '.png', ?, 3, 'image/png', ?, ?)`,
        [gone, fixture.brainId, 'b'.repeat(64), OWNER, T0],
      );
      for (const seq of [1, 2])
        tx.query(
          `INSERT INTO asset_versions (asset_id, seq, version_id, sha256, digest_kind, stored_key, ext,
             content_type, byte_length, name, executable, scan_verdict, source, principal_id, session, created_at)
           VALUES (?, ?, ?, ?, 'sha256', ?, '.png', 'image/png', 3, 'old.png', 0, 'not-scanned', 'upload', ?, 'test', ?)`,
          [
            gone,
            seq,
            randomUUID().replaceAll('-', ''),
            'b'.repeat(64),
            `assets/sha256-${'b'.repeat(64)}..png`,
            OWNER,
            T0,
          ],
        );
      tx.query(
        `INSERT INTO catalog_events (event_id, brain_id, asset_id, op, to_name, principal_id, session, actor_timestamp)
         VALUES (?, ?, ?, 'create', 'old.png', ?, 'test', ?)`,
        [randomUUID(), fixture.brainId, gone, OWNER, T0],
      );
      return {
        assetId: first.asset_id,
        firstLeaf: first.stored_key,
        uploadId,
        renameEventId,
      };
    });
  }

  async function rowsOf(db: BrainQueryable, sql: string, params: unknown[] = []) {
    return (await db.query<Record<string, unknown>>(sql, params)).rows;
  }

  test('each version keeps its seq, gaps included, its stored key and all its metadata, its history comes along, and the copy verifies', async () => {
    const history = await fileWithHistory();
    const survey = await surveyBrainForCopy(fixture.db);
    expect(survey.refusals).toEqual([]);
    expect(survey.leftBehind).toMatchObject({
      versionsOfDeletedFiles: 2,
      catalogEventsOfRemovedFiles: 1,
    });
    expect(survey.files).toEqual({
      files: 1,
      versions: 4,
      storedObjects: 3,
      storedBytes: new TextEncoder().encode('png bytes').byteLength + 5 + PART_SIZE + 7,
    });

    const copy = await copyOf();
    try {
      const copiedAsset = resourceIdFromUuid('asset', history.assetId);
      const sourceVersions = await rowsOf(
        fixture.db,
        'SELECT * FROM asset_versions WHERE asset_id = ? ORDER BY seq',
        [history.assetId],
      );
      const copiedVersions = await rowsOf(
        copy.destination,
        'SELECT * FROM asset_versions ORDER BY seq',
      );
      const copiedUploadLeaf = `assets/upload-${resourceIdFromUuid('upload', history.uploadId)}.png`;
      expect(copiedVersions).toEqual(
        sourceVersions.map((row) => ({
          ...row,
          asset_id: copiedAsset,
          version_id: copy.plan.ids.get(`assetVersion:${String(row.version_id)}`),
          stored_key: row.seq === 3 ? copiedUploadLeaf : row.stored_key,
        })),
      );
      expect(copiedVersions.map((row) => [row.seq, row.source, row.restored_from_seq])).toEqual([
        [1, 'upload', null],
        [2, 'agent', null],
        [3, 'synced-folder', null],
        [5, 'restored', 1],
      ]);

      const sourceEvents = await rowsOf(
        fixture.db,
        'SELECT * FROM catalog_events WHERE asset_id = ? ORDER BY actor_timestamp, rowid',
        [history.assetId],
      );
      const copiedEvents = await rowsOf(
        copy.destination,
        'SELECT * FROM catalog_events WHERE asset_id IS NOT NULL ORDER BY actor_timestamp, rowid',
      );
      expect(copiedEvents).toEqual(
        sourceEvents.map((row) => ({
          ...row,
          event_id: resourceIdFromUuid('catalogEvent', String(row.event_id)),
          brain_id: copy.plan.destinationBrainId,
          asset_id: copiedAsset,
        })),
      );
      expect(copiedEvents.map((row) => row.op)).toEqual([
        'create',
        'replace',
        'replace',
        'rename',
        'replace',
      ]);
      expect(
        await rowsOf(copy.destination, "SELECT name FROM assets WHERE name = 'old.png'"),
      ).toEqual([]);

      expect(copy.plan.objects).toEqual([
        {
          file: 'the file notes/chart.png',
          sourceKey: history.firstLeaf,
          leaf: history.firstLeaf,
          byteLength: 9,
          digestKind: 'sha256',
          sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          partSize: null,
          contentType: 'image/png',
        },
        expect.objectContaining({
          file: 'version 2 of the file notes/diagram.png',
          leaf: `assets/sha256-${AGENT_SHA}..png`,
          digestKind: 'sha256',
        }),
        {
          file: 'version 3 of the file notes/diagram.png',
          sourceKey: `assets/upload-${history.uploadId}.png`,
          leaf: copiedUploadLeaf,
          byteLength: PART_SIZE + 7,
          digestKind: 'sha256-parts',
          sha256: PARTS_SHA,
          partSize: PART_SIZE,
          contentType: 'image/png',
        },
      ]);

      const verification = await verify(copy);
      expect(verification.differences).toEqual([]);
      expect(verification.checked).toMatchObject({
        assets: 1,
        asset_versions: 4,
        storedObjects: 3,
      });
      const landed = await copy.destination.transaction((tx) => copiedFilesReceipt(tx));
      expect(landed).toEqual(copy.plan.filesReceipt);
      expect(landed.counts).toEqual({ files: 1, versions: 4, events: 5 });
    } finally {
      copy.destination.close();
    }
  });

  test('the catalog and the files receipt read the same file rows a page at a time as all at once, with full and partial last pages', async () => {
    await fileWithHistory();
    const rowsPerPage = 2;
    const whole = await readBrainCopyCatalog(fixture.db);
    expect(whole.files.filter(({ table }) => table === 'asset_versions')).toHaveLength(
      2 * rowsPerPage,
    );
    expect(await readBrainCopyCatalog(fixture.db, { rowsPerPage })).toEqual(whole);
    const copy = await copyOf();
    try {
      const landed = await copy.destination.transaction((tx) =>
        copiedFilesReceipt(tx, { rowsPerPage }),
      );
      expect(landed).toEqual(copy.plan.filesReceipt);
      expect(landed.counts).toEqual({ files: 1, versions: 4, events: 5 });
    } finally {
      copy.destination.close();
    }
  });

  test('the verifier and the files receipt report a changed version, a lost version, a lost rename and parts that differ', async () => {
    const history = await fileWithHistory();
    const copy = await copyOf();
    try {
      const copiedAsset = resourceIdFromUuid('asset', history.assetId);
      await copy.destination.transaction((tx) => {
        tx.query("UPDATE asset_versions SET principal_id = 'someone-else' WHERE seq = 2");
        tx.query('DELETE FROM asset_versions WHERE seq = 3');
        tx.query("DELETE FROM catalog_events WHERE op = 'rename' AND asset_id IS NOT NULL");
      });
      const partsLeaf = `assets/upload-${resourceIdFromUuid('upload', history.uploadId)}.png`;
      const verification = await verify(copy, (leaf) =>
        leaf === partsLeaf ? { partsSha256: 'a'.repeat(64) } : {},
      );
      expect(verification.ok).toBe(false);
      expect(verification.differences).toEqual(
        expect.arrayContaining([
          `asset_versions ${JSON.stringify(copiedAsset)}|2 differs in principal_id`,
          `asset_versions ${JSON.stringify(copiedAsset)}|3 is missing from the copy`,
          `catalog_events ${JSON.stringify(resourceIdFromUuid('catalogEvent', history.renameEventId))} is missing from the copy`,
          `the bytes stored as ${partsLeaf} differ in the copy's storage from what the source records`,
        ]),
      );
      expect(verification.differences.join('\n')).not.toContain('diagram');
      const landed = await copy.destination.transaction((tx) => copiedFilesReceipt(tx));
      expect(landed.digest).not.toBe(copy.plan.filesReceipt.digest);
      expect(landed.counts).toEqual({ files: 1, versions: 3, events: 4 });
    } finally {
      copy.destination.close();
    }
  });

  test('a stored object recorded with two different contents, or a parts digest with no part size, refuses the copy', async () => {
    const history = await fileWithHistory();
    await fixture.db.transaction((tx) => {
      tx.query('UPDATE asset_versions SET byte_length = 4 WHERE seq = 5 AND asset_id = ?', [
        history.assetId,
      ]);
    });
    await expect(copyOf()).rejects.toMatchObject({ code: 'asset-unreadable' });
    await fixture.db.transaction((tx) => {
      tx.query('UPDATE asset_versions SET byte_length = 9 WHERE seq = 5 AND asset_id = ?', [
        history.assetId,
      ]);
      tx.query('UPDATE asset_versions SET part_size = NULL WHERE seq = 3 AND asset_id = ?', [
        history.assetId,
      ]);
    });
    await expect(copyOf()).rejects.toThrow(/sha256-parts digest with part size null/);
  });
});

describe('copying a brain that holds both id forms', () => {
  interface PrefixedThread {
    readonly threadId: string;
    readonly messageId: string;
  }

  async function planOf() {
    const catalog = await readBrainCopyCatalog(fixture.db);
    return planBrainCopy(
      catalog,
      await readLogs(fixture.db, fixture.archive, catalog),
      MARKS,
      twinOf(catalog),
    );
  }

  async function markedThread(doc: SealDoc, phrase: string, threadId: string): Promise<void> {
    await fixture.db.transaction((tx) => {
      tx.query(
        "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Owner', NULL, 'okcloud') ON CONFLICT DO NOTHING",
        [OWNER],
      );
      tx.query(
        `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at)
         VALUES (?, ?, ?, 'shared', ?, 'open', ?)`,
        [threadId, doc.docId, JSON.stringify({ kind: 'text', quote: phrase }), OWNER, T0],
      );
    });
    await edit(doc, (source) => {
      paragraph(source, phrase).format(0, phrase.length, {
        [commentThreadMarkKey({ threadId })]: { threadId },
      });
    });
  }

  async function prefixedThread(doc: SealDoc, phrase: string): Promise<PrefixedThread> {
    const threadId = resourceIdFromUuid('commentThread', randomUUID());
    const messageId = resourceIdFromUuid('commentMessage', randomUUID());
    await markedThread(doc, phrase, threadId);
    await fixture.db.transaction((tx) => {
      tx.query(
        `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at)
         VALUES (?, ?, ?, 'Added after the switch', ?)`,
        [messageId, threadId, OWNER, T0 + 2],
      );
    });
    return { threadId, messageId };
  }

  async function marksInCopy(destination: NodeBrainDb, copiedDocId: string) {
    const catalog = await readBrainCopyCatalog(destination);
    const logs = await readLogs(destination, new MemoryArchive(), catalog);
    return commentThreadIdsInUpdates(
      logs
        .filter((log) => log.ref.docId === copiedDocId)
        .flatMap((log) =>
          log.rows.map((row) => decodeImportValue(row.bytes0 ?? null) as Uint8Array),
        ),
    );
  }

  test('UUID records are re-keyed, records already prefixed are carried as they are, and the copy verifies', async () => {
    const source = await buildSource();
    const uuidOnly = await planOf();
    minting.value = 'prefixed';
    const later = await createSealDoc(fixture, 'notes/later');
    expect(later.docId.startsWith('doc_')).toBe(true);
    const onLater = await prefixedThread(later, 'added after the switch');
    const onPlan = await prefixedThread(source.plan, 'a second thought');

    const copy = await copyOf();
    try {
      const rekeyedThread = resourceIdFromUuid('commentThread', source.threadId);
      expect(copy.plan.threadIds.get(source.threadId)).toBe(rekeyedThread);
      expect(copy.plan.threadIds.has(onLater.threadId)).toBe(false);
      expect(copy.plan.threadIds.has(onPlan.threadId)).toBe(false);
      expect(copy.plan.rewrittenMarks).toBe(uuidOnly.rewrittenMarks);
      expect(copy.plan.deletedThreadMarks).toEqual({ threads: 0, documents: 0 });

      const verification = await verify(copy);
      expect(verification.differences).toEqual([]);
      expect(verification.ok).toBe(true);

      const docs = (
        await copy.destination.query<{ doc_id: string; name: string }>(
          'SELECT doc_id, name FROM docs ORDER BY name',
        )
      ).rows;
      expect(docs).toEqual([
        { doc_id: resourceIdFromUuid('document', source.big.docId), name: 'journal.md' },
        { doc_id: later.docId, name: 'later.md' },
        { doc_id: resourceIdFromUuid('document', source.plan.docId), name: 'plan.md' },
      ]);
      const threads = (
        await copy.destination.query<{ thread_id: string }>(
          'SELECT thread_id FROM comment_threads ORDER BY thread_id',
        )
      ).rows.map((row) => row.thread_id);
      expect(threads).toEqual(
        [
          rekeyedThread,
          resourceIdFromUuid('commentThread', source.elementThreadId),
          onLater.threadId,
          onPlan.threadId,
        ].sort(),
      );
      const messages = (
        await copy.destination.query<{ message_id: string; thread_id: string }>(
          'SELECT message_id, thread_id FROM comment_messages',
        )
      ).rows;
      expect(messages).toContainEqual({
        message_id: onLater.messageId,
        thread_id: onLater.threadId,
      });
      expect(messages).toContainEqual({
        message_id: resourceIdFromUuid('commentMessage', source.replyId),
        thread_id: rekeyedThread,
      });

      expect(await marksInCopy(copy.destination, later.docId)).toEqual([onLater.threadId]);
      const planMarks = await marksInCopy(
        copy.destination,
        resourceIdFromUuid('document', source.plan.docId),
      );
      expect(new Set(planMarks)).toEqual(
        new Set([
          rekeyedThread,
          resourceIdFromUuid('commentThread', source.elementThreadId),
          onPlan.threadId,
        ]),
      );
    } finally {
      copy.destination.close();
    }
  });

  test("a deleted thread's mark that is already prefixed keeps its id and is counted as a deleted thread", async () => {
    minting.value = 'prefixed';
    const doc = await createSealDoc(fixture, 'deleted-later');
    const threadId = resourceIdFromUuid('commentThread', randomUUID());
    await markedThread(doc, 'deleted thread mark', threadId);
    await fixture.db.transaction((tx) => {
      tx.query('DELETE FROM comment_threads WHERE thread_id = ?', [threadId]);
    });

    const copy = await copyOf();
    try {
      expect(copy.plan.deletedThreadMarks).toEqual({ threads: 1, documents: 1 });
      expect([...copy.plan.deletedThreadIds]).toEqual([threadId]);
      expect(copy.plan.rewrittenMarks).toBe(0);
      expect(await marksInCopy(copy.destination, doc.docId)).toEqual([threadId]);
      const verification = await verify(copy);
      expect(verification.differences).toEqual([]);
      expect(verification.checked.deletedThreadMarks).toBe(1);
    } finally {
      copy.destination.close();
    }
  });

  test('a mark naming the prefixed id of another kind refuses the copy', async () => {
    const doc = await createSealDoc(fixture, 'stray-kind');
    const messageId = resourceIdFromUuid('commentMessage', randomUUID());
    await edit(doc, (source) => {
      paragraph(source, 'odd mark').format(0, 3, {
        [commentThreadMarkKey({ threadId: messageId })]: { threadId: messageId },
      });
    });
    await expect(planOf()).rejects.toMatchObject({ code: 'unknown-thread-mark' });
  });

  test('a prefixed brain holding only prefixed ids changes no content id when copied', async () => {
    fixture.close();
    minting.value = 'prefixed';
    fixture = await openSealFixture({
      now: () => T0,
      brainId: resourceIdFromUuid('brain', randomUUID()),
    });
    const doc = await createSealDoc(fixture, 'notes/native');
    await prefixedThread(doc, 'a prefixed thread');

    const copy = await copyOf(rewriteCommentThreadMarks, () =>
      resourceIdFromUuid('brain', randomUUID()),
    );
    try {
      expect(copy.plan.changedIds).toBe(0);
    } finally {
      copy.destination.close();
    }
  });

  test('a prefixed brain filled with ids from before the switch is copied into a new prefixed brain: old ids re-keyed, prefixed ids kept, and the copy verifies', async () => {
    fixture.close();
    const sourceBrainId = resourceIdFromUuid('brain', randomUUID());
    fixture = await openSealFixture({ now: () => T0, brainId: sourceBrainId });
    const source = await buildSource();
    minting.value = 'prefixed';
    const later = await createSealDoc(fixture, 'notes/later');
    const onLater = await prefixedThread(later, 'added after the switch');
    const destinationBrainId = resourceIdFromUuid('brain', randomUUID());

    const copy = await copyOf(rewriteCommentThreadMarks, () => destinationBrainId);
    try {
      expect(copy.catalog.sourceBrainId).toBe(sourceBrainId);
      expect(copy.plan.destinationBrainId).toBe(destinationBrainId);
      expect(copy.plan.changedIds).toBeGreaterThan(0);
      const verification = await verify(copy);
      expect(verification.differences).toEqual([]);
      expect(verification.ok).toBe(true);

      const brainIds = (
        await copy.destination.query<{ brain_id: string }>(
          'SELECT DISTINCT brain_id FROM docs UNION SELECT DISTINCT brain_id FROM doc_updates',
        )
      ).rows.map((row) => row.brain_id);
      expect(brainIds).toEqual([destinationBrainId]);
      const docs = (
        await copy.destination.query<{ doc_id: string; name: string }>(
          'SELECT doc_id, name FROM docs ORDER BY name',
        )
      ).rows;
      expect(docs).toEqual([
        { doc_id: resourceIdFromUuid('document', source.big.docId), name: 'journal.md' },
        { doc_id: later.docId, name: 'later.md' },
        { doc_id: resourceIdFromUuid('document', source.plan.docId), name: 'plan.md' },
      ]);
      const rekeyedThread = resourceIdFromUuid('commentThread', source.threadId);
      const threads = (
        await copy.destination.query<{ thread_id: string }>(
          'SELECT thread_id FROM comment_threads ORDER BY thread_id',
        )
      ).rows.map((row) => row.thread_id);
      expect(threads).toEqual(
        [
          rekeyedThread,
          resourceIdFromUuid('commentThread', source.elementThreadId),
          onLater.threadId,
        ].sort(),
      );
      expect(await marksInCopy(copy.destination, later.docId)).toEqual([onLater.threadId]);
      expect(
        new Set(
          await marksInCopy(copy.destination, resourceIdFromUuid('document', source.plan.docId)),
        ),
      ).toEqual(
        new Set([rekeyedThread, resourceIdFromUuid('commentThread', source.elementThreadId)]),
      );
    } finally {
      copy.destination.close();
    }
  });

  test('a prefixed source has no prefixed twin, and is copied only into a newly minted prefixed brain id', async () => {
    const prefixedSource = resourceIdFromUuid('brain', fixture.brainId);
    expect(() => copiedBrainId(prefixedSource)).toThrow(
      expect.objectContaining({ code: 'unmappable-id' }),
    );
    const catalog = { ...(await readBrainCopyCatalog(fixture.db)), sourceBrainId: prefixedSource };
    for (const destination of [prefixedSource, fixture.brainId, 'not-a-brain'])
      expect(() => planBrainCopy(catalog, [], MARKS, destination)).toThrow(
        expect.objectContaining({ code: 'destination-mismatch' }),
      );
    const fresh = resourceIdFromUuid('brain', randomUUID());
    expect(planBrainCopy(catalog, [], MARKS, fresh).destinationBrainId).toBe(fresh);
  });

  test('a UUID source is copied only into the prefixed form of its own id', async () => {
    const catalog = await readBrainCopyCatalog(fixture.db);
    expect(() =>
      planBrainCopy(catalog, [], MARKS, resourceIdFromUuid('brain', randomUUID())),
    ).toThrow(expect.objectContaining({ code: 'destination-mismatch' }));
    expect(planBrainCopy(catalog, [], MARKS, twinOf(catalog)).destinationBrainId).toBe(
      resourceIdFromUuid('brain', fixture.brainId),
    );
  });
});
