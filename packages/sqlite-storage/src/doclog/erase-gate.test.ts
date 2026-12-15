import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { LOCAL_ERASE_GATE } from '../local-projection/erase-gate.ts';
import { cleanupDocument } from './cleanup.ts';
import { type CleanupPass, type EraseGate, runCleanupPass } from './cleanup-pass.ts';
import { createSealDoc, openSealFixture, type SealFixture } from './seal.test-helper.ts';

const T0 = 1_800_000_000_000;
const attribution = { actor: 'tester', session: 'erase-gate', summary: undefined };
const BINDING = 'binding-1';

let now = T0;
let fixture: SealFixture;

async function open(): Promise<void> {
  now = T0;
  fixture = await openSealFixture({
    now: () => now,
    deletedDocCleanup: true,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
  await run(
    `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
     VALUES ($1, $2, 'g1', 1, 'active', '/brain')`,
    [BINDING, fixture.brainId],
  );
}

afterEach(() => {
  fixture.close();
});

function run<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return fixture.db.transaction((tx) => tx.query<T>(sql, [...params]).rows);
}

async function count(sql: string, params: readonly unknown[]): Promise<number> {
  const [row] = await run<{ n: number }>(sql, params);
  return Number(row?.n);
}

function pass(gate: EraseGate | undefined = LOCAL_ERASE_GATE): Promise<CleanupPass> {
  return runCleanupPass({
    db: fixture.db,
    archive: { deletePrefix: async () => ({ ok: true, deleted: 0, more: false }) },
    files: { deleteStoredFile: async () => ({ ok: true }) },
    brainId: fixture.brainId,
    leaseKey: fixture.brainId,
    now: () => now,
    ...(gate === undefined ? {} : { eraseGate: gate }),
  });
}

async function passUntilIdle(gate: EraseGate | undefined = LOCAL_ERASE_GATE): Promise<CleanupPass> {
  for (let round = 0; round < 20; round++) {
    const result = await pass(gate);
    if (result.run.outcome === 'idle') return result;
  }
  throw new Error('the pass never went idle');
}

async function deletedPage(name: DocumentPath): Promise<string> {
  const doc = await createSealDoc(fixture, name);
  const deleted = await fixture.registry.delete({
    scope: 'doc',
    path: name,
    attribution,
    permanent: true,
  });
  if (!deleted.ok) throw new Error(`delete ${name} failed`);
  await settleProjection();
  return doc.docId;
}

async function settleProjection(): Promise<void> {
  await run('UPDATE local_projection_obligations SET settled_at = $1 WHERE settled_at IS NULL', [
    now,
  ]);
}

async function pageRows(docId: string): Promise<number> {
  return count('SELECT COUNT(*) AS n FROM docs WHERE doc_id = $1', [docId]);
}

async function unsettledObligation(
  docId: string,
  generation = 'g1',
  supersededBy: number | null = null,
): Promise<void> {
  await run(
    `INSERT INTO local_projection_obligations
       (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted, superseded_by)
     VALUES ($1, $2, 1, $3, 'e1', 1, 1, 'plan.md', 1, $4)`,
    [BINDING, generation, docId, supersededBy],
  );
}

async function publicationRecord(docId: string, opId: string): Promise<void> {
  await run(
    `INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES ($1, $2, $3, 1, x'00')`,
    [fixture.brainId, docId, opId],
  );
}

async function custodyMapping(docId: string): Promise<void> {
  await run(
    `INSERT INTO doc_mapping (workspace_id, doc_id, rel_path, seq) VALUES ($1, $2, 'plan.md', 1)`,
    [fixture.brainId, docId],
  );
}

describe('the local erase gate holds a page until its delete settles', () => {
  test('a permanently deleted page with no local projection rows is erased at once', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'));

    await passUntilIdle();

    expect(await pageRows(docId)).toBe(0);
  });

  test('an unsettled projection obligation keeps the page, and it is erased once the obligation settles', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'));
    await unsettledObligation(docId);

    const held = await passUntilIdle();
    expect(await pageRows(docId)).toBe(1);
    expect(held.dueAt).toBe(T0);
    expect(await count('SELECT COUNT(*) AS n FROM doc_cleanup WHERE doc_id = $1', [docId])).toBe(0);

    await run('UPDATE local_projection_obligations SET settled_at = $1 WHERE doc_id = $2', [
      now,
      docId,
    ]);
    await passUntilIdle();
    expect(await pageRows(docId)).toBe(0);
  });

  test('an unsettled obligation from an earlier binding generation does not hold the page', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'));
    await unsettledObligation(docId, 'g0');

    await passUntilIdle();

    expect(await pageRows(docId)).toBe(0);
  });

  test('a deleted page whose only unsettled obligation is superseded is erased', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'));
    await unsettledObligation(docId, 'g1', 2);

    await passUntilIdle();

    expect(await pageRows(docId)).toBe(0);
  });

  test.each(['ok:publication:v1', 'ok:publication-absence:v1'])(
    'a custody publication record %s keeps the page until it is gone',
    async (opId) => {
      await open();
      const docId = await deletedPage(storedDocumentPath('plan.md'));
      await publicationRecord(docId, opId);

      await passUntilIdle();
      expect(await pageRows(docId)).toBe(1);

      await run('DELETE FROM pending_op WHERE doc_id = $1', [docId]);
      await passUntilIdle();
      expect(await pageRows(docId)).toBe(0);
    },
  );

  test('a custody pending operation that is not a publication does not hold the page', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'));
    await publicationRecord(docId, 'ok:other:v1');

    await passUntilIdle();

    expect(await pageRows(docId)).toBe(0);
  });

  test('a custody file mapping keeps the page until the projector commits its deletion', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'));
    await custodyMapping(docId);

    await passUntilIdle();
    expect(await pageRows(docId)).toBe(1);

    await run('DELETE FROM doc_mapping WHERE doc_id = $1', [docId]);
    await passUntilIdle();
    expect(await pageRows(docId)).toBe(0);
  });

  test('a held page does not stop a settled page deleted after it from being erased', async () => {
    await open();
    const held = await deletedPage(storedDocumentPath('first.md'));
    now += 1;
    const settled = await deletedPage(storedDocumentPath('second.md'));
    await unsettledObligation(held);

    await passUntilIdle();

    expect(await pageRows(held)).toBe(1);
    expect(await pageRows(settled)).toBe(0);
  });

  test('the plan re-checks the gate in the transaction that starts the job, so a page unsettled since it was picked gets no job', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'));
    await unsettledObligation(docId);

    const run = await cleanupDocument({
      db: fixture.db,
      archive: { deletePrefix: async () => ({ ok: true, deleted: 0, more: false }) },
      leaseKey: fixture.brainId,
      docId: parseDocId(docId),
      now: () => now,
      gate: LOCAL_ERASE_GATE.page,
    });

    expect(run).toEqual({ outcome: 'idle', reason: 'unsettled' });
    expect(await count('SELECT COUNT(*) AS n FROM doc_cleanup WHERE doc_id = $1', [docId])).toBe(0);
    expect(await pageRows(docId)).toBe(1);
  });

  test('a job started before the page became unsettled is resumed, not re-gated', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'));
    await run('INSERT INTO doc_cleanup (doc_id) VALUES ($1)', [docId]);
    await unsettledObligation(docId);

    await passUntilIdle();

    expect(await pageRows(docId)).toBe(0);
  });

  test('a page restored inside its window with an unsettled obligation left over is not erased after the window would have ended', async () => {
    await open();
    await createSealDoc(fixture, storedDocumentPath('plan.md'));
    const deleted = await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('plan.md'),
      attribution,
    });
    if (!deleted.ok || deleted.tombstone === undefined) throw new Error('delete failed');
    const docId = deleted.tombstone.scope === 'doc' ? deleted.tombstone.id : '';
    await settleProjection();
    await unsettledObligation(docId);
    now += CLOUD_TRASH_LIFETIME_MS - 1;
    await passUntilIdle();

    const restored = await fixture.registry.restoreDeleted({
      tombstone: deleted.tombstone,
      attribution,
    });

    expect(restored.ok).toBe(true);
    now += 10;
    await passUntilIdle();
    expect(
      await count('SELECT COUNT(*) AS n FROM docs WHERE doc_id = $1 AND deleted_at IS NULL', [
        docId,
      ]),
    ).toBe(1);
  });
});

