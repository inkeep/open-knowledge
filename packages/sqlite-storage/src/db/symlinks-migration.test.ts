import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';
import { exerciseSymlinksAfterMigration } from './symlinks-scenario.test-helper.ts';

test('a new brain links catalog events to symlinks and enforces sibling and target constraints', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  await db.query(
    "INSERT INTO folders (folder_id, brain_id, name, name_fold) VALUES ('folder-a', 'p', 'skills', 'skills')",
  );
  await db.query(
    "INSERT INTO catalog_events (event_id, brain_id, folder_id, op, to_name, session, actor_timestamp) VALUES ('event-a', 'p', 'folder-a', 'create', 'skills', 's', 1)",
  );
  const after = await exerciseSymlinksAfterMigration(db);
  expect(after.linkedEventSymlinkIds).toEqual([null, 'link-a']);
  expect(after.duplicateSiblingRefusal).toMatch(/UNIQUE constraint failed/);
  expect(after.unknownKindRefusal).toMatch(/CHECK constraint failed: symlinks_target_kind/);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
});
