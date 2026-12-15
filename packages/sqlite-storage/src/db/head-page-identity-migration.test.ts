import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('a new stored head has no declared title or icon', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);

  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  await db.query(
    "INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES ('page', 'p', 'notes.md', 'e')",
  );
  await db.query(
    "INSERT INTO doc_md_heads (doc_id, epoch, seq, total_bytes, chunk_count) VALUES ('page', 'e', 4, 10, 1)",
  );
  expect((await db.query('SELECT page_title, page_icon FROM doc_md_heads')).rows).toEqual([
    { page_title: null, page_icon: null },
  ]);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
  expect(
    (
      await db.query(
        "SELECT name FROM sqlite_master WHERE name IN ('doc_links', 'doc_md_heads_links_version')",
      )
    ).rows,
  ).toEqual([]);
});