describe('the local erase gate holds an attachment until the asset lane has processed its delete', () => {
  async function deletedAttachment(): Promise<string> {
    const created = await fixture.registry.createAsset({
      folder: 'pics',
      filename: 'map.png',
      ext: 'png',
      sha256: 'a1'.repeat(32),
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(now),
    });
    if (!created.ok) throw new Error('upload failed');
    const deleted = await fixture.registry.deleteAssetRecord({
      path: 'pics/map.png',
      attribution,
      permanent: true,
    });
    if (!deleted.ok) throw new Error('delete failed');
    return created.record.assetId;
  }

  async function assetRows(assetId: string): Promise<number> {
    return count('SELECT COUNT(*) AS n FROM assets WHERE asset_id = $1', [assetId]);
  }

  test('a custody row keeps the attachment, and it is erased once custody is released', async () => {
    await open();
    const assetId = await deletedAttachment();
    await run(
      `INSERT INTO asset_custody (workspace_id, asset_id, rel_path, rel_path_fold, sha256, byte_length, seq)
       VALUES ($1, $2, 'pics/map.png', 'pics/map.png', $3, 3, 1)`,
      [BINDING, assetId, 'a1'.repeat(32)],
    );

    await passUntilIdle();
    expect(await assetRows(assetId)).toBe(1);

    await run('DELETE FROM asset_custody WHERE asset_id = $1', [assetId]);
    await passUntilIdle();
    expect(await assetRows(assetId)).toBe(0);
  });

  test('the per-attachment hook runs in the erase transaction for each erased attachment', async () => {
    await open();
    const assetId = await deletedAttachment();
    const seen: string[] = [];

    await passUntilIdle({
      ...LOCAL_ERASE_GATE,
      asset: {
        ...LOCAL_ERASE_GATE.asset,
        onErased: (tx: BrainTransaction, erased: string) => {
          seen.push(erased);
          tx.query('SELECT 1');
        },
      },
    });

    expect(seen).toEqual([assetId]);
  });
});

