import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('documents default to non-executable', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);

  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  await db.query(`INSERT INTO docs (doc_id, brain_id, name, current_epoch, deleted_at) VALUES
    ('page', 'p', 'notes.md', 'e', NULL), ('script', 'p', 'run.sh', 'e', NULL), ('deleted', 'p', 'old.md', 'e', 7)`);
  expect((await db.query('SELECT name, executable FROM docs ORDER BY name')).rows).toEqual([
    { name: 'notes.md', executable: 0 },
    { name: 'old.md', executable: 0 },
    { name: 'run.sh', executable: 0 },
  ]);
});
