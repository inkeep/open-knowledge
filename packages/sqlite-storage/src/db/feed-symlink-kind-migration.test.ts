import { expect, onTestFinished, test } from 'vitest';
import { exerciseFeedAfterSymlinkKind } from './feed-symlink-kind-scenario.test-helper.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('the feed accepts symlinks, rejects unknown kinds and stamps catalog writes', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  await db.query("INSERT INTO brain_feed_state (id, feed_id) VALUES (1, 'feed-1')");
  const after = await exerciseFeedAfterSymlinkKind(db);
  expect(after.symlinkRows).toBe(1);
  expect(after.unknownKindRefusal).toMatch(/CHECK constraint failed: project_feed_kind/);
  expect(after.unknownBackfillKindRefusal).toMatch(
    /CHECK constraint failed: project_feed_state_backfill_kind/,
  );
  expect(after.stampedKinds).toEqual(['folder', 'doc', 'asset']);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
});
