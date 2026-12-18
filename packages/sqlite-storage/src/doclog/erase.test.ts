import { randomUUID } from 'node:crypto';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import type { DocMutationAttribution } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import {
  ARCHIVE_UNAVAILABLE,
  type ArchiveDeletePrefixResult,
  type ArchivePrefixDelete,
  type ArchiveStore,
} from '../archive/archive.ts';
import { docObjectPrefix } from '../archive/object-codec.ts';
import { wipeBrainImport } from '../brain-import/apply.ts';
import type { BrainTransaction } from '../db/contract.ts';
import { type AssetRecordRef, assetEtagOf } from '../registry/asset-records.ts';
import { RELEASED_STORED_OBJECT_GRACE_MS } from '../registry/registry.ts';
import type { UploadReserveTarget } from '../registry/uploads/upload-records.ts';
import { sqlStoredKeyReferenced } from '../registry/uploads/upload-statements.ts';
import {
  OBJECT_DELETE_COUNTS_SQL,
  type ObjectDeleteCountsField,
  objectDeleteCountsParams,
} from './cleanup-counts.ts';
import {
  type CleanupPass,
  type CleanupPassOptions,
  cleanupDueQuery,
  runCleanupPass,
  type StoredFileDelete,
} from './cleanup-pass.ts';
import { releaseUnusedFile, STORED_KEYS_PER_PASS } from './erase-assets.ts';
import { writeReplayedKeyframe } from './keyframes.ts';
import { blockLog } from './log-state.ts';
import { storedKeyClaim } from './object-deletes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
  type SealFixtureOptions,
  sealCommitted,
} from './seal.test-helper.ts';

const T0 = 1_800_000_000_000;
const attribution = { actor: 'tester', session: 'erase', summary: undefined };

let now = T0;
let fixture: SealFixture;
let puts: string[];
let archive: ArchiveStore & ArchivePrefixDelete;
let deleteAnswer: () => ArchiveDeletePrefixResult | undefined;
let deletedFiles: string[];
let fileDelete:
  | 'works'
  | 'refuses'
  | 'refuses-first-file'
  | 'times-out'
  | 'times-out-first-file'
  | 'throws';
let fileDeleteCalls: string[];

async function open(options: Pick<SealFixtureOptions, 'recordsAssetVersions'> = {}): Promise<void> {
  now = T0;
  puts = [];
  deleteAnswer = () => undefined;
  deletedFiles = [];
  fileDelete = 'works';
  fileDeleteCalls = [];
  fixture = await openSealFixture({
    now: () => now,
    deletedDocCleanup: true,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
    ...options,
  });
  archive = {
    state: 'on',
    put: async (key, bytes, metadata, options) => {
      puts.push(key);
      return fixture.archive.put(key, bytes, metadata, options);
    },
    get: (...args) => fixture.archive.get(...args),
    head: (key) => fixture.archive.head(key),
    deletePrefix: async (...args) => deleteAnswer() ?? fixture.archive.deletePrefix(...args),
  };
}

afterEach(() => {
  fixture.close();
});

function run<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return fixture.db.transaction((tx) => tx.query<T>(sql, [...params]).rows);
}

async function page(
  name: DocumentPath,
  edits: number,
  createdBy?: DocMutationAttribution,
): Promise<SealDoc> {
  const doc = await createSealDoc(fixture, name, createdBy);
  for (let edit = 1; edit <= edits; edit++) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, `${name} edit ${edit} ${'x'.repeat(40)}\n`);
      },
      { actor: `agent-${edit}`, session: `session-${edit}`, at: 1_000 + edit },
    );
  }
  return doc;
}

async function withEverything(doc: SealDoc): Promise<string> {
  await fixture.db.transaction((tx) => writeReplayedKeyframe(tx, doc.docId, doc.epoch, 2));
  const threadId = randomUUID();
  await run(
    `INSERT INTO principals (principal_id, display_name, display_email, source, created_at)
     VALUES ('tester', 'Tester', NULL, 'local', $1) ON CONFLICT DO NOTHING`,
    [now],
  );
  await run(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at)
     VALUES ($1, $2, '{}', 'shared', 'tester', 'open', $3, $3)`,
    [threadId, doc.docId, now],
  );
  await run(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, updated_at)
     VALUES ($1, $2, 'tester', 'a private remark', $3, $3)`,
    [randomUUID(), threadId, now],
  );
  await run(
    `INSERT INTO search_jobs (doc_id, epoch, through_seq, generation, available_at, attempts, deadline)
     VALUES ($1, $2, 1, 1, $3, 0, $3) ON CONFLICT DO NOTHING`,
    [doc.docId, doc.epoch, now],
  );
  await run(
    `INSERT INTO recent_writes (doc_id, session, principal, command_hash, actor_timestamp)
     VALUES ($1, 'session-1', 'tester', NULL, $2)`,
    [doc.docId, now],
  );
  return threadId;
}

async function deleteNow(name: DocumentPath, permanent?: true): Promise<void> {
  const deleted = await fixture.registry.delete({
    scope: 'doc',
    path: name,
    attribution,
    ...(permanent ? { permanent } : {}),
  });
  if (!deleted.ok) throw new Error(`delete ${name} failed`);
}

async function journal(name: DocumentPath): Promise<void> {
  await run(
    `INSERT INTO removed_docs_journal (brain_id, doc_name, kind, new_doc_name, added_at)
     VALUES ($1, $2, 'deleted', NULL, $3)`,
    [fixture.brainId, name, now],
  );
}

const files: StoredFileDelete = {
  deleteStoredFile: async (storedKey) => {
    fileDeleteCalls.push(storedKey);
    if (
      fileDelete === 'refuses' ||
      (fileDelete === 'refuses-first-file' && storedKey === fileDeleteCalls[0])
    )
      return { ok: false, cause: 'storage-error', timedOut: false };
    if (
      fileDelete === 'times-out' ||
      (fileDelete === 'times-out-first-file' && storedKey === fileDeleteCalls[0])
    )
      return { ok: false, cause: 'delete ran past its 30000 ms deadline', timedOut: true };
    if (fileDelete === 'throws') throw new Error('the bucket binding is gone');
    deletedFiles.push(storedKey);
    return { ok: true };
  },
};

function pass(options: Pick<CleanupPassOptions, 'recordsErasedItems'> = {}): Promise<CleanupPass> {
  return runCleanupPass({
    db: fixture.db,
    archive,
    files,
    brainId: fixture.brainId,
    leaseKey: fixture.brainId,
    now: () => now,
    ...options,
  });
}

async function passUntilIdle(
  options: Pick<CleanupPassOptions, 'recordsErasedItems'> = {},
): Promise<CleanupPass[]> {
  const passes: CleanupPass[] = [];
  for (let round = 0; round < 20; round++) {
    const result = await pass(options);
    passes.push(result);
    if (result.run.outcome === 'idle') return passes;
    if (result.run.outcome !== 'ran' && result.run.outcome !== 'entries')
      throw new Error(`pass ${result.run.outcome}`);
  }
  throw new Error('the pass never went idle');
}

function erasedRecordsNaming(itemId: string): Promise<{ readonly erased_at: number }[]> {
  return run('SELECT erased_at FROM erased_items WHERE item_id = $1', [itemId]);
}

async function rowsNaming(docId: string): Promise<Record<string, number>> {
  const tables = await run<{ name: string }>(
    `SELECT DISTINCT m.name FROM sqlite_master m, pragma_table_info(m.name) c
      WHERE m.type = 'table' AND c.name = 'doc_id' ORDER BY m.name`,
  );
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    const [row] = await run<{ n: number }>(
      `SELECT COUNT(*) AS n FROM "${name}" WHERE doc_id = $1`,
      [docId],
    );
    if (Number(row?.n) > 0) counts[name] = Number(row?.n);
  }
  return counts;
}

async function count(sql: string, params: readonly unknown[]): Promise<number> {
  const [row] = await run<{ n: number }>(sql, params);
  return Number(row?.n);
}

