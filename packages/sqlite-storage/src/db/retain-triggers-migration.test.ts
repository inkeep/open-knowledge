import { randomUUID } from 'node:crypto';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test } from 'vitest';
import { runCleanupPass } from '../doclog/cleanup-pass.ts';
import { erasedPage, leftoversNaming } from '../doclog/erase-leftovers.test-helper.ts';
import { appendEdit, createSealDoc, openSealFixture } from '../doclog/seal.test-helper.ts';
import { eraseLocalPageTraces } from '../local-projection/erase-step.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const T0 = 1_800_000_000_000;
const attribution = { actor: 'tester', session: 'erase', summary: undefined };

const open: { close(): void }[] = [];

afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

async function bind(db: NodeBrainDb, brainId: string): Promise<void> {
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?) ON CONFLICT DO NOTHING', [
      brainId,
      'Brain',
    ]);
    tx.query(
      `INSERT INTO local_projection_bindings
        (binding_id, brain_id, generation, binding_epoch, state, root_path)
        VALUES (?, ?, 'generation-1', 1, 'active', '/brain')`,
      [randomUUID(), brainId],
    );
  });
}

async function hardDeletes(db: NodeBrainDb, brainId: string): Promise<void> {
  await db.transaction((tx) => {
    tx.query('INSERT INTO folders (folder_id, brain_id, name) VALUES (?, ?, ?)', [
      'folder-1',
      brainId,
      'trip',
    ]);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      'doc-1',
      brainId,
      'plan.md',
      'epoch-1',
    ]);
  });
  await db.query("DELETE FROM docs WHERE doc_id = 'doc-1'");
  await db.query("DELETE FROM folders WHERE folder_id = 'folder-1'");
}

describe('deletion with local projection bindings', () => {
  test('a bound brain hard-deletes pages and folders', async () => {
    const db = openNodeSqliteDb(':memory:');
    open.push(db);
    await applyMigrationBundle(db, migrations);
    await bind(db, 'brain-1');

    await hardDeletes(db, 'brain-1');
    expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([]);
    expect((await db.query('SELECT folder_id FROM folders')).rows).toEqual([]);
  });

  test('the eraser with the local step leaves no trace of a due page or a due folder on a bound brain', async () => {
    let now = T0;
    const fixture = await openSealFixture({
      now: () => now,
      deletedDocCleanup: true,
      trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
    });
    open.push(fixture);
    await bind(fixture.db, fixture.brainId);
    const doc = await createSealDoc(fixture, storedDocumentPath('plan.md'));
    await appendEdit(fixture, doc, (source) => source.getText('source').insert(0, 'plan text'));
    await createSealDoc(fixture, storedDocumentPath('trip/notes.md'));
    const folderId = (
      await fixture.db.query<{ folder_id: string }>(
        "SELECT folder_id FROM folders WHERE name = 'trip'",
      )
    ).rows[0]?.folder_id;
    if (folderId === undefined) throw new Error('no trip folder');
    const page = await erasedPage(fixture.db, doc.docId);
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('plan.md'),
      attribution,
    });
    await fixture.registry.delete({ scope: 'subtree', path: 'trip', attribution });
    now += CLOUD_TRASH_LIFETIME_MS;

    for (let round = 0; round < 20; round++) {
      const pass = await runCleanupPass({
        db: fixture.db,
        archive: fixture.archive,
        files: { deleteStoredFile: async () => ({ ok: true }) },
        brainId: fixture.brainId,
        leaseKey: fixture.brainId,
        now: () => now,
        eraseGate: {
          page: { settledSql: '1', onErased: eraseLocalPageTraces },
          asset: { settledSql: '1', onErased: () => undefined },
        },
      });
      if (pass.run.outcome === 'idle') break;
      expect(['ran', 'entries']).toContain(pass.run.outcome);
    }

    expect(await leftoversNaming(fixture.db, page)).toEqual({});
    expect(await leftoversNaming(fixture.db, { kind: 'folder', id: folderId })).toEqual({});
  });
});
