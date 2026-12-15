import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import type { BrainTransaction } from '../db/contract.ts';
import { dueFolderExists, eraseDueFolders } from './erase-folders.ts';
import { erasedItemRecorder } from './erased-items.ts';
import { createSealDoc, openSealFixture } from './seal.test-helper.ts';

test('finding and erasing an empty folder uses keyed lookups including foreign key checks', async () => {
  const fixture = await openSealFixture();
  onTestFinished(() => fixture.close());
  await fixture.db.transaction((tx) => {
    tx.query(
      "INSERT INTO folders(folder_id, brain_id, name, deleted_at) VALUES ('gone', ?, 'gone', 1)",
      [fixture.brainId],
    );
    const scans: string[] = [];
    const attribution: string[] = [];
    const measured: BrainTransaction = {
      ...tx,
      query<R>(sql: string, params?: readonly unknown[]) {
        const plan = tx.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params);
        for (const { detail } of plan.rows) {
          if (sql.startsWith('SELECT') && sql.includes('FROM catalog_events'))
            attribution.push(detail);
          if (
            /^SCAN (f|folders|docs|assets|symlinks|uploads|upload_parts|catalog_events)\b/.test(
              detail,
            )
          )
            scans.push(detail);
        }
        return tx.query<R>(sql, params);
      },
    };
    expect(dueFolderExists(measured, 1)).toBe(true);
    expect(eraseDueFolders(measured, 1, erasedItemRecorder(measured, 1))).toBe(1);
    expect(scans).toEqual([]);
    const folderOnly = expect.stringContaining(
      '(folder_id=? AND doc_id=? AND asset_id=? AND symlink_id=?)',
    );
    expect(attribution).toEqual([folderOnly, folderOnly]);
  });
});

test('a full pass erases children in order and leaves their parent for the next pass', async () => {
  const fixture = await openSealFixture();
  onTestFinished(() => fixture.close());
  await fixture.db.transaction((tx) => {
    tx.query(
      "INSERT INTO folders(folder_id, brain_id, name, deleted_at) VALUES ('parent', ?, 'parent', 1)",
      [fixture.brainId],
    );
    tx.query(
      `WITH RECURSIVE ids(n) AS (VALUES(200) UNION ALL SELECT n - 1 FROM ids WHERE n > 1)
       INSERT INTO folders(folder_id, brain_id, parent_folder_id, name, deleted_at)
       SELECT printf('child%03d', n), ?, 'parent', 'child' || n, 2 FROM ids`,
      [fixture.brainId],
    );
    const recorder = erasedItemRecorder(tx, 3);
    expect(eraseDueFolders(tx, 3, recorder)).toBe(200);
    expect(tx.query('SELECT folder_id FROM folders').rows).toEqual([{ folder_id: 'parent' }]);
    expect(eraseDueFolders(tx, 3, recorder)).toBe(1);
    expect(
      tx
        .query<{ item_id: string }>('SELECT item_id FROM erased_items ORDER BY record_id')
        .rows.map((row) => row.item_id),
    ).toEqual([
      ...Array.from({ length: 200 }, (_, i) => `child${String(i + 1).padStart(3, '0')}`),
      'parent',
    ]);
  });
});

test('live pages and links block erasure while historical page events keep their attribution', async () => {
  const fixture = await openSealFixture();
  onTestFinished(() => fixture.close());
  const { docId } = await createSealDoc(fixture, storedDocumentPath('kept/page.md'));
  await fixture.db.transaction((tx) => {
    tx.query("UPDATE folders SET deleted_at = 1 WHERE name = 'kept'");
    tx.query(
      "INSERT INTO folders(folder_id, brain_id, name, deleted_at) VALUES ('linked', ?, 'linked', 1), ('gone', ?, 'gone', 1)",
      [fixture.brainId, fixture.brainId],
    );
    tx.query(
      `INSERT INTO symlinks(symlink_id, brain_id, parent_folder_id, name, name_fold, target, target_kind)
       VALUES ('link', ?, 'linked', 'link', 'link', 'page.md', 'page')`,
      [fixture.brainId],
    );
    tx.query(
      `INSERT INTO catalog_events(event_id, brain_id, doc_id, folder_id, op, principal_id, actor_session_name, session, actor_timestamp)
       VALUES ('past', ?, ?, 'gone', 'rename', 'owner', 'writer', 'session', 1)`,
      [fixture.brainId, docId],
    );
    expect(eraseDueFolders(tx, 2, undefined)).toBe(1);
    expect(dueFolderExists(tx, 2)).toBe(false);
    expect(tx.query('SELECT name FROM folders ORDER BY name').rows).toEqual([
      { name: 'kept' },
      { name: 'linked' },
    ]);
    expect(
      tx.query(
        "SELECT doc_id, folder_id, principal_id, actor_session_name FROM catalog_events WHERE event_id = 'past'",
      ).rows,
    ).toEqual([
      { doc_id: docId, folder_id: null, principal_id: 'owner', actor_session_name: 'writer' },
    ]);
    expect(tx.query('PRAGMA foreign_key_check').rows).toEqual([]);
  });
});
