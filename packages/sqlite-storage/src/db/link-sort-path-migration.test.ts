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

test('a page’s sort path follows its extension once the catalog syncs, and its link name', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-link-sort-path-sync-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'project.sqlite'));
  try {
    await applyMigrationBundle(db, migrations);
    await db.query("INSERT INTO brains (brain_id, name) VALUES ('b', 'Brain')");
    await db.query(
      "INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES ('note', 'b', 'note.md', 'e')",
    );
    const sortPath = async () =>
      (await db.query<{ sort_path: string }>("SELECT sort_path FROM lg_doc WHERE doc_id = 'note'"))
        .rows[0]?.sort_path;

    await db.transaction((tx) => syncLinkCatalog(tx, ['note']));
    expect(await sortPath()).toBe('note.md');
    await db.query("UPDATE docs SET name = 'note.mdx' WHERE doc_id = 'note'");
    await db.transaction((tx) => syncLinkCatalog(tx, ['note']));
    expect(await sortPath()).toBe('note.mdx');
    await db.query("UPDATE lg_doc SET name = 'guides/note' WHERE doc_id = 'note'");
    expect(await sortPath()).toBe('guides/note.mdx');
  } finally {
    db.close();
  }
});
