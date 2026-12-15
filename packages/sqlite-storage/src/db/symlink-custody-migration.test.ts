import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('link custody preserves the link target and full inode precision alongside document mappings', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query(
    "INSERT INTO doc_mapping (workspace_id, doc_id, rel_path, seq) VALUES ('binding:1:1', 'doc-1', 'a.md', 7)",
  );
  expect(
    (await db.query('SELECT workspace_id, doc_id, rel_path, seq FROM doc_mapping')).rows,
  ).toEqual([{ workspace_id: 'binding:1:1', doc_id: 'doc-1', rel_path: 'a.md', seq: 7 }]);
  await db.query(
    `INSERT INTO symlink_custody (workspace_id, rel_path_fold, rel_path, target, disk_target, disk_form, disk_type, inode, seq)
     VALUES ('binding:1:1', '.claude/skills', '.claude/skills', '../.agents/skills', '../.agents/skills', 'symlink', 'dir', '9007199254740993', 2)`,
  );
  expect(
    (
      await db.query(
        'SELECT rel_path, target, disk_form, disk_type, CAST(inode AS TEXT) AS inode FROM symlink_custody',
      )
    ).rows,
  ).toEqual([
    {
      rel_path: '.claude/skills',
      target: '../.agents/skills',
      disk_form: 'symlink',
      disk_type: 'dir',
      inode: '9007199254740993',
    },
  ]);
});
