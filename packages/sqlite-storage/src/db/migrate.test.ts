import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const SHIPPED_MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDb(): NodeBrainDb {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-migrate-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'store.sqlite'));
  handles.push(db);
  return db;
}

function stageFailingMigrationSet(): string {
  const into = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-migrate-staged-')));
  dirs.push(into);
  cpSync(SHIPPED_MIGRATIONS, into, { recursive: true });

  const tag = '9999_deliberately_broken';
  writeFileSync(join(into, `${tag}.sql`), 'CREATE TABLE `docs` (`x` integer);');

  const journalPath = join(into, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf-8')) as {
    entries: Array<{
      idx: number;
      version: string;
      when: number;
      tag: string;
      breakpoints: boolean;
    }>;
  };
  const last = journal.entries.at(-1);
  if (!last) throw new Error('the shipped journal is empty; this fixture assumes a baseline');
  journal.entries.push({
    idx: last.idx + 1,
    version: last.version,
    when: last.when + 1,
    tag,
    breakpoints: true,
  });
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return into;
}

interface StagedStep {
  readonly tag: string;
  readonly sql: string;
}

function stageMigrationSet(steps: readonly StagedStep[]): string {
  const into = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-migrate-fixture-')));
  dirs.push(into);
  mkdirSync(join(into, 'meta'), { recursive: true });
  for (const step of steps) writeFileSync(join(into, `${step.tag}.sql`), step.sql);
  writeFileSync(
    join(into, 'meta', '_journal.json'),
    JSON.stringify(
      {
        version: '7',
        dialect: 'sqlite',
        entries: steps.map((step, idx) => ({
          idx,
          version: '6',
          when: 1_700_000_000_000 + idx,
          tag: step.tag,
          breakpoints: true,
        })),
      },
      null,
      2,
    ),
  );
  return into;
}

const PARENT_CHILD_BASELINE: StagedStep = {
  tag: '0000_parent_child',
  sql: [
    'CREATE TABLE `parent` (`id` text PRIMARY KEY NOT NULL, `label` text);',
    'CREATE TABLE `child` (`id` text PRIMARY KEY NOT NULL, `parent_id` text NOT NULL REFERENCES `parent`(`id`));',
  ].join('\n--> statement-breakpoint\n'),
};

const PARENT_REBUILD: StagedStep = {
  tag: '0001_rebuild_parent',
  sql: [
    'PRAGMA foreign_keys=OFF;',
    'CREATE TABLE `__new_parent` (`id` text PRIMARY KEY NOT NULL, `label` text NOT NULL);',
    "INSERT INTO `__new_parent`(`id`, `label`) SELECT `id`, coalesce(`label`, '') FROM `parent`;",
    'DROP TABLE `parent`;',
    'ALTER TABLE `__new_parent` RENAME TO `parent`;',
    'PRAGMA foreign_keys=ON;',
  ].join('\n--> statement-breakpoint\n'),
};

async function tableNames(db: NodeBrainDb): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  );
  return rows.map((row) => row.name);
}

describe('applyLocalBrainMigrations', () => {
  test('brings an empty file up to the shipped schema', async () => {
    const db = freshDb();
    expect(await tableNames(db)).not.toContain('docs');

    await applyLocalBrainMigrations(db);

    const tables = await tableNames(db);
    expect(tables).toContain('docs');
    expect(tables).toContain('doc_updates');
    expect(tables).toContain('brain_settings');
    expect(tables).toContain('comment_threads');
    expect(tables).toContain('comment_messages');
    expect(tables).toContain('__drizzle_migrations');
    expect(tables).not.toContain('comment_ai_dispatches');
    expect(tables).not.toContain('comment_anchors');
  });

  test('is a no-op the second time, against the same handle and a fresh one', async () => {
    const db = freshDb();
    await applyLocalBrainMigrations(db);
    const applied = await db.query<{ n: number }>('SELECT count(*) AS n FROM __drizzle_migrations');

    await applyLocalBrainMigrations(db);
    const peer = openNodeSqliteDb(db.file);
    handles.push(peer);
    await applyLocalBrainMigrations(peer);

    const after = await db.query<{ n: number }>('SELECT count(*) AS n FROM __drizzle_migrations');
    expect(after.rows[0]?.n).toBe(applied.rows[0]?.n);
  });

  test('two migrators racing one file leave exactly one row per migration', async () => {
    const first = freshDb();
    const second = openNodeSqliteDb(first.file);
    handles.push(second);

    await Promise.all([applyLocalBrainMigrations(first), applyLocalBrainMigrations(second)]);

    const applied = await first.query<{ n: number }>(
      'SELECT count(*) AS n FROM __drizzle_migrations',
    );
    const distinct = await first.query<{ n: number }>(
      'SELECT count(DISTINCT hash) AS n FROM __drizzle_migrations',
    );
    expect(applied.rows[0]?.n).toBe(distinct.rows[0]?.n);
    expect(await tableNames(first)).toContain('docs');
  });

  test('a peer holding BEGIN IMMEDIATE makes the migrator wait, and it lands once the peer lets go', async () => {
    const db = freshDb();
    const peer = openNodeSqliteDb(db.file);
    handles.push(peer);

    const observer = openNodeSqliteDb(db.file);
    handles.push(observer);

    const held = await peer.connect();
    await peer.beginImmediate(held);

    let settled = false;
    const migrating = applyLocalBrainMigrations(db).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settled).toBe(false);
    expect(await tableNames(observer)).not.toContain('docs');

    await held.query('ROLLBACK');
    held.release();

    await migrating;
    expect(await tableNames(observer)).toContain('docs');
  });

  test('a table-rebuild migration lands on a database that already holds referencing rows', async () => {
    const db = freshDb();
    const baseline = stageMigrationSet([PARENT_CHILD_BASELINE]);
    await applyLocalBrainMigrations(db, { baseMigrationsFolder: baseline });

    await db.query("INSERT INTO parent (id, label) VALUES ('p', 'first')");
    await db.query("INSERT INTO child (id, parent_id) VALUES ('c', 'p')");

    const rebuilt = stageMigrationSet([PARENT_CHILD_BASELINE, PARENT_REBUILD]);
    await applyLocalBrainMigrations(db, { baseMigrationsFolder: rebuilt });

    const parents = await db.query<{ id: string; label: string }>('SELECT * FROM parent');
    expect(parents.rows).toEqual([{ id: 'p', label: 'first' }]);
    const orphans = await db.query('PRAGMA foreign_key_check');
    expect(orphans.rows).toEqual([]);
    const enforcement = await db.query<{ foreign_keys: number }>('PRAGMA foreign_keys');
    expect(enforcement.rows[0]?.foreign_keys).toBe(1);
  });

  test('a run that fails partway leaves nothing behind, not a half-applied schema', async () => {
    const db = freshDb();
    await expect(
      applyLocalBrainMigrations(db, { baseMigrationsFolder: stageFailingMigrationSet() }),
    ).rejects.toThrow(/table .?docs.? already exists/);

    const tables = await tableNames(db);
    expect(tables).not.toContain('docs');
    expect(tables).not.toContain('nope');

    await applyLocalBrainMigrations(db);
    expect(await tableNames(db)).toContain('docs');
  });
});