describe('erasing a page deleted for good', () => {
  test('leaves no row naming the page in any table but its erase record, comments and the removed-pages entry included', async () => {
    await open();
    const doc = await page(storedDocumentPath('plan.md'), 3);
    const threadId = await withEverything(doc);
    await journal(storedDocumentPath('plan.md'));
    await deleteNow(storedDocumentPath('plan.md'), true);
    expect(Object.keys(await rowsNaming(doc.docId)).length).toBeGreaterThan(5);

    await passUntilIdle();

    expect(await rowsNaming(doc.docId)).toEqual({});
    expect(await count('SELECT COUNT(*) AS n FROM docs WHERE doc_id = $1', [doc.docId])).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM comment_messages WHERE thread_id = $1', [threadId]),
    ).toBe(0);
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM removed_docs_journal WHERE brain_id = $1 AND doc_name = $2',
        [fixture.brainId, 'plan.md'],
      ),
    ).toBe(0);
  });

  test('a page 1030 folders deep loses its removed-pages entry when erased', async () => {
    await open();
    const name = storedDocumentPath(`first/${'f/'.repeat(1028)}last/plan.md`);
    const doc = await page(name, 1);
    await journal(name);
    await deleteNow(name, true);

    await passUntilIdle();

    expect(await rowsNaming(doc.docId)).toEqual({});
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM removed_docs_journal WHERE brain_id = $1 AND doc_name = $2',
        [fixture.brainId, name],
      ),
    ).toBe(0);
  });

  test('sends nothing to the archive', async () => {
    await open();
    await page(storedDocumentPath('plan.md'), 3);
    await deleteNow(storedDocumentPath('plan.md'), true);

    await passUntilIdle();

    expect(puts).toEqual([]);
  });

  test('erases a page whose log is blocked instead of parking it', async () => {
    await open();
    const doc = await page(storedDocumentPath('plan.md'), 2);
    await fixture.db.transaction((tx) => blockLog(tx, doc.docId, doc.epoch, 'gap'));
    await deleteNow(storedDocumentPath('plan.md'), true);

    await passUntilIdle();

    expect(await rowsNaming(doc.docId)).toEqual({});
  });

  test('leaves live pages and their history alone', async () => {
    await open();
    const kept = await page(storedDocumentPath('kept.md'), 3);
    await withEverything(kept);
    await page(storedDocumentPath('gone.md'), 3);
    const before = await rowsNaming(kept.docId);
    await deleteNow(storedDocumentPath('gone.md'), true);

    await passUntilIdle();

    expect(await rowsNaming(kept.docId)).toEqual(before);
  });

  test('keeps a page in the trash until its entry ends, then erases it', async () => {
    await open();
    const doc = await page(storedDocumentPath('plan.md'), 2);
    await deleteNow(storedDocumentPath('plan.md'));

    await passUntilIdle();
    expect(await count('SELECT COUNT(*) AS n FROM docs WHERE doc_id = $1', [doc.docId])).toBe(1);

    now += CLOUD_TRASH_LIFETIME_MS;
    await passUntilIdle();
    expect(await rowsNaming(doc.docId)).toEqual({});
  });

  test('keeps the removed-pages entry when another page was deleted at that name since', async () => {
    await open();
    await page(storedDocumentPath('plan.md'), 1);
    await deleteNow(storedDocumentPath('plan.md'), true);
    await page(storedDocumentPath('plan.md'), 1);
    now += 1;
    await deleteNow(storedDocumentPath('plan.md'));
    await journal(storedDocumentPath('plan.md'));

    await passUntilIdle();

    expect(
      await count(
        'SELECT COUNT(*) AS n FROM removed_docs_journal WHERE brain_id = $1 AND doc_name = $2',
        [fixture.brainId, 'plan.md'],
      ),
    ).toBe(1);
  });

  test('erases a page the earlier cleanup purged, its archived history included, whose tombstone and job row were kept', async () => {
    await open();
    const doc = await page(storedDocumentPath('plan.md'), 2);
    await sealCommitted(fixture, doc, now);
    const prefix = docObjectPrefix({ project: fixture.brainId, doc: doc.docId });
    const archived = () => fixture.archive.keys().filter((key) => key.startsWith(prefix));
    expect(archived().length).toBeGreaterThan(0);
    await deleteNow(storedDocumentPath('plan.md'), true);
    await run('INSERT INTO doc_cleanup (doc_id) VALUES ($1)', [doc.docId]);
    await run('DELETE FROM doc_update_chunks WHERE doc_id = $1', [doc.docId]);
    await run('DELETE FROM doc_updates WHERE doc_id = $1', [doc.docId]);
    await run(
      'UPDATE doc_log_state SET archived_through = head_seq, verified_through = head_seq, truncated_through = head_seq WHERE doc_id = $1',
      [doc.docId],
    );

    await passUntilIdle();

    expect(archived()).toEqual([]);
    expect(await rowsNaming(doc.docId)).toEqual({});
  });

  test('deletes the page’s archive objects and leaves another page’s alone', async () => {
    await open();
    const gone = await page(storedDocumentPath('gone.md'), 3);
    const kept = await page(storedDocumentPath('kept.md'), 3);
    await sealCommitted(fixture, gone, now);
    await sealCommitted(fixture, kept, now);
    const prefixOf = (doc: SealDoc) =>
      docObjectPrefix({ project: fixture.brainId, doc: doc.docId });
    const keysUnder = (doc: SealDoc) =>
      fixture.archive.keys().filter((key) => key.startsWith(prefixOf(doc)));
    expect(keysUnder(gone).length).toBeGreaterThan(0);
    const keptKeys = keysUnder(kept);
    await deleteNow(storedDocumentPath('gone.md'), true);

    await passUntilIdle();

    expect(keysUnder(gone)).toEqual([]);
    expect(keysUnder(kept)).toEqual(keptKeys);
    expect(await rowsNaming(gone.docId)).toEqual({});
  });

  test('erases a permanently deleted page on a pass at its delete time', async () => {
    await open();
    const doc = await page(storedDocumentPath('plan.md'), 2);
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('plan.md'),
      attribution,
      permanent: true,
    });

    expect((await pass()).run).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'erased' },
    });
    expect(await rowsNaming(doc.docId)).toEqual({});
  });

  test('an archive outage backs the erase off with the page and its objects kept', async () => {
    await open();
    const doc = await page(storedDocumentPath('plan.md'), 3);
    await sealCommitted(fixture, doc, now);
    const objects = fixture.archive.keys().length;
    await deleteNow(storedDocumentPath('plan.md'), true);
    deleteAnswer = () => ARCHIVE_UNAVAILABLE;

    const result = await pass();

    expect(result.run).toMatchObject({ outcome: 'backed-off', cause: 'archive-unavailable' });
    expect(fixture.archive.keys()).toHaveLength(objects);
    expect(
      await count('SELECT COUNT(*) AS n FROM doc_updates WHERE doc_id = $1', [doc.docId]),
    ).toBe(3);
  });

  test('an archive outage over many passes never parks the page, and the erase finishes once the archive is back', async () => {
    await open();
    const doc = await page(storedDocumentPath('plan.md'), 3);
    await sealCommitted(fixture, doc, now);
    const prefix = docObjectPrefix({ project: fixture.brainId, doc: doc.docId });
    const objects = () => fixture.archive.keys().filter((key) => key.startsWith(prefix));
    expect(objects().length).toBeGreaterThan(0);
    await deleteNow(storedDocumentPath('plan.md'), true);
    deleteAnswer = () => ARCHIVE_UNAVAILABLE;

    for (let round = 0; round < 5; round++) {
      const result = await pass();
      expect(result.run).toMatchObject({ outcome: 'backed-off', cause: 'archive-unavailable' });
      expect(await erasedRecordsNaming(doc.docId)).toEqual([]);
      if (result.dueAt === undefined || result.dueAt === null)
        throw new Error('a backed-off erase must wake again');
      now = result.dueAt;
    }

    deleteAnswer = () => undefined;
    await passUntilIdle();
    expect(await rowsNaming(doc.docId)).toEqual({});
    expect(objects()).toEqual([]);
    expect(await erasedRecordsNaming(doc.docId)).toEqual([{ erased_at: now }]);
  });

  test('a retried delete for good answers the entry until the erase finishes, then not-found', async () => {
    await open();
    await page(storedDocumentPath('plan.md'), 2);
    await deleteNow(storedDocumentPath('plan.md'));
    const [entry] = await fixture.registry.listTrash();
    if (entry === undefined) throw new Error('expected a trash entry');
    const forGood = () => fixture.registry.deleteTrashEntryForGood({ entryId: entry.id });
    expect(await forGood()).toMatchObject({ ok: true, state: 'deleted' });
    expect(await forGood()).toMatchObject({ ok: true, entry: { id: entry.id } });

    await passUntilIdle();

    expect(await forGood()).toEqual({ ok: false, reason: 'not-found' });
    expect(await fixture.registry.restoreTrashEntry({ entryId: entry.id, attribution })).toEqual({
      ok: false,
      reason: 'not-found',
    });
  });

  test('a page larger than one run is erased over several passes', async () => {
    await open();
    const doc = await page(storedDocumentPath('big.md'), 40);
    await deleteNow(storedDocumentPath('big.md'), true);
    const results: CleanupPass[] = [];
    for (let round = 0; round < 40; round++) {
      const result = await runCleanupPass({
        db: fixture.db,
        archive,
        files,
        brainId: fixture.brainId,
        leaseKey: fixture.brainId,
        now: () => now,
        settings: { maxRunBytes: 1, maxBatchBytes: 1, maxBatchRows: 4 },
      });
      results.push(result);
      if (result.run.outcome === 'idle') break;
    }

    expect(results.filter((result) => result.run.outcome === 'ran').length).toBeGreaterThan(2);
    expect(await rowsNaming(doc.docId)).toEqual({});
  });
});

describe('erasing folders', () => {
  async function folderRows(name: string): Promise<number> {
    return count('SELECT COUNT(*) AS n FROM folders WHERE name = $1', [name]);
  }

  test('a folder deleted for good is erased with its subfolders, pages and events', async () => {
    await open();
    await page(storedDocumentPath('trip/days/monday.md'), 2);
    await page(storedDocumentPath('trip/notes.md'), 1);
    await fixture.registry.delete({ scope: 'subtree', path: 'trip', attribution, permanent: true });

    await passUntilIdle();

    expect(await folderRows('trip')).toBe(0);
    expect(await folderRows('days')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM docs', [])).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM catalog_events WHERE folder_id IS NOT NULL', []),
    ).toBe(0);
  });

  test('a folder deleted for good is erased with the links inside it and their events', async () => {
    await open();
    await page(storedDocumentPath('trip/notes.md'), 1);
    expect(
      await fixture.registry.createSymlink({
        path: 'trip/alias.md',
        target: 'notes.md',
        attribution,
      }),
    ).toMatchObject({ ok: true });
    await fixture.registry.delete({ scope: 'subtree', path: 'trip', attribution, permanent: true });

    await passUntilIdle();

    expect(await folderRows('trip')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM symlinks', [])).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM catalog_events WHERE symlink_id IS NOT NULL', []),
    ).toBe(0);
  });

  test('a folder deleted for good is erased with a page deleted before it, whose entry ended with it', async () => {
    await open();
    await page(storedDocumentPath('trip/early.md'), 1);
    await page(storedDocumentPath('trip/late.md'), 1);
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('trip/early.md'),
      attribution,
    });
    now += 1;
    await fixture.registry.delete({ scope: 'subtree', path: 'trip', attribution, permanent: true });

    await passUntilIdle();

    expect(await folderRows('trip')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM docs', [])).toBe(0);
  });

  test('a folder under 1,025 folders is erased, and its record keeps the same path', async () => {
    await open();
    const path = `${Array.from({ length: 1_025 }, () => 'f').join('/')}/trip`;
    expect(await fixture.registry.createFolder({ path, attribution })).toEqual({
      ok: true,
    });
    await fixture.registry.delete({ scope: 'subtree', path: path, attribution, permanent: true });

    await passUntilIdle();

    expect(await count("SELECT COUNT(*) AS n FROM folders WHERE name = 'trip'", [])).toBe(0);
    expect(
      await run<{ path: string | null }>(
        "SELECT path FROM erased_items WHERE kind = 'folder' ORDER BY record_id",
      ),
    ).toEqual([{ path }]);
  });

  test('a trashed folder stays until its entry ends', async () => {
    await open();
    await page(storedDocumentPath('trip/notes.md'), 1);
    await fixture.registry.delete({ scope: 'subtree', path: 'trip', attribution });

    await passUntilIdle();
    expect(await folderRows('trip')).toBe(1);

    now += CLOUD_TRASH_LIFETIME_MS;
    await passUntilIdle();
    expect(await folderRows('trip')).toBe(0);
  });

  test('the alarm due time includes a childless folder waiting for its erase', async () => {
    await open();
    expect(await fixture.registry.createFolder({ path: 'empty', attribution })).toMatchObject({
      ok: true,
    });
    const deletedAt = now;
    await fixture.registry.delete({ scope: 'subtree', path: 'empty', attribution });

    expect((await pass()).dueAt).toBe(deletedAt + CLOUD_TRASH_LIFETIME_MS);
  });
});