describe('the local erase gate erases folders once childless', () => {
  test('a childless deleted folder is erased by the first local pass, with no wait on the file sync', async () => {
    await open();
    await createSealDoc(fixture, storedDocumentPath('docs/plan.md'));
    const deleted = await fixture.registry.delete({
      scope: 'subtree',
      path: 'docs',
      attribution,
      permanent: true,
    });
    if (!deleted.ok) throw new Error('delete failed');
    await settleProjection();
    const folders = () => count("SELECT COUNT(*) AS n FROM folders WHERE name = 'docs'", []);

    expect(await folders()).toBe(1);

    await passUntilIdle();

    expect(await folders()).toBe(0);
  });
});

const CLOUD_DUE_PAGE_SQL = `SELECT d.doc_id FROM docs d WHERE d.deleted_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM doc_cleanup job WHERE job.doc_id = d.doc_id) AND COALESCE(d.restorable_until, d.deleted_at) <= ?
       ORDER BY d.deleted_at, d.doc_id LIMIT 1`;

const CLOUD_DUE_ASSET_EXISTS_SQL = `SELECT 1 FROM assets a WHERE a.deleted_at IS NOT NULL AND COALESCE(a.restorable_until, a.deleted_at) <= ? LIMIT 1`;

const CLOUD_DUE_ASSETS_SQL = `SELECT a.asset_id, a.brain_id FROM assets a WHERE a.deleted_at IS NOT NULL AND COALESCE(a.restorable_until, a.deleted_at) <= ?
      ORDER BY a.deleted_at, a.asset_id LIMIT ?`;

