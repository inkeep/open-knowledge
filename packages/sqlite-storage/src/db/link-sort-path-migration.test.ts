import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { syncLinkCatalog } from '../link-tables/catalog.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { openNodeSqliteDb } from './open.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('the link catalog uses the stored path after a page changes extension', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-link-sort-path-sync-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'project.sqlite'));
  try {
    await applyMigrationBundle(db, migrations);
    await db.query("INSERT INTO brains (brain_id, name) VALUES ('b', 'Brain')");
    await db.query(
      "INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES ('note', 'b', 'note.md', 'e')",
    );
    const catalogPath = async () =>
      (await db.query<{ name: string }>("SELECT name FROM lg_doc WHERE doc_id = 'note'")).rows[0]
        ?.name;

    await db.transaction((tx) => syncLinkCatalog(tx, ['note']));
    expect(await catalogPath()).toBe('note.md');
    await db.query("UPDATE docs SET name = 'note.mdx' WHERE doc_id = 'note'");
    await db.transaction((tx) => syncLinkCatalog(tx, ['note']));
    expect(await catalogPath()).toBe('note.mdx');
  } finally {
    db.close();
  }
});

test('the path migration follows page IDs and preserves unresolved or colliding asset work', async () => {
  const db = openNodeSqliteDb(':memory:');
  try {
    const step = migrations.findIndex(({ sql }) =>
      sql.some((statement) => statement.includes('DROP COLUMN `sort_path`')),
    );
    expect(step).toBeGreaterThan(0);
    await applyMigrationBundle(db, migrations.slice(0, step));
    await db.query(`INSERT INTO doc_mapping (workspace_id, doc_id, rel_path, seq)
      VALUES ('w', 'a', 'one.MDX', 1), ('w', 'b', 'two.md', 1), ('w', 'c', 'two.mdx', 1),
             ('w', 'd', 'three.md', 1), ('w', 'e', 'three.md.md', 1),
             ('other', 'c', 'four.md', 1), ('w', 'f', 'five.md', 1)`);
    for (const [created, name, id] of [
      [1, 'one', null],
      [2, 'two', null],
      [3, 'three.md', null],
      [4, 'four', null],
      [5, 'previous', 'c'],
      [6, 'three', 'e'],
      [7, 'five.md', null],
      [8, 'five', null],
      [9, 'missing.md', 'unknown-id'],
    ]) {
      await db.query(
        `INSERT INTO asset_link (workspace_id, rel_path_fold, rel_path, doc_name, page_id, created_at,
          local_fold, local_path, sha256, fix_to, fix_trigger)
        VALUES ('w', 'a.png', 'a.png', ?, ?, ?, 'a.png', 'a.png', 'sha', 'next.png', 'naming')`,
        [name, id, created],
      );
    }
    const assetCopiesDrop = migrations.findIndex(({ sql }) =>
      sql.some((statement) => statement.includes('DROP TABLE `asset_link`')),
    );
    expect(assetCopiesDrop).toBeGreaterThan(step);
    await applyMigrationBundle(db, migrations.slice(0, assetCopiesDrop));
    const links = await db.query<{ doc_name: string; fix_to: string }>(
      'SELECT doc_name, fix_to FROM asset_link ORDER BY created_at',
    );
    expect(links.rows.map((row) => row.doc_name)).toEqual([
      'one.MDX',
      '//unresolved/two',
      '//unresolved/three.md',
      '//unresolved/four',
      'two.mdx',
      'three.md.md',
      'five.md',
      '//unresolved/five',
      '//unresolved/missing.md',
    ]);
    expect(links.rows.every((row) => row.fix_to === 'next.png')).toBe(true);
  } finally {
    db.close();
  }
});