describe('erasing attachments', () => {
  const SHA_A = 'a1'.repeat(32);
  const SHA_B = 'b2'.repeat(32);

  async function attach(folder: string, filename: string, sha256: string) {
    const created = await fixture.registry.createAsset({
      folder,
      filename,
      ext: 'png',
      sha256,
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(now),
    });
    if (!created.ok) throw new Error(`upload ${filename} failed: ${created.reason}`);
    return created.record;
  }

  async function deleteAttachment(path: string, permanent?: true): Promise<void> {
    const deleted = await fixture.registry.deleteAssetRecord({
      path,
      attribution,
      ...(permanent ? { permanent } : {}),
    });
    if (!deleted.ok) throw new Error(`delete ${path} failed`);
  }

  async function committedBytes(): Promise<number> {
    const [row] = await run<{ bytes: number }>(
      'SELECT committed_asset_bytes AS bytes FROM brains WHERE brain_id = $1',
      [fixture.brainId],
    );
    return Number(row?.bytes);
  }

  const leafOf = (sha256: string) => `assets/sha256-${sha256}.png`;
  const UPLOADED_KEY = 'assets/upload-shared.png';
  const CLOUD_VERSIONS = { recordsAssetVersions: true } as const;

  async function storedObject(storedKey: string): Promise<number> {
    return count('SELECT COUNT(*) AS n FROM stored_objects WHERE stored_key = $1', [storedKey]);
  }

  async function eraseOneAttachment(): Promise<void> {
    expect((await pass()).run).toMatchObject({ outcome: 'entries', assets: 1 });
  }

  function assetsHolding(storedKey: string): Promise<number> {
    return count('SELECT COUNT(*) AS n FROM assets WHERE stored_key = $1', [storedKey]);
  }

  async function objectDeletes() {
    const rows = await run<{
      stored_key: string;
      byte_length: number;
      created_at: number;
      retry_at: number;
      attempts: number;
      last_error: string | null;
    }>(
      `SELECT stored_key, byte_length, created_at, retry_at, attempts, last_error
         FROM stored_object_deletes WHERE brain_id = $1 ORDER BY stored_key`,
      [fixture.brainId],
    );
    return rows.map((row) => ({
      storedKey: row.stored_key,
      byteLength: Number(row.byte_length),
      createdAt: Number(row.created_at),
      retryAt: Number(row.retry_at),
      attempts: Number(row.attempts),
      lastError: row.last_error,
    }));
  }

  async function alarmDueAt(): Promise<number | null> {
    const query = cleanupDueQuery();
    const [row] = await run<{ due: number | null }>(query.due, query.params);
    return row?.due === null || row?.due === undefined ? null : Number(row.due);
  }

  test('the erase records a delete job for the file before any delete, and a later pass with nothing carried over deletes it', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);

    const erasing = await pass();

    expect(erasing.run).toMatchObject({ outcome: 'entries', assets: 1 });
    expect(fileDeleteCalls).toEqual([]);
    expect(await objectDeletes()).toEqual([
      {
        storedKey: leafOf(SHA_A),
        byteLength: 3,
        createdAt: T0,
        retryAt: T0,
        attempts: 0,
        lastError: null,
      },
    ]);
    expect(await alarmDueAt()).toBe(T0);

    await passUntilIdle();

    expect(deletedFiles).toEqual([leafOf(SHA_A)]);
    expect(await objectDeletes()).toEqual([]);
    expect(await alarmDueAt()).toBeNull();
  });

  test('an attachment deleted for good is erased with its versions and events, and its unused file goes', async () => {
    await open();
    const record = await attach('pics', 'map.png', SHA_A);
    const before = await committedBytes();
    await deleteAttachment('pics/map.png', true);

    await passUntilIdle();

    expect(
      await count('SELECT COUNT(*) AS n FROM assets WHERE asset_id = $1', [record.assetId]),
    ).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM asset_versions WHERE asset_id = $1', [record.assetId]),
    ).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM catalog_events WHERE asset_id = $1', [record.assetId]),
    ).toBe(0);
    expect(await storedObject(leafOf(SHA_A))).toBe(0);
    expect(await committedBytes()).toBe(before - 3);
    expect(deletedFiles).toEqual([leafOf(SHA_A)]);
  });

  test('keeps a file another attachment still uses, which the release check still counts', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await attach('pics', 'copy.png', SHA_A);
    const before = await committedBytes();
    await deleteAttachment('pics/map.png', true);

    await eraseOneAttachment();
    expect(await objectDeletes()).toEqual([]);
    await passUntilIdle();

    expect(await storedObject(leafOf(SHA_A))).toBe(1);
    expect(await committedBytes()).toBe(before);
    expect(deletedFiles).toEqual([]);
    expect(await assetsHolding('')).toBe(1);
    expect(await fixture.registry.storedKeyReferenced(leafOf(SHA_A))).toBe(true);
  });

  test('keeps a file an earlier version of a live attachment still uses', async () => {
    await open();
    const kept = await attach('pics', 'kept.png', SHA_B);
    await attach('pics', 'gone.png', SHA_A);
    await run(
      `INSERT INTO asset_versions (asset_id, seq, version_id, sha256, digest_kind, part_size, stored_key, ext,
         content_type, byte_length, name, executable, scan_verdict, source, session, created_at)
       VALUES ($1, 1, 'kept-v1', $2, 'sha256', NULL, $3, 'png', 'image/png', 3, 'kept.png', 0, 'not-scanned',
         'upload', 'erase', $4)`,
      [kept.assetId, SHA_A, leafOf(SHA_A), now],
    );
    const before = await committedBytes();
    await deleteAttachment('pics/gone.png', true);

    await eraseOneAttachment();
    expect(await objectDeletes()).toEqual([]);
    await passUntilIdle();

    expect(await storedObject(leafOf(SHA_A))).toBe(1);
    expect(await committedBytes()).toBe(before);
    expect(deletedFiles).toEqual([]);
  });

  test('keeps a file a trashed attachment still uses', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await attach('pics', 'copy.png', SHA_A);
    await deleteAttachment('pics/copy.png');
    const before = await committedBytes();
    await deleteAttachment('pics/map.png', true);

    await eraseOneAttachment();
    expect(await objectDeletes()).toEqual([]);
    await passUntilIdle();

    expect(await storedObject(leafOf(SHA_A))).toBe(1);
    expect(await committedBytes()).toBe(before);
    expect(deletedFiles).toEqual([]);
  });

  test.for([
    { versions: 'no versions kept', options: {} },
    { versions: 'versions kept', options: CLOUD_VERSIONS },
  ])(
    'keeps an uploaded file a trashed attachment still uses, with its charge, with $versions',
    async ({ options }) => {
      await open(options);
      await upload('pics', 'map.png', SHA_A, UPLOADED_KEY);
      await upload('pics', 'copy.png', SHA_A, UPLOADED_KEY);
      await deleteAttachment('pics/copy.png');
      const before = await committedBytes();
      await deleteAttachment('pics/map.png', true);

      await eraseOneAttachment();
      expect(await objectDeletes()).toEqual([]);
      await passUntilIdle();

      expect(await assetsHolding(UPLOADED_KEY)).toBe(1);
      expect(await storedObject(UPLOADED_KEY)).toBe(1);
      expect(await committedBytes()).toBe(before);
      expect(deletedFiles).toEqual([]);
    },
  );

  test('keeps an uploaded file an earlier version of a live attachment still uses, with its charge', async () => {
    await open(CLOUD_VERSIONS);
    const kept = await upload('pics', 'kept.png', SHA_A, UPLOADED_KEY);
    await replaceFile(kept, SHA_B, leafOf(SHA_B));
    await upload('pics', 'gone.png', SHA_A, UPLOADED_KEY);
    const before = await committedBytes();
    await deleteAttachment('pics/gone.png', true);

    await eraseOneAttachment();
    expect(await objectDeletes()).toEqual([]);
    await passUntilIdle();

    expect(await assetsHolding(UPLOADED_KEY)).toBe(0);
    expect(await storedObject(UPLOADED_KEY)).toBe(1);
    expect(await committedBytes()).toBe(before);
    expect(deletedFiles).toEqual([]);
  });

  test('an uploaded file nothing else uses goes with its charge, its delete queued once', async () => {
    await open(CLOUD_VERSIONS);
    await upload('pics', 'map.png', SHA_A, UPLOADED_KEY);
    const before = await committedBytes();
    await deleteAttachment('pics/map.png', true);

    await pass();

    expect(await storedObject(UPLOADED_KEY)).toBe(0);
    expect(await committedBytes()).toBe(before - 3);
    expect(await objectDeletes()).toEqual([
      {
        storedKey: UPLOADED_KEY,
        byteLength: 3,
        createdAt: T0,
        retryAt: T0,
        attempts: 0,
        lastError: null,
      },
    ]);

    await passUntilIdle();

    expect(deletedFiles).toEqual([UPLOADED_KEY]);
  });

  test('keeps a file an upload still sending names', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    const reserved = await reserve('pics', 'again.png');
    if (reserved.kind !== 'created') throw new Error(`reserve failed: ${reserved.kind}`);
    await run('UPDATE uploads SET stored_key = $1 WHERE upload_id = $2', [
      leafOf(SHA_A),
      reserved.upload.uploadId,
    ]);
    await deleteAttachment('pics/map.png', true);

    await passUntilIdle();

    expect(await storedObject(leafOf(SHA_A))).toBe(1);
    expect(deletedFiles).toEqual([]);
  });

  test('the release check counts an uploaded file an attachment holds, also once another attachment sharing it is erased, and the erase keeps the file and its charge', async () => {
    await open(CLOUD_VERSIONS);
    await upload('pics', 'map.png', SHA_A, UPLOADED_KEY);
    await upload('pics', 'copy.png', SHA_A, UPLOADED_KEY);
    expect(await fixture.registry.storedKeyReferenced(UPLOADED_KEY)).toBe(true);
    const before = await committedBytes();
    await deleteAttachment('pics/copy.png', true);

    await eraseOneAttachment();
    expect(await objectDeletes()).toEqual([]);
    await passUntilIdle();

    expect(await assetsHolding(UPLOADED_KEY)).toBe(1);
    expect(await fixture.registry.storedKeyReferenced(UPLOADED_KEY)).toBe(true);
    expect(await storedObject(UPLOADED_KEY)).toBe(1);
    expect(await committedBytes()).toBe(before);
    expect(deletedFiles).toEqual([]);
  });

  test('the release check counts a file only an earlier version of a live attachment names, with no attachment or ledger row naming it', async () => {
    await open(CLOUD_VERSIONS);
    const kept = await upload('pics', 'kept.png', SHA_A, UPLOADED_KEY);
    await replaceFile(kept, SHA_B, leafOf(SHA_B));
    await run('DELETE FROM stored_objects WHERE brain_id = $1 AND stored_key = $2', [
      fixture.brainId,
      UPLOADED_KEY,
    ]);

    expect(await assetsHolding(UPLOADED_KEY)).toBe(0);
    expect(await storedObject(UPLOADED_KEY)).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM asset_versions WHERE stored_key = $1', [UPLOADED_KEY]),
    ).toBe(1);
    expect(await fixture.registry.storedKeyReferenced(UPLOADED_KEY)).toBe(true);
  });

  test('the release check counts the content-derived file of an attachment stored without a key', async () => {
    await open(CLOUD_VERSIONS);
    await attach('pics', 'map.png', SHA_A);

    expect(await assetsHolding('')).toBe(1);
    expect(await fixture.registry.storedKeyReferenced(leafOf(SHA_A))).toBe(true);
  });

  test('the release check does not count a file no attachment, version or ledger row names', async () => {
    await open(CLOUD_VERSIONS);
    await attach('pics', 'map.png', SHA_A);
    await upload('pics', 'copy.png', SHA_B, UPLOADED_KEY);

    expect(await fixture.registry.storedKeyReferenced(UPLOADED_KEY)).toBe(true);
    expect(await fixture.registry.storedKeyReferenced('assets/upload-unknown.png')).toBe(false);
    expect(await fixture.registry.storedKeyReferenced(leafOf('c3'.repeat(32)))).toBe(false);
  });

  function plannedReleaseCheck(storedKey: string) {
    return fixture.db.transaction((tx) => {
      const plans: string[][] = [];
      const planned: BrainTransaction = {
        ...tx,
        query<R>(sql: string, params?: readonly unknown[]) {
          plans.push(
            tx
              .query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)
              .rows.map((row) => row.detail),
          );
          return tx.query<R>(sql, params);
        },
      };
      const referenced = sqlStoredKeyReferenced(planned, fixture.brainId, storedKey);
      expect(plans).toHaveLength(1);
      return { referenced, plan: plans[0] ?? [] };
    });
  }

  test.for([
    { name: 'a missing file', storedKey: 'assets/upload-unknown.png', referenced: false },
    { name: 'a file only an earlier version names', storedKey: UPLOADED_KEY, referenced: true },
  ])(
    'the release check finds $name through stored-key indexes on attachments and versions instead of reading the catalog',
    async ({ storedKey, referenced }) => {
      await open(CLOUD_VERSIONS);
      const kept = await upload('pics', 'kept.png', SHA_A, UPLOADED_KEY);
      await replaceFile(kept, SHA_B, leafOf(SHA_B));
      await upload('pics', 'other.png', SHA_B, 'assets/upload-other.png');
      await run('DELETE FROM stored_objects WHERE brain_id = $1 AND stored_key = $2', [
        fixture.brainId,
        UPLOADED_KEY,
      ]);
      expect(await assetsHolding(UPLOADED_KEY)).toBe(0);

      const checked = await plannedReleaseCheck(storedKey);

      expect(checked.referenced).toBe(referenced);
      expect(checked.plan).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^SEARCH assets USING (COVERING )?INDEX \w+ \([^)]*stored_key=\?/),
          expect.stringMatching(/^SEARCH v USING (COVERING )?INDEX \w+ \([^)]*stored_key=\?/),
        ]),
      );
      expect(checked.plan.filter((detail) => /^(SEARCH|SCAN) a\b/.test(detail))).toEqual([
        expect.stringMatching(/^SEARCH a USING (COVERING )?INDEX \w+ \(asset_id=\?\)$/),
      ]);
      expect(
        checked.plan.filter((detail) => /^SCAN (assets|a|asset_versions|v)\b/.test(detail)),
      ).toEqual([]);
    },
  );

  test('the in-use lookup before a file is deleted reaches attachments, versions and uploads still sending through key and content indexes, for one file and for a full batch', async () => {
    await open(CLOUD_VERSIONS);
    const kept = await upload('pics', 'kept.png', SHA_A, UPLOADED_KEY);
    await replaceFile(kept, SHA_B, leafOf(SHA_B));

    const lookups = await fixture.db.transaction((tx) => {
      const recorded: { sql: string; params: readonly unknown[] }[] = [];
      const recording: BrainTransaction = {
        ...tx,
        query<R>(sql: string, params: readonly unknown[] = []) {
          recorded.push({ sql, params });
          return tx.query<R>(sql, params);
        },
      };
      releaseUnusedFile(
        recording,
        fixture.brainId,
        { storedKey: UPLOADED_KEY, byteLength: 3 },
        now,
      );
      return recorded;
    });
    expect(lookups).toEqual([
      { sql: expect.any(String), params: [fixture.brainId, JSON.stringify([UPLOADED_KEY])] },
    ]);
    const batch = Array.from({ length: STORED_KEYS_PER_PASS }, (_, index) =>
      index % 2 === 0 ? `assets/upload-${index}.png` : leafOf(index.toString(16).padStart(64, '0')),
    );
    const boundedReads = [
      /^SEARCH a USING (COVERING )?INDEX \w+ \([^)]*stored_key=\?/,
      /^SEARCH a USING (COVERING )?INDEX \w+ \(brain_id=\? AND sha256=\?\)$/,
      /^SEARCH v USING (COVERING )?INDEX \w+ \([^)]*stored_key=\?/,
      /^SEARCH a USING (COVERING )?INDEX \w+ \(asset_id=\?\)$/,
      /^SEARCH u USING (COVERING )?INDEX uploads_open_stored_key \([^)]*stored_key=\?/,
    ];

    for (const storedKeys of [[UPLOADED_KEY], batch]) {
      const plan = (
        await run<{ detail: string }>(`EXPLAIN QUERY PLAN ${lookups[0]?.sql}`, [
          fixture.brainId,
          JSON.stringify(storedKeys),
        ])
      ).map((row) => row.detail);
      const reads = plan.filter((detail) =>
        /^(SEARCH|SCAN) (assets|a|asset_versions|v|uploads|u)\b/.test(detail),
      );
      expect(reads).toEqual(
        expect.arrayContaining(boundedReads.map((pattern) => expect.stringMatching(pattern))),
      );
      expect(
        reads.filter((detail) => !boundedReads.some((pattern) => pattern.test(detail))),
      ).toEqual([]);
    }
    expect(await storedObject(UPLOADED_KEY)).toBe(1);
    expect(await objectDeletes()).toEqual([]);
  });

  test('the delete step finds an upload still sending a file through the open-uploads index instead of reading every upload of the brain', async () => {
    await open(CLOUD_VERSIONS);
    await upload('pics', 'kept.png', SHA_A, UPLOADED_KEY);
    const sending = await reserve('pics', 'sending.png');
    if (sending.kind !== 'created') throw new Error(`reserve failed: ${sending.kind}`);
    await fixture.registry.setUploadMultipart(
      sending.upload.uploadId,
      'r2-upload',
      leafOf(SHA_B),
      now,
    );

    const claims = await fixture.db.transaction((tx) => {
      const recorded: { sql: string; params: readonly unknown[] }[] = [];
      const recording: BrainTransaction = {
        ...tx,
        query<R>(sql: string, params: readonly unknown[] = []) {
          recorded.push({ sql, params });
          return tx.query<R>(sql, params);
        },
      };
      const answers = [leafOf(SHA_B), 'assets/upload-unknown.png'].map((storedKey) =>
        storedKeyClaim(recording, fixture.brainId, storedKey),
      );
      return { answers, recorded };
    });
    expect(claims.answers).toEqual(['held', 'free']);
    expect(claims.recorded).toEqual([
      { sql: expect.any(String), params: [fixture.brainId, leafOf(SHA_B)] },
      { sql: claims.recorded[0]?.sql, params: [fixture.brainId, 'assets/upload-unknown.png'] },
    ]);

    const plan = (
      await run<{ detail: string }>(`EXPLAIN QUERY PLAN ${claims.recorded[0]?.sql}`, [
        fixture.brainId,
        'assets/upload-unknown.png',
      ])
    ).map((row) => row.detail);
    expect(plan.filter((detail) => /^(SEARCH|SCAN) uploads\b/.test(detail))).toEqual([
      expect.stringMatching(
        /^SEARCH uploads USING (COVERING )?INDEX uploads_open_stored_key \([^)]*stored_key=\?/,
      ),
    ]);
  });

  test('a stored file an exec released waits out its grace, then goes unless an attachment took it meanwhile', async () => {
    await open();
    await fixture.registry.releaseStoredObjects([
      { storedKey: leafOf(SHA_A), byteLength: 3 },
      { storedKey: leafOf(SHA_B), byteLength: 3 },
    ]);

    expect(
      (await objectDeletes()).map(({ storedKey, retryAt }) => ({ storedKey, retryAt })),
    ).toEqual([
      { storedKey: leafOf(SHA_A), retryAt: T0 + RELEASED_STORED_OBJECT_GRACE_MS },
      { storedKey: leafOf(SHA_B), retryAt: T0 + RELEASED_STORED_OBJECT_GRACE_MS },
    ]);
    expect(await alarmDueAt()).toBe(T0 + RELEASED_STORED_OBJECT_GRACE_MS);
    now = T0 + RELEASED_STORED_OBJECT_GRACE_MS - 1;
    await passUntilIdle();
    expect(fileDeleteCalls).toEqual([]);
    expect(await counts()).toMatchObject({
      cleanup_object_deletes: 2,
      cleanup_object_deletes_oldest_ms: 0,
    });

    await attach('pics', 'map.png', SHA_B);
    now = T0 + RELEASED_STORED_OBJECT_GRACE_MS;
    await passUntilIdle();

    expect(deletedFiles).toEqual([leafOf(SHA_A)]);
    expect(await storedObject(leafOf(SHA_B))).toBe(1);
    expect(await objectDeletes()).toEqual([]);
  });

  test('a file an upload records again after the erase is not deleted, and its delete job goes', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);
    await pass();
    expect(await objectDeletes()).toMatchObject([{ storedKey: leafOf(SHA_A), attempts: 0 }]);

    await upload('pics', 'again.png', SHA_A);
    await passUntilIdle();

    expect(fileDeleteCalls).toEqual([]);
    expect(await storedObject(leafOf(SHA_A))).toBe(1);
    expect(await objectDeletes()).toEqual([]);
  });

  test('a file an upload starts sending after the erase waits for it while the upload is in progress or unfinished, and is deleted once the upload is discarded without recording it', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);
    await pass();
    const reserved = await reserve('pics', 'again.png');
    if (reserved.kind !== 'created') throw new Error(`reserve failed: ${reserved.kind}`);
    await fixture.registry.setUploadMultipart(
      reserved.upload.uploadId,
      'r2-upload',
      leafOf(SHA_A),
      now,
    );

    await passUntilIdle();

    expect(fileDeleteCalls).toEqual([]);
    expect(await objectDeletes()).toMatchObject([
      { storedKey: leafOf(SHA_A), retryAt: T0 + 900_000, attempts: 0, lastError: null },
    ]);

    now = T0 + 900_000;
    expect((await fixture.registry.settleUploadExpiry(reserved.upload.uploadId, now)).kind).toBe(
      'moved',
    );
    const [held] = await run<{ state: string; stored_key: string | null }>(
      'SELECT state, stored_key FROM uploads WHERE upload_id = $1',
      [reserved.upload.uploadId],
    );
    expect(held).toEqual({ state: 'unfinished', stored_key: leafOf(SHA_A) });

    await passUntilIdle();

    expect(fileDeleteCalls).toEqual([]);
    expect(await objectDeletes()).toMatchObject([
      { storedKey: leafOf(SHA_A), retryAt: T0 + 1_800_000, attempts: 0 },
    ]);

    now = T0 + 1_800_000;
    expect(
      (await fixture.registry.applyUploadEvent(reserved.upload.uploadId, 'discard', now)).kind,
    ).toBe('moved');
    await passUntilIdle();

    expect(deletedFiles).toEqual([leafOf(SHA_A)]);
    expect(await objectDeletes()).toEqual([]);
  });

  test('a trashed attachment stays until its entry ends', async () => {
    await open();
    const record = await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png');

    await passUntilIdle();
    expect(
      await count('SELECT COUNT(*) AS n FROM assets WHERE asset_id = $1', [record.assetId]),
    ).toBe(1);

    now += CLOUD_TRASH_LIFETIME_MS;
    await passUntilIdle();
    expect(
      await count('SELECT COUNT(*) AS n FROM assets WHERE asset_id = $1', [record.assetId]),
    ).toBe(0);
  });

  async function counts(): Promise<Record<ObjectDeleteCountsField, number>> {
    const [row] = await run<Record<ObjectDeleteCountsField, number>>(
      OBJECT_DELETE_COUNTS_SQL,
      objectDeleteCountsParams(now),
    );
    if (row === undefined) throw new Error('no counts row');
    return Object.fromEntries(
      Object.entries(row).map(([field, value]) => [field, Number(value)]),
    ) as Record<ObjectDeleteCountsField, number>;
  }

  test('a file R2 will not delete keeps its job, retried on a doubling backoff and shown as failing, until R2 deletes it, with the quota released once', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    const before = await committedBytes();
    await deleteAttachment('pics/map.png', true);
    fileDelete = 'refuses';

    await passUntilIdle();

    expect(await storedObject(leafOf(SHA_A))).toBe(0);
    expect(await committedBytes()).toBe(before - 3);
    expect(fileDeleteCalls).toEqual([leafOf(SHA_A)]);
    expect(await objectDeletes()).toEqual([
      {
        storedKey: leafOf(SHA_A),
        byteLength: 3,
        createdAt: T0,
        retryAt: T0 + 30_000,
        attempts: 1,
        lastError: 'storage-error',
      },
    ]);
    expect(fixture.errorsNamed('doclog.cleanup-object-delete-failed')).toEqual([
      expect.objectContaining({
        storedKey: leafOf(SHA_A),
        cause: 'storage-error',
        attempts: 1,
        ageMs: 0,
        retryAt: T0 + 30_000,
      }),
    ]);

    now = T0 + 30_000;
    await passUntilIdle();

    expect(fileDeleteCalls).toEqual([leafOf(SHA_A), leafOf(SHA_A)]);
    expect(await objectDeletes()).toMatchObject([{ retryAt: T0 + 90_000, attempts: 2 }]);
    expect(fixture.errorsNamed('doclog.cleanup-object-delete-failed')[1]).toMatchObject({
      attempts: 2,
      ageMs: 30_000,
      retryAt: T0 + 90_000,
    });
    expect(await counts()).toMatchObject({
      cleanup_object_deletes: 1,
      cleanup_object_deletes_failing: 1,
      cleanup_object_deletes_oldest_ms: 30_000,
      cleanup_object_deletes_bytes: 3,
    });

    fileDelete = 'works';
    now = T0 + 90_000;
    await passUntilIdle();

    expect(deletedFiles).toEqual([leafOf(SHA_A)]);
    expect(await objectDeletes()).toEqual([]);
    expect(await committedBytes()).toBe(before - 3);
    expect(await counts()).toMatchObject({
      cleanup_object_deletes: 0,
      cleanup_object_deletes_failing: 0,
      cleanup_object_deletes_oldest_ms: 0,
      cleanup_object_deletes_bytes: 0,
    });
  });

  test('a file delete that runs out of time keeps its job, stops the pass’s deletes and holds the jobs it did not reach until its own retry', async () => {
    await open();
    await attach('pics', 'a.png', SHA_A);
    await attach('pics', 'b.png', SHA_B);
    await deleteAttachment('pics/a.png', true);
    await deleteAttachment('pics/b.png', true);
    await pass();
    fileDelete = 'times-out';

    const timedOut = await pass();

    expect(timedOut.objectDeletes).toEqual({
      deleted: 0,
      adopted: 0,
      held: 0,
      failed: 0,
      'timed-out': 1,
      unreached: 1,
    });
    expect(fileDeleteCalls).toEqual([leafOf(SHA_A)]);
    expect(await objectDeletes()).toMatchObject([
      {
        storedKey: leafOf(SHA_A),
        retryAt: T0 + 30_000,
        attempts: 1,
        lastError: 'delete ran past its 30000 ms deadline',
      },
      { storedKey: leafOf(SHA_B), retryAt: T0 + 30_000, attempts: 0, lastError: null },
    ]);
    expect(await alarmDueAt()).toBe(T0 + 30_000);
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: T0 + 30_000 });
    expect(fileDeleteCalls).toEqual([leafOf(SHA_A)]);
  });

  test('a file delete job that keeps failing is never dropped, and its retry stops growing at the backoff cap', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);
    await pass();
    fileDelete = 'refuses';

    const waits: number[] = [];
    for (let failure = 1; failure <= 8; failure++) {
      const attemptedAt = now;
      await pass();
      const [job] = await objectDeletes();
      if (job === undefined) throw new Error(`the job was dropped after failure ${failure}`);
      expect(job.attempts).toBe(failure);
      waits.push(job.retryAt - attemptedAt);
      now = job.retryAt;
    }

    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000]);
    expect(fileDeleteCalls).toHaveLength(8);
  });

  test('a delete adapter that throws backs its job off like a refusal, and the same pass still erases due attachments', async () => {
    await open();
    await attach('pics', 'a.png', SHA_A);
    await attach('pics', 'b.png', SHA_B);
    await deleteAttachment('pics/a.png', true);
    await pass();
    await deleteAttachment('pics/b.png', true);
    fileDelete = 'throws';

    const thrown = await pass();

    expect(thrown.run).toMatchObject({ outcome: 'entries', assets: 1 });
    expect(thrown.objectDeletes).toMatchObject({ failed: 1, unreached: 0 });
    expect(await objectDeletes()).toEqual([
      {
        storedKey: leafOf(SHA_A),
        byteLength: 3,
        createdAt: T0,
        retryAt: T0 + 30_000,
        attempts: 1,
        lastError: 'the bucket binding is gone',
      },
      {
        storedKey: leafOf(SHA_B),
        byteLength: 3,
        createdAt: T0,
        retryAt: T0,
        attempts: 0,
        lastError: null,
      },
    ]);
    expect(fixture.errorsNamed('doclog.cleanup-object-delete-failed')).toEqual([
      expect.objectContaining({ storedKey: leafOf(SHA_A), cause: 'the bucket binding is gone' }),
    ]);
  });

  test('erasing a file again while an earlier delete job for it is backing off starts the job afresh', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);
    fileDelete = 'refuses';
    await passUntilIdle();
    expect(await objectDeletes()).toMatchObject([{ attempts: 1, lastError: 'storage-error' }]);

    now = T0 + 10_000;
    await upload('pics', 'again.png', SHA_A);
    await deleteAttachment('pics/again.png', true);
    await pass();

    expect(await objectDeletes()).toEqual([
      {
        storedKey: leafOf(SHA_A),
        byteLength: 3,
        createdAt: T0 + 10_000,
        retryAt: T0 + 10_000,
        attempts: 0,
        lastError: null,
      },
    ]);
  });

  test('a file that keeps timing out does not starve the job it held back, which goes first at the next retry', async () => {
    await open();
    await attach('pics', 'a.png', SHA_A);
    await attach('pics', 'b.png', SHA_B);
    await deleteAttachment('pics/a.png', true);
    await deleteAttachment('pics/b.png', true);
    await pass();
    fileDelete = 'times-out-first-file';

    await pass();
    now = T0 + 30_000;
    await pass();

    expect(fileDeleteCalls).toEqual([leafOf(SHA_A), leafOf(SHA_B), leafOf(SHA_A)]);
    expect(deletedFiles).toEqual([leafOf(SHA_B)]);
    expect(await objectDeletes()).toMatchObject([
      { storedKey: leafOf(SHA_A), attempts: 2, retryAt: T0 + 90_000 },
    ]);
  });

  test('a retried delete checks the file again, so a file an upload recorded after the first failure is not deleted', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);
    fileDelete = 'refuses';
    await passUntilIdle();
    expect(await objectDeletes()).toMatchObject([{ attempts: 1, retryAt: T0 + 30_000 }]);
    fileDelete = 'works';

    await upload('pics', 'again.png', SHA_A);
    now = T0 + 30_000;
    await passUntilIdle();

    expect(fileDeleteCalls).toEqual([leafOf(SHA_A)]);
    expect(await storedObject(leafOf(SHA_A))).toBe(1);
    expect(await objectDeletes()).toEqual([]);
  });

  test('three failed deletes in a row end the pass’s deletes and hold the jobs after them until the last failure’s retry', async () => {
    await open();
    const shas = [SHA_A, SHA_B, 'c3'.repeat(32), 'd4'.repeat(32)];
    for (const [n, sha] of shas.entries()) await attach('pics', `f${n}.png`, sha);
    for (const n of shas.keys()) await deleteAttachment(`pics/f${n}.png`, true);
    await pass();
    fileDelete = 'refuses';

    const refused = await pass();

    expect(refused.objectDeletes).toEqual({
      deleted: 0,
      adopted: 0,
      held: 0,
      failed: 3,
      'timed-out': 0,
      unreached: 1,
    });
    expect(fileDeleteCalls).toEqual(shas.slice(0, 3).map(leafOf));
    expect(fixture.errorsNamed('doclog.cleanup-object-delete-failed')).toHaveLength(3);
    expect(await objectDeletes()).toMatchObject([
      { storedKey: leafOf(SHA_A), attempts: 1, retryAt: T0 + 30_000 },
      { storedKey: leafOf(SHA_B), attempts: 1, retryAt: T0 + 30_000 },
      { storedKey: leafOf('c3'.repeat(32)), attempts: 1, retryAt: T0 + 30_000 },
      { storedKey: leafOf('d4'.repeat(32)), attempts: 0, retryAt: T0 + 30_000 },
    ]);
    expect(await alarmDueAt()).toBe(T0 + 30_000);
  });

  test('a file R2 refuses does not stop the deletes of the files after it in the same pass', async () => {
    await open();
    await attach('pics', 'a.png', SHA_A);
    await attach('pics', 'b.png', SHA_B);
    await deleteAttachment('pics/a.png', true);
    await deleteAttachment('pics/b.png', true);
    fileDelete = 'refuses-first-file';

    await passUntilIdle();

    expect(fileDeleteCalls).toEqual([leafOf(SHA_A), leafOf(SHA_B)]);
    expect(deletedFiles).toEqual([leafOf(SHA_B)]);
    expect(await objectDeletes()).toMatchObject([{ storedKey: leafOf(SHA_A), attempts: 1 }]);
  });

  test('a brain whose only cleanup work is a file delete job sleeps until the job’s retry, then deletes the file', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);
    fileDelete = 'refuses';
    await passUntilIdle();
    expect(await count('SELECT COUNT(*) AS n FROM assets', [])).toBe(0);
    fileDelete = 'works';

    now = T0 + 29_999;
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: T0 + 30_000 });
    expect(await alarmDueAt()).toBe(T0 + 30_000);
    expect(fileDeleteCalls).toEqual([leafOf(SHA_A)]);

    now = T0 + 30_000;
    expect(await pass()).toEqual({
      run: { outcome: 'idle' },
      dueAt: null,
      objectDeletes: { deleted: 1, adopted: 0, held: 0, failed: 0, 'timed-out': 0, unreached: 0 },
    });
    expect(deletedFiles).toEqual([leafOf(SHA_A)]);
    expect(await objectDeletes()).toEqual([]);
    expect(await alarmDueAt()).toBeNull();
  });

  test('a pending file delete job keeps the alarm due after an import wipe clears the stored wake time', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);
    fileDelete = 'refuses';
    await passUntilIdle();

    await fixture.db.transaction((tx) => wipeBrainImport(tx, { brainId: fixture.brainId }), {
      alarmScheduling: true,
    });

    expect(await count('SELECT COUNT(*) AS n FROM doc_cleanup_schedule', [])).toBe(0);
    expect(await alarmDueAt()).toBe(T0 + 30_000);
  });

  test('a file delete job comes due while deleted pages keep the cleanup busy, and the next pass deletes the file', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await deleteAttachment('pics/map.png', true);
    fileDelete = 'refuses';
    await passUntilIdle();
    fileDelete = 'works';
    for (const name of [
      storedDocumentPath('one.md'),
      storedDocumentPath('two.md'),
      storedDocumentPath('three.md'),
    ]) {
      await page(name, 1);
      await deleteNow(name, true);
    }
    now = T0 + 30_000;

    const busy = await pass();

    expect(busy.run).toMatchObject({ outcome: 'ran', run: { outcome: 'erased' } });
    expect(deletedFiles).toEqual([leafOf(SHA_A)]);
    expect(await objectDeletes()).toEqual([]);
  });

  async function withStoredVersions(assetId: string, versions: number): Promise<string[]> {
    const keys = Array.from({ length: versions }, (_unused, n) => `assets/${assetId}-v${n}.png`);
    for (const [n, storedKey] of keys.entries()) {
      await run(
        `INSERT INTO asset_versions (asset_id, seq, version_id, sha256, digest_kind, part_size, stored_key, ext,
           content_type, byte_length, name, executable, scan_verdict, source, session, created_at)
         VALUES ($1, $2, $3, $4, 'sha256', NULL, $5, 'png', 'image/png', 3, 'old.png', 0, 'not-scanned',
           'upload', 'erase', $6)`,
        [assetId, 100 + n, `${assetId}-v${n}`, SHA_B, storedKey, now],
      );
      await run(
        'INSERT INTO stored_objects (brain_id, stored_key, byte_length) VALUES ($1, $2, 3)',
        [fixture.brainId, storedKey],
      );
    }
    return keys;
  }

  test('one pass erases no more attachments than its stored-file budget allows, and later passes delete no more files than that budget each', async () => {
    await open();
    const large = await attach('pics', 'large.png', SHA_A);
    const largeKeys = [
      leafOf(SHA_A),
      ...(await withStoredVersions(large.assetId, STORED_KEYS_PER_PASS)),
    ];
    const small = await attach('pics', 'small.png', 'c3'.repeat(32));
    const smaller = await attach('pics', 'smaller.png', 'd4'.repeat(32));
    await deleteAttachment('pics/large.png', true);
    now += 1;
    await deleteAttachment('pics/small.png', true);
    now += 1;
    await deleteAttachment('pics/smaller.png', true);

    const first = await pass();

    expect(first.run).toMatchObject({ outcome: 'entries', assets: 1 });
    expect(deletedFiles).toEqual([]);
    expect((await objectDeletes()).length).toBe(STORED_KEYS_PER_PASS + 1);
    expect(
      await count('SELECT COUNT(*) AS n FROM assets WHERE asset_id IN ($1, $2)', [
        small.assetId,
        smaller.assetId,
      ]),
    ).toBe(2);

    const second = await pass();

    expect(second.run).toMatchObject({ outcome: 'entries', assets: 2 });
    expect(deletedFiles.length).toBe(STORED_KEYS_PER_PASS);

    await passUntilIdle();

    expect([...deletedFiles].sort()).toEqual(
      [...largeKeys, leafOf('c3'.repeat(32)), leafOf('d4'.repeat(32))].sort(),
    );
    expect(await objectDeletes()).toEqual([]);
  });

  test('an attachment deleted on its own lowers the stored wake time to its erase', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await passUntilIdle();
    const deletedAt = now;
    await fixture.registry.deleteAssetRecord({
      path: 'pics/map.png',
      attribution,
      permanent: true,
    });

    const [schedule] = await run<{ due_at: number | null }>(
      'SELECT due_at FROM doc_cleanup_schedule WHERE brain_id = $1',
      [fixture.brainId],
    );
    expect(schedule?.due_at).toBe(deletedAt);
  });

  function reserve(folder: string, filename: string, mode: 'single' | 'parts' = 'single') {
    return reserveFor(
      { kind: 'create', assetId: randomUUID(), folder, filename, sha256Claim: undefined },
      mode,
    );
  }

  function reserveFor(target: UploadReserveTarget, mode: 'single' | 'parts' = 'single') {
    return fixture.registry.reserveUpload({
      assertCurrent() {},
      uploadId: randomUUID(),
      now,
      expiresAt: now + 60_000,
      hardExpiresAt: now + 600_000,
      declaredSize: 3,
      declaredContentType: 'image/png',
      declaredExt: 'png',
      mode,
      partSize: 3,
      partCount: 1,
      uploadedBy: 'tester',
      uploadedVia: undefined,
      idempotencyKey: undefined,
      requestHash: randomUUID(),
      caps: { perMember: 64, perBrain: 512 },
      quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
      target,
    });
  }

  async function commit(
    target: UploadReserveTarget,
    sha256: string,
    storedKey: string,
  ): Promise<AssetRecordRef> {
    const reserved = await reserveFor(target);
    if (reserved.kind !== 'created') throw new Error(`reserve failed: ${reserved.kind}`);
    const committed = await fixture.registry.commitUpload({
      assertCurrent() {},
      uploadId: reserved.upload.uploadId,
      digest: { kind: 'sha256', value: sha256 },
      storedKey,
      byteLength: 3,
      ext: 'png',
      contentType: 'image/png',
      now,
      declaredSource: 'upload',
      result: () => '{}',
    });
    if (committed.kind !== 'committed') throw new Error(`commit failed: ${committed.kind}`);
    return committed.record;
  }

  function upload(
    folder: string,
    filename: string,
    sha256: string,
    storedKey = leafOf(sha256),
  ): Promise<AssetRecordRef> {
    return commit(
      { kind: 'create', assetId: randomUUID(), folder, filename, sha256Claim: undefined },
      sha256,
      storedKey,
    );
  }

  function replaceFile(
    record: AssetRecordRef,
    sha256: string,
    storedKey: string,
  ): Promise<AssetRecordRef> {
    return commit(
      { kind: 'replace', assetId: record.assetId, expectedEtag: assetEtagOf(record) },
      sha256,
      storedKey,
    );
  }

  test('a folder deleted for good with uploaded and half-sent files leaves no folder, attachment or upload row', async () => {
    await open();
    await upload('pics', 'map.png', SHA_A);
    expect((await reserve('pics', 'draft.png')).kind).toBe('created');
    await fixture.registry.delete({ scope: 'subtree', path: 'pics', attribution, permanent: true });

    await passUntilIdle();

    expect(await count("SELECT COUNT(*) AS n FROM folders WHERE name = 'pics'", [])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM assets', [])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM uploads', [])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM upload_parts', [])).toBe(0);
  });

  test('an uploaded attachment deleted for good takes its upload row with it', async () => {
    await open();
    await upload('pics', 'map.png', SHA_A);
    await upload('pics', 'kept.png', SHA_B);
    await deleteAttachment('pics/map.png', true);

    await passUntilIdle();

    expect(await count("SELECT COUNT(*) AS n FROM uploads WHERE name = 'map.png'", [])).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM uploads WHERE name = 'kept.png'", [])).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM folders WHERE name = 'pics'", [])).toBe(1);
  });

  test('a folder deleted for good stays while an upload in it still owes an abort, and goes once the abort is done', async () => {
    await open();
    const reserved = await reserve('pics', 'big.png');
    if (reserved.kind !== 'created') throw new Error(`reserve failed: ${reserved.kind}`);
    const { uploadId } = reserved.upload;
    await fixture.registry.setUploadMultipart(uploadId, 'r2-upload', leafOf(SHA_A), now);
    await fixture.registry.delete({ scope: 'subtree', path: 'pics', attribution, permanent: true });
    const [owed] = await run<{ state: string; abort_after: number | null }>(
      'SELECT state, abort_after FROM uploads WHERE upload_id = $1',
      [uploadId],
    );
    expect(owed?.state).toBe('discarded');
    expect(owed?.abort_after).not.toBeNull();

    await passUntilIdle();
    expect(await count("SELECT COUNT(*) AS n FROM folders WHERE name = 'pics'", [])).toBe(1);

    await fixture.registry.settleObjectRelease(
      uploadId,
      { r2UploadId: 'r2-upload', storedKey: leafOf(SHA_A) },
      { kind: 'released' },
    );
    await passUntilIdle();
    expect(await count("SELECT COUNT(*) AS n FROM folders WHERE name = 'pics'", [])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM uploads', [])).toBe(0);
  });

  test('a parts upload that ends after its file was assembled releases that file and its charge, and a delete R2 refuses is retried until it lands', async () => {
    await open();
    const reserved = await reserve('pics', 'big.png', 'parts');
    if (reserved.kind !== 'created') throw new Error(`reserve failed: ${reserved.kind}`);
    const { uploadId } = reserved.upload;
    const ownKey = `assets/upload-${uploadId}.png`;
    const before = await committedBytes();
    await fixture.registry.setUploadMultipart(uploadId, 'r2-upload', ownKey, now);
    expect(await fixture.registry.markUploadAssembled(uploadId, 'r2-upload', 'leave-result')).toBe(
      true,
    );
    expect(
      await fixture.registry.settleAssembledObject(
        uploadId,
        { r2UploadId: null, storedKey: ownKey },
        3,
      ),
    ).toBe('charged');
    expect(await committedBytes()).toBe(before + 3);

    expect((await fixture.registry.applyUploadEvent(uploadId, 'abandon', now)).kind).toBe('moved');

    expect(await storedObject(ownKey)).toBe(0);
    expect(await committedBytes()).toBe(before);
    expect(await objectDeletes()).toMatchObject([{ storedKey: ownKey, attempts: 0 }]);

    fileDelete = 'refuses';
    await passUntilIdle();
    expect(fileDeleteCalls).toEqual([ownKey]);
    const failing = await objectDeletes();
    expect(failing).toMatchObject([{ storedKey: ownKey, attempts: 1 }]);
    expect(failing[0]?.retryAt).toBeGreaterThan(now);

    expect(
      await fixture.registry.settleAssembledObject(
        uploadId,
        { r2UploadId: null, storedKey: ownKey },
        3,
      ),
    ).toBe('released');
    expect(await objectDeletes()).toEqual(failing);
    expect(await committedBytes()).toBe(before);

    fileDelete = 'works';
    now = T0 + 30_000;
    await passUntilIdle();
    expect(deletedFiles).toEqual([ownKey]);
    expect(await objectDeletes()).toEqual([]);
    expect(await committedBytes()).toBe(before);
  });

  test('a parts upload that ends with its multipart open hands its file to the delete queue at 0 bytes once the abort succeeds', async () => {
    await open();
    const reserved = await reserve('pics', 'big.png', 'parts');
    if (reserved.kind !== 'created') throw new Error(`reserve failed: ${reserved.kind}`);
    const { uploadId } = reserved.upload;
    const ownKey = `assets/upload-${uploadId}.png`;
    const before = await committedBytes();
    await fixture.registry.setUploadMultipart(uploadId, 'r2-upload', ownKey, now);
    expect((await fixture.registry.applyUploadEvent(uploadId, 'abandon', now)).kind).toBe('moved');
    expect(await objectDeletes()).toEqual([]);

    await fixture.registry.settleObjectRelease(
      uploadId,
      { r2UploadId: 'r2-upload', storedKey: ownKey },
      { kind: 'key-handed-off' },
    );

    expect(await objectDeletes()).toMatchObject([{ storedKey: ownKey, byteLength: 0 }]);
    expect(await committedBytes()).toBe(before);
  });

  test('a handed-off file whose late completion confirms storage assembled it is queued for delete at its size', async () => {
    await open();
    const reserved = await reserve('pics', 'big.png', 'parts');
    if (reserved.kind !== 'created') throw new Error(`reserve failed: ${reserved.kind}`);
    const { uploadId } = reserved.upload;
    const ownKey = `assets/upload-${uploadId}.png`;
    const before = await committedBytes();
    await fixture.registry.setUploadMultipart(uploadId, 'r2-upload', ownKey, now);
    expect((await fixture.registry.applyUploadEvent(uploadId, 'abandon', now)).kind).toBe('moved');
    await fixture.registry.settleObjectRelease(
      uploadId,
      { r2UploadId: 'r2-upload', storedKey: ownKey },
      { kind: 'key-handed-off' },
    );
    expect(await objectDeletes()).toMatchObject([{ storedKey: ownKey, byteLength: 0 }]);

    expect(await fixture.registry.markUploadAssembled(uploadId, 'r2-upload', 'leave-result')).toBe(
      false,
    );
    expect(
      await fixture.registry.settleAssembledObject(
        uploadId,
        { r2UploadId: 'r2-upload', storedKey: ownKey },
        3,
      ),
    ).toBe('released');

    expect(await objectDeletes()).toMatchObject([
      { storedKey: ownKey, byteLength: 3, attempts: 0 },
    ]);
    expect(await committedBytes()).toBe(before);
  });

  test('a folder whose attachment was deleted with it is erased after the attachment', async () => {
    await open();
    await attach('pics', 'map.png', SHA_A);
    await fixture.registry.delete({ scope: 'subtree', path: 'pics', attribution, permanent: true });

    await passUntilIdle();

    expect(await count("SELECT COUNT(*) AS n FROM folders WHERE name = 'pics'", [])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM assets', [])).toBe(0);
  });
});

