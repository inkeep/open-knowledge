import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import {
  applyMigrationBundle,
  applyMigrationSet,
  type BrainMigration,
  type MigrationSet,
} from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';
import { preSquashLedger } from './pre-squash-ledger.ts';

const JOURNAL = fileURLToPath(new URL('../../drizzle/meta/_journal.json', import.meta.url));
const handles: NodeBrainDb[] = [];
const first: BrainMigration = {
  folderMillis: 100,
  hash: 'first',
  sql: ['CREATE TABLE content (body TEXT NOT NULL)'],
};
const second: BrainMigration = {
  folderMillis: 200,
  hash: 'second',
  sql: ['ALTER TABLE content ADD COLUMN revision INTEGER NOT NULL DEFAULT 1'],
};

function database(): NodeBrainDb {
  const db = openNodeSqliteDb(':memory:');
  handles.push(db);
  return db;
}

afterEach(() => {
  for (const db of handles.splice(0)) db.close();
});

describe('the migration journal', () => {
  test('numbers every migration by its position and stamps each one later than the one before it', () => {
    const { entries } = JSON.parse(readFileSync(JOURNAL, 'utf-8')) as {
      entries: { readonly idx: number; readonly when: number; readonly tag: string }[];
    };
    const misplaced = entries.flatMap((entry, position) => {
      const previous = entries[position - 1];
      return [
        ...(entry.idx === position && Number(/^(\d+)_/.exec(entry.tag)?.[1]) === position
          ? []
          : [`${entry.tag} is not numbered ${position}`]),
        ...(previous === undefined || entry.when > previous.when
          ? []
          : [
              `${entry.tag} is stamped no later than ${previous.tag}; re-create it in packages/sqlite-storage with pnpm exec drizzle-kit generate --custom, carry its SQL over, then pnpm db:bundle`,
            ]),
      ];
    });

    expect(misplaced).toEqual([]);
  });

  test('identifies pre-squash histories as distinct from the current baseline', () => {
    expect(migrations[0]?.folderMillis).toBeGreaterThan(
      preSquashLedger[preSquashLedger.length - 1][0],
    );
  });
});

describe('a second migration set with its own ledger', () => {
  const overlay: MigrationSet = {
    ledger: '__local_search_migrations',
    migrations: [
      {
        folderMillis: 150,
        hash: 'overlay-first',
        sql: ['CREATE TABLE content_index (body TEXT NOT NULL)'],
      },
    ],
  };

  async function ledgers(db: NodeBrainDb) {
    const rows = async (ledger: string) =>
      (await db.query<{ hash: string }>(`SELECT hash FROM ${ledger} ORDER BY created_at`)).rows.map(
        (row) => row.hash,
      );
    return {
      base: await rows('__drizzle_migrations'),
      overlay: await rows('__local_search_migrations'),
    };
  }

  test('records each set in its own ledger and leaves the other untouched', async () => {
    const db = database();
    await applyMigrationBundle(db, [first, second]);
    await applyMigrationSet(db, overlay);
    await applyMigrationSet(db, overlay);
    await applyMigrationBundle(db, [first, second]);

    expect(await ledgers(db)).toEqual({
      base: ['first', 'second'],
      overlay: ['overlay-first'],
    });
    expect(
      (
        await db.query<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('content','content_index') ORDER BY name",
        )
      ).rows,
    ).toEqual([{ name: 'content' }, { name: 'content_index' }]);
  });

  test('an unknown row in the overlay ledger refuses only the overlay', async () => {
    const db = database();
    await applyMigrationBundle(db, [first, second]);
    await applyMigrationSet(db, overlay);
    await db.query('INSERT INTO __local_search_migrations(hash, created_at) VALUES(?, ?)', [
      'from-a-newer-app',
      151,
    ]);

    await expect(applyMigrationSet(db, overlay)).rejects.toThrow('Unsupported migration history');
    await applyMigrationBundle(db, [
      first,
      second,
      { folderMillis: 300, hash: 'third', sql: ['CREATE TABLE later (id INTEGER)'] },
    ]);
    expect((await ledgers(db)).base).toEqual(['first', 'second', 'third']);
  });
});

describe('migration compatibility', () => {
  test('refuses an applied withdrawn recovery ledger without rewriting it or retained custody', async () => {
    const db = database();
    await applyMigrationBundle(db, migrations);
    await db.query(
      'INSERT INTO recovery_version (workspace_id, doc_id, rel_path, content_hash, bytes, reason, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['workspace', 'document', 'note.md', 'retained', new Uint8Array([0, 1, 255]), 'saved', 1000],
    );
    await db.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)', [
      '8c23d1a0424a4e5e2a718d152379e05c8a4cb075f7ad5f4811ca324e7d276f16',
      1792613696778,
    ]);
    const ledger = await db.query('SELECT * FROM __drizzle_migrations ORDER BY created_at');
    const custody = await db.query('SELECT * FROM recovery_version');

    await expect(applyMigrationBundle(db, migrations)).rejects.toThrow(
      'Unsupported migration history',
    );
    expect((await db.query('SELECT * FROM __drizzle_migrations ORDER BY created_at')).rows).toEqual(
      ledger.rows,
    );
    expect((await db.query('SELECT * FROM recovery_version')).rows).toEqual(custody.rows);
    expect(db.inTransaction).toBe(false);
  });

  test('refuses an older bundle without altering existing data', async () => {
    const db = database();
    await applyMigrationBundle(db, [first, second]);
    await db.query('INSERT INTO content (body) VALUES (?)', ['retained']);

    await expect(applyMigrationBundle(db, [first])).rejects.toThrow(
      'Unsupported migration history',
    );
    expect((await db.query('SELECT body, revision FROM content')).rows).toEqual([
      { body: 'retained', revision: 1 },
    ]);
    expect(db.inTransaction).toBe(false);
  });

  test('refuses a same-timestamp migration with different contents', async () => {
    const db = database();
    await applyMigrationBundle(db, [first]);
    await expect(
      applyMigrationBundle(db, [{ ...first, hash: 'different' }, second]),
    ).rejects.toThrow('Unsupported migration history');
    expect(
      (await db.query<{ name: string }>('PRAGMA table_info(content)')).rows.map((row) => row.name),
    ).toEqual(['body']);
  });

  test('refuses a history with a missing predecessor', async () => {
    const db = database();
    await applyMigrationBundle(db, [first, second]);
    await db.query('DELETE FROM __drizzle_migrations WHERE created_at = ?', [first.folderMillis]);
    await expect(applyMigrationBundle(db, [first, second])).rejects.toThrow(
      'Unsupported migration history',
    );
  });

  test('upgrades a recognized prefix and reopening is idempotent', async () => {
    const db = database();
    await applyMigrationBundle(db, [first]);
    await applyMigrationBundle(db, [first, second]);
    await applyMigrationBundle(db, [first, second]);
    expect(
      (await db.query('SELECT hash FROM __drizzle_migrations ORDER BY created_at')).rows,
    ).toEqual([{ hash: 'first' }, { hash: 'second' }]);
  });
});