const CLOUD_CHILDLESS_FOLDER_SQL = `f.deleted_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM folders WHERE parent_folder_id = f.folder_id)
  AND NOT EXISTS (SELECT 1 FROM docs WHERE parent_folder_id = f.folder_id)
  AND NOT EXISTS (SELECT 1 FROM assets WHERE parent_folder_id = f.folder_id)
  AND NOT EXISTS (SELECT 1 FROM symlinks WHERE parent_folder_id = f.folder_id AND deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM uploads WHERE parent_folder_id = f.folder_id AND NOT (state IN ('complete', 'discarded') AND abort_after IS NULL))`;

const CLOUD_DUE_FOLDER_EXISTS_SQL = `SELECT 1 FROM folders f WHERE ${CLOUD_CHILDLESS_FOLDER_SQL} AND COALESCE(f.restorable_until, f.deleted_at) <= ? LIMIT 1`;

const CLOUD_DUE_FOLDERS_SQL = `SELECT f.folder_id FROM folders f WHERE ${CLOUD_CHILDLESS_FOLDER_SQL} AND COALESCE(f.restorable_until, f.deleted_at) <= ?
        ORDER BY f.deleted_at, f.folder_id LIMIT ?`;

describe('a pass with no gate is the pass Cloud runs', () => {
  function recording(db: BrainDb, statements: string[]): BrainDb {
    return {
      ...db,
      transaction: (fn, options) =>
        db.transaction(
          (tx) =>
            fn({
              ...tx,
              query: (sql: string, params?: readonly unknown[]) => {
                statements.push(sql);
                return tx.query(sql, params);
              },
            } as BrainTransaction),
          options,
        ),
    } as BrainDb;
  }

  async function statementsOf(gate: EraseGate | undefined): Promise<string[]> {
    await open();
    const statements: string[] = [];
    await deletedPage(storedDocumentPath('plan.md'));
    now += 1;
    await deletedPage(storedDocumentPath('notes.md'));
    await createSealDoc(fixture, storedDocumentPath('docs/draft.md'));
    const folder = await fixture.registry.delete({
      scope: 'subtree',
      path: 'docs',
      attribution,
      permanent: true,
    });
    if (!folder.ok) throw new Error('delete docs failed');
    const asset = await fixture.registry.createAsset({
      folder: 'pics',
      filename: 'map.png',
      ext: 'png',
      sha256: 'a1'.repeat(32),
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(now),
    });
    if (!asset.ok) throw new Error('upload failed');
    const attachment = await fixture.registry.deleteAssetRecord({
      path: 'pics/map.png',
      attribution,
      permanent: true,
    });
    if (!attachment.ok) throw new Error('delete pics/map.png failed');
    await settleProjection();
    for (let round = 0; round < 10; round++)
      await runCleanupPass({
        db: recording(fixture.db, statements),
        archive: { deletePrefix: async () => ({ ok: true, deleted: 0, more: false }) },
        files: { deleteStoredFile: async () => ({ ok: true }) },
        brainId: fixture.brainId,
        leaseKey: fixture.brainId,
        now: () => now,
        ...(gate === undefined ? {} : { eraseGate: gate }),
      });
    fixture.close();
    return statements;
  }

  test('issues Cloud’s page, attachment and folder erase SQL byte for byte with no gate', async () => {
    const ungated = await statementsOf(undefined);
    await open();

    expect(ungated.some((sql) => sql.includes('local_projection'))).toBe(false);
    expect(ungated).toEqual(
      expect.arrayContaining([
        CLOUD_DUE_PAGE_SQL,
        CLOUD_DUE_ASSET_EXISTS_SQL,
        CLOUD_DUE_ASSETS_SQL,
        CLOUD_DUE_FOLDER_EXISTS_SQL,
        CLOUD_DUE_FOLDERS_SQL,
      ]),
    );
  });
});