describe('the record an erase keeps of each item', () => {
  const ANN = 'usr_ann000000000';
  const BO = 'usr_bo0000000000';
  const CY = 'usr_cy0000000000';
  const DEE = 'usr_dee000000000';
  const person = (id: string): DocMutationAttribution => ({
    actor: id,
    session: `web-${id}`,
    summary: undefined,
    writer: {
      principalId: id,
      clientId: null,
      connectionType: 'browser',
      sessionId: `web-${id}`,
      sessionName: null,
    },
  });
  const agentFor = (
    principalId: string,
    actor: string,
    session: string,
    sessionName: string,
  ): DocMutationAttribution => ({
    actor,
    onBehalfOf: principalId,
    session,
    summary: undefined,
    writer: {
      principalId,
      clientId: null,
      connectionType: 'local_mcp',
      sessionId: session,
      sessionName,
    },
  });
  const ann = person(ANN);
  const bo = person(BO);
  const cy = person(CY);
  const sweeper = agentFor(BO, 'agent-sweeper', 'mcp-sweeper', 'Sweeper');
  const SHA_C = 'c3'.repeat(32);
  const ITEM_ROWS = {
    document: ['docs', 'doc_id'],
    folder: ['folders', 'folder_id'],
    asset: ['assets', 'asset_id'],
  } as const;

  interface ErasedItemRow {
    readonly item_id: string;
    readonly kind: string;
    readonly path: string | null;
    readonly created_by: string | null;
    readonly created_at: number;
    readonly deleted_by: string | null;
    readonly deleted_at: number;
    readonly erased_at: number;
  }

  function erasedItems(): Promise<ErasedItemRow[]> {
    return run<ErasedItemRow>(
      `SELECT item_id, kind, path, created_by, created_at,
              deleted_by, deleted_at, erased_at
         FROM erased_items WHERE brain_id = $1 ORDER BY path`,
      [fixture.brainId],
    );
  }

  async function createdAt(kind: keyof typeof ITEM_ROWS, id: string): Promise<number> {
    const [table, idColumn] = ITEM_ROWS[kind];
    const [row] = await run<{ created_at: number }>(
      `SELECT created_at FROM ${table} WHERE ${idColumn} = $1`,
      [id],
    );
    if (row === undefined) throw new Error(`no ${kind} ${id}`);
    return Number(row.created_at);
  }

  async function folderNamed(name: string): Promise<string> {
    const [row] = await run<{ folder_id: string }>(
      'SELECT folder_id FROM folders WHERE name = $1',
      [name],
    );
    if (row === undefined) throw new Error(`no folder ${name}`);
    return row.folder_id;
  }

  async function upload(
    folder: string,
    filename: string,
    uploadedBy: string,
    sha256 = SHA_C,
  ): Promise<string> {
    const created = await fixture.registry.createAsset({
      folder,
      filename,
      ext: 'png',
      sha256,
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy,
      uploadedVia: 'web-upload',
      now: new Date(now),
    });
    if (!created.ok) throw new Error(`upload ${filename} failed: ${created.reason}`);
    return created.record.assetId;
  }

  test('a page whose trash entry runs out is erased with its history, and one record keeps the path Trash showed and the member each agent created and deleted it for', async () => {
    await open();
    const plan = await page(
      storedDocumentPath('notes/plan.md'),
      2,
      agentFor(DEE, 'agent-writer', 'mcp-writer', 'Writer'),
    );
    const planCreatedAt = await createdAt('document', plan.docId);
    now = T0 + 1_000;
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('notes/plan.md'),
      attribution: sweeper,
    });
    expect(
      await fixture.registry.rename({
        scope: 'subtree',
        from: 'notes',
        to: 'archive',
        attribution: ann,
      }),
    ).toMatchObject({ ok: true });
    expect((await fixture.registry.listTrash()).map((entry) => entry.path)).toEqual([
      'archive/plan.md',
    ]);
    now = T0 + 1_000 + CLOUD_TRASH_LIFETIME_MS;

    await passUntilIdle();

    expect(await rowsNaming(plan.docId)).toEqual({});
    expect(await erasedItems()).toEqual([
      {
        item_id: plan.docId,
        kind: 'document',
        path: 'archive/plan.md',
        created_by: DEE,
        created_at: planCreatedAt,
        deleted_by: BO,
        deleted_at: T0 + 1_000,
        erased_at: T0 + 1_000 + CLOUD_TRASH_LIFETIME_MS,
      },
    ]);
  });

  test('a delete by an agent keeps the member it acted for, and not the display name the agent sent', async () => {
    await open();
    const plan = await page(storedDocumentPath('plan.md'), 1, ann);
    const planCreatedAt = await createdAt('document', plan.docId);
    now = T0 + 1_000;
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('plan.md'),
      attribution: agentFor(ANN, 'agent-Ann Lee <ann@example.com>', 'api-agent', 'Ann Lee'),
      permanent: true,
    });

    await passUntilIdle();

    expect(await rowsNaming(plan.docId)).toEqual({});
    expect(await erasedItems()).toEqual([
      {
        item_id: plan.docId,
        kind: 'document',
        path: 'plan.md',
        created_by: ANN,
        created_at: planCreatedAt,
        deleted_by: ANN,
        deleted_at: T0 + 1_000,
        erased_at: T0 + 1_000,
      },
    ]);
  });

  test('a page deleted, restored and deleted again keeps the member who deleted it last', async () => {
    await open();
    const plan = await page(storedDocumentPath('plan.md'), 1, ann);
    now = T0 + 1_000;
    const first = await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('plan.md'),
      attribution: ann,
    });
    if (!first.ok || first.trashEntryId === undefined)
      throw new Error('the page did not go to the trash');
    now = T0 + 2_000;
    expect(
      await fixture.registry.restoreTrashEntry({ entryId: first.trashEntryId, attribution: ann }),
    ).toMatchObject({ ok: true });
    now = T0 + 3_000;
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('plan.md'),
      attribution: bo,
      permanent: true,
    });

    await passUntilIdle();

    expect(await rowsNaming(plan.docId)).toEqual({});
    expect(
      await run<{ deleted_by: string | null; deleted_at: number }>(
        'SELECT deleted_by, deleted_at FROM erased_items WHERE item_id = $1',
        [plan.docId],
      ),
    ).toEqual([{ deleted_by: BO, deleted_at: T0 + 3_000 }]);
  });

  test('a folder deleted for good from the trash leaves a record of itself and of each item inside, all deleted by whoever deleted the folder', async () => {
    await open();
    expect(await fixture.registry.createFolder({ path: 'trip', attribution: ann })).toEqual({
      ok: true,
    });
    expect(await fixture.registry.createFolder({ path: 'trip/days', attribution: cy })).toEqual({
      ok: true,
    });
    const monday = await page(storedDocumentPath('trip/days/monday.md'), 1, ann);
    const map = await upload('trip/days', 'map.png', CY);
    const trip = await folderNamed('trip');
    const days = await folderNamed('days');
    const created = {
      trip: await createdAt('folder', trip),
      days: await createdAt('folder', days),
      map: await createdAt('asset', map),
      monday: await createdAt('document', monday.docId),
    };
    now = T0 + 1_000;
    const deleted = await fixture.registry.delete({
      scope: 'subtree',
      path: 'trip',
      attribution: sweeper,
    });
    if (!deleted.ok || deleted.trashEntryId === undefined)
      throw new Error('the folder did not go to the trash');
    now = T0 + 2_000;
    expect(
      await fixture.registry.deleteTrashEntryForGood({ entryId: deleted.trashEntryId }),
    ).toMatchObject({ ok: true, state: 'deleted' });

    await passUntilIdle();

    expect(await count('SELECT COUNT(*) AS n FROM folders', [])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM assets', [])).toBe(0);
    expect(await rowsNaming(monday.docId)).toEqual({});
    const deletion = {
      deleted_by: BO,
      deleted_at: T0 + 1_000,
      erased_at: T0 + 2_000,
    };
    expect(await erasedItems()).toEqual([
      {
        item_id: trip,
        kind: 'folder',
        path: 'trip',
        created_by: ANN,
        created_at: created.trip,
        ...deletion,
      },
      {
        item_id: days,
        kind: 'folder',
        path: 'trip/days',
        created_by: CY,
        created_at: created.days,
        ...deletion,
      },
      {
        item_id: map,
        kind: 'asset',
        path: 'trip/days/map.png',
        created_by: CY,
        created_at: created.map,
        ...deletion,
      },
      {
        item_id: monday.docId,
        kind: 'document',
        path: 'trip/days/monday.md',
        created_by: ANN,
        created_at: created.monday,
        ...deletion,
      },
    ]);
  });

  test('a page 1030 folders deep, deleted for good with its folder, keeps the member who deleted the folder', async () => {
    await open();
    const name = storedDocumentPath(`trip/${'f/'.repeat(1028)}last/plan.md`);
    const plan = await page(name, 1, ann);
    now = T0 + 1_000;
    const deleted = await fixture.registry.delete({
      scope: 'subtree',
      path: 'trip',
      attribution: sweeper,
    });
    if (!deleted.ok || deleted.trashEntryId === undefined)
      throw new Error('the folder did not go to the trash');
    now = T0 + 2_000;
    expect(
      await fixture.registry.deleteTrashEntryForGood({ entryId: deleted.trashEntryId }),
    ).toMatchObject({ ok: true, state: 'deleted' });

    await passUntilIdle();

    expect(
      await run<{ path: string | null; deleted_by: string | null }>(
        'SELECT path, deleted_by FROM erased_items WHERE item_id = $1',
        [plan.docId],
      ),
    ).toEqual([{ path: name, deleted_by: BO }]);
  });

  test('an attachment removed by emptying the trash keeps a record of who uploaded and deleted it, while its versions and file go', async () => {
    await open();
    const map = await upload('pics', 'map.png', CY);
    const mapCreatedAt = await createdAt('asset', map);
    await run(
      `INSERT INTO asset_versions (asset_id, seq, version_id, sha256, digest_kind, part_size, stored_key, ext,
         content_type, byte_length, name, executable, scan_verdict, source, session, created_at)
       VALUES ($1, 1, 'map-v1', $2, 'sha256', NULL, $3, 'png', 'image/png', 3, 'map.png', 0, 'not-scanned',
         'upload', 'web-upload', $4)`,
      [map, SHA_C, `assets/sha256-${SHA_C}.png`, now],
    );
    expect(await count('SELECT COUNT(*) AS n FROM asset_versions WHERE asset_id = $1', [map])).toBe(
      1,
    );
    now = T0 + 1_000;
    expect(
      await fixture.registry.deleteAssetRecord({ path: 'pics/map.png', attribution: bo }),
    ).toMatchObject({ ok: true });
    now = T0 + 2_000;
    expect(await fixture.registry.emptyTrash({})).toEqual({ removed: 1 });

    await passUntilIdle();

    expect(await count('SELECT COUNT(*) AS n FROM assets WHERE asset_id = $1', [map])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM asset_versions WHERE asset_id = $1', [map])).toBe(
      0,
    );
    expect(deletedFiles).toEqual([`assets/sha256-${SHA_C}.png`]);
    expect(await erasedItems()).toEqual([
      {
        item_id: map,
        kind: 'asset',
        path: 'pics/map.png',
        created_by: CY,
        created_at: mapCreatedAt,
        deleted_by: BO,
        deleted_at: T0 + 1_000,
        erased_at: T0 + 2_000,
      },
    ]);
  });

  test('a page deleted before its folder keeps its own deleter, while a page deleted with the folder takes the folder’s', async () => {
    await open();
    const early = await page(storedDocumentPath('trip/early.md'), 1, ann);
    const late = await page(storedDocumentPath('trip/late.md'), 1, ann);
    const trip = await folderNamed('trip');
    const created = {
      trip: await createdAt('folder', trip),
      early: await createdAt('document', early.docId),
      late: await createdAt('document', late.docId),
    };
    now = T0 + 1_000;
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('trip/early.md'),
      attribution: cy,
    });
    now = T0 + 2_000;
    await fixture.registry.delete({
      scope: 'subtree',
      path: 'trip',
      attribution: sweeper,
      permanent: true,
    });

    await passUntilIdle();

    const withFolder = {
      deleted_by: BO,
      deleted_at: T0 + 2_000,
      erased_at: T0 + 2_000,
    };
    expect(await erasedItems()).toEqual([
      {
        item_id: trip,
        kind: 'folder',
        path: 'trip',
        created_by: null,
        created_at: created.trip,
        ...withFolder,
      },
      {
        item_id: early.docId,
        kind: 'document',
        path: 'trip/early.md',
        created_by: ANN,
        created_at: created.early,
        deleted_by: CY,
        deleted_at: T0 + 1_000,
        erased_at: T0 + 2_000,
      },
      {
        item_id: late.docId,
        kind: 'document',
        path: 'trip/late.md',
        created_by: ANN,
        created_at: created.late,
        ...withFolder,
      },
    ]);
  });

  test('a pass told not to record erases the page, folder and attachment and leaves no record of them', async () => {
    await open();
    const plan = await page(storedDocumentPath('notes/plan.md'), 1, ann);
    await page(storedDocumentPath('trip/days/monday.md'), 1, ann);
    await upload('trip', 'map.png', CY);
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('notes/plan.md'),
      attribution: sweeper,
      permanent: true,
    });
    await fixture.registry.delete({
      scope: 'subtree',
      path: 'trip',
      attribution: sweeper,
      permanent: true,
    });

    await passUntilIdle({ recordsErasedItems: false });

    expect(await rowsNaming(plan.docId)).toEqual({});
    expect(await count('SELECT COUNT(*) AS n FROM docs', [])).toBe(0);
    expect(
      await count("SELECT COUNT(*) AS n FROM folders WHERE name IN ('trip', 'days')", []),
    ).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM assets', [])).toBe(0);
    expect(await erasedItems()).toEqual([]);
  });

  test('an attachment and folder erased after the pass waited on stored-file deletes are stamped when their rows go', async () => {
    await open();
    const SHA_D = 'd4'.repeat(32);
    await upload('old', 'first.png', CY, SHA_D);
    const second = await upload('pics', 'second.png', CY);
    const pics = await folderNamed('pics');
    expect(
      await fixture.registry.deleteAssetRecord({
        path: 'old/first.png',
        attribution: bo,
        permanent: true,
      }),
    ).toMatchObject({ ok: true });
    expect((await pass()).run).toMatchObject({ outcome: 'entries', assets: 1 });
    await fixture.registry.delete({
      scope: 'subtree',
      path: 'pics',
      attribution: bo,
      permanent: true,
    });
    const passStartedAt = now;
    const slowFiles: StoredFileDelete = {
      deleteStoredFile: async () => {
        now += 5_000;
        return { ok: true };
      },
    };

    const erasing = await runCleanupPass({
      db: fixture.db,
      archive,
      files: slowFiles,
      brainId: fixture.brainId,
      leaseKey: fixture.brainId,
      now: () => now,
    });

    expect(erasing.objectDeletes).toMatchObject({ deleted: 1 });
    expect(erasing.run).toMatchObject({ outcome: 'entries', assets: 1, folders: 1 });
    const rows = await run<{ item_id: string; erased_at: number }>(
      'SELECT item_id, erased_at FROM erased_items WHERE item_id IN ($1, $2) ORDER BY kind',
      [second, pics],
    );
    expect(rows).toEqual([
      { item_id: second, erased_at: passStartedAt + 5_000 },
      { item_id: pics, erased_at: passStartedAt + 5_000 },
    ]);
  });

  test('a page under 1,025 folders keeps the path Trash showed for it', async () => {
    await open();
    const name = storedDocumentPath(
      `${Array.from({ length: 1_025 }, () => 'f').join('/')}/deep.md`,
    );
    const deep = await page(name, 0, ann);
    now = T0 + 1_000;
    await fixture.registry.delete({ scope: 'doc', path: name, attribution: bo });
    const [entry] = await fixture.registry.listTrash();
    if (entry === undefined) throw new Error('the page did not go to the trash');
    expect(entry.path).toBe(name);
    expect(await fixture.registry.deleteTrashEntryForGood({ entryId: entry.id })).toMatchObject({
      ok: true,
      state: 'deleted',
    });

    await passUntilIdle();

    expect(await rowsNaming(deep.docId)).toEqual({});
    expect(
      await run<{ path: string | null }>('SELECT path FROM erased_items WHERE item_id = $1', [
        deep.docId,
      ]),
    ).toEqual([{ path: entry.path }]);
  });
});
