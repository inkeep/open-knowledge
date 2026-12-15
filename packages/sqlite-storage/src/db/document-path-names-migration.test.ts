import { expect, test } from 'vitest';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { openNodeSqliteDb } from './open.ts';

test('the document path upgrade carries catalog paths and local file notices across the old schema', async () => {
  const db = openNodeSqliteDb(':memory:');
  try {
    const step = migrations.findIndex(({ sql }) =>
      sql.some((statement) => statement.includes('DROP COLUMN `sort_path`')),
    );
    expect(step).toBeGreaterThan(0);
    await applyMigrationBundle(db, migrations.slice(0, step));
    await db.query("INSERT INTO brains (brain_id, name) VALUES ('b', 'Brain')");
    await db.query(`INSERT INTO docs (doc_id, brain_id, name, current_epoch)
      VALUES ('page', 'b', 'new.md.MDX', 'e'), ('text', 'b', 'notes.txt', 'e')`);
    await db.query(`INSERT INTO catalog_events
      (event_id, brain_id, doc_id, op, from_name, to_name, session, actor_timestamp)
      VALUES ('1', 'b', 'page', 'create', NULL, 'old.md', 's', 1),
             ('2', 'b', 'page', 'rename', 'old.md', 'new.md', 's', 2),
             ('3', 'b', 'text', 'delete', 'notes.txt', NULL, 's', 3)`);
    await db.query(`INSERT INTO removed_docs_journal (brain_id, doc_name, kind, added_at)
      VALUES ('b', 'old.md', 'deleted', 3)`);
    await db.query(`INSERT INTO notice (workspace_id, actor, reason, detail)
      VALUES ('w', 'local-file-sync', 'document-version-kept', '{"docName":"new.md","file":"new.md.MDX"}'),
             ('w', 'local-file-sync', 'document-not-utf8', '{"docName":"path","file":"path.md"}'),
             ('w', 'other', 'document-version-kept', '{"docName":"other","file":"other.md"}'),
             ('w', 'local-file-sync', 'other', '{"docName":"kept","file":"kept.md"}')`);
    await applyMigrationBundle(db, migrations);
    expect(
      (await db.query('SELECT from_name, to_name FROM catalog_events ORDER BY event_id')).rows,
    ).toEqual([
      { from_name: null, to_name: 'old.md.MDX' },
      { from_name: 'old.md.MDX', to_name: 'new.md.MDX' },
      { from_name: 'notes.txt', to_name: null },
    ]);
    expect((await db.query('SELECT * FROM removed_docs_journal')).rows).toEqual([]);
    const notices = await db.query<{ name: string }>(
      "SELECT json_extract(detail, '$.docName') AS name FROM notice ORDER BY id",
    );
    expect(notices.rows.map(({ name }) => name)).toEqual([
      'new.md.MDX',
      'path.md',
      'other',
      'kept',
    ]);
    expect(
      (await db.query("SELECT name FROM pragma_table_info('lg_doc') WHERE name = 'sort_path'"))
        .rows,
    ).toEqual([]);
  } finally {
    db.close();
  }
});
