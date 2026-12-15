import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../src/db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../src/db/open.ts';
import {
  appendShipped,
  databaseShape,
  LOCAL_SEARCH_REPAIRED_BASE_TAGS,
  localSearchConflicts,
  localSearchObjects,
  migrationOrderProblems,
  nonSchemaStatements,
  renamedBaseStatements,
  shapeDifferences,
  shippedBaseConflicts,
  shippedLocalSearchSql,
  shippedProblems,
} from './bundle-migrations.mjs';

const entry = (tag: string, when: number) => ({ tag, when });

test('migrations created one after another in journal order have no ordering problem', () => {
  expect(
    migrationOrderProblems([
      entry('0040_base', 100),
      entry('0041_next', 101),
      entry('0042_last', 102),
    ]),
  ).toEqual([]);
});

test('a migration created no later than the one before it is named, so a merge that lists a branch migration after a newer base one fails', () => {
  expect(
    migrationOrderProblems([
      entry('0040_base', 300),
      entry('0041_branch', 100),
      entry('0042_branch', 200),
      entry('0043_same', 200),
    ]),
  ).toEqual([
    '0041_branch was created at 100, not after 0040_base at 300',
    '0043_same was created at 200, not after 0042_branch at 200',
  ]);
});

const pin = (tag: string, when: number, hash = `${tag}-hash`) => ({ tag, hash, when });

describe('the shipped index migrations', () => {
  const shipped = {
    search: [pin('0000_search', 100), pin('0001_more', 200)],
    notes: [pin('0000_notes', 150)],
  };

  test('a journal that only adds later migrations after the shipped ones is accepted and appended', () => {
    const current = {
      search: [pin('0000_search', 100), pin('0001_more', 200), pin('0002_new', 300)],
      notes: [pin('0000_notes', 150)],
      extra: [pin('0000_extra', 50)],
    };
    expect(shippedProblems(shipped, current)).toEqual([]);
    expect(appendShipped(shipped, current)).toEqual(current);
  });

  test('an edited, re-dated, reordered or removed shipped migration is named', () => {
    expect(
      shippedProblems(shipped, {
        search: [pin('0001_more', 200), pin('0000_search', 100)],
        notes: [pin('0000_notes', 150, 'edited')],
      }),
    ).toEqual([
      'search position 0 holds 0001_more, but 0000_search shipped there',
      'search position 1 holds 0000_search, but 0001_more shipped there',
      'notes 0000_notes was edited after it shipped',
    ]);
    expect(
      shippedProblems(shipped, { search: [pin('0000_search', 100), pin('0001_more', 201)] }),
    ).toEqual([
      'search 0001_more was re-dated after it shipped',
      'notes 0000_notes shipped but is no longer in its journal',
    ]);
  });

  test('a new migration created no later than every shipped one of its role is named, because the migrator would skip it', () => {
    expect(
      shippedProblems(shipped, {
        search: [
          pin('0000_search', 100),
          pin('0001_more', 200),
          pin('0002_branch', 150),
          pin('0003_same', 200),
          pin('0004_later', 201),
        ],
        notes: [pin('0000_notes', 150), pin('0001_notes', 120)],
      }),
    ).toEqual([
      'search 0002_branch was created at 150, not after shipped 0001_more at 200',
      'search 0003_same was created at 200, not after shipped 0001_more at 200',
      'notes 0001_notes was created at 120, not after shipped 0000_notes at 150',
    ]);
  });

  test('appending keeps the shipped entries as they are', () => {
    expect(
      appendShipped(
        { search: [pin('0000_search', 100)] },
        { search: [pin('0000_search', 100, 'x')] },
      ),
    ).toEqual({ search: [pin('0000_search', 100)] });
  });
});

describe('index migrations are schema-only', () => {
  const reasons = (sql: string) => nonSchemaStatements(sql).map(({ reason }) => reason);

  test('schema statements and one literal seed row pass', () => {
    expect(
      reasons(`
        CREATE TABLE \`t\` (\`id\` integer PRIMARY KEY NOT NULL, \`note\` text DEFAULT 'a;b' NOT NULL);
        CREATE UNIQUE INDEX t_note ON t (note);
        CREATE VIRTUAL TABLE t_fts USING fts5(note, content='t', content_rowid='id');
        CREATE VIEW t_view AS SELECT id FROM t;
        ALTER TABLE t ADD COLUMN extra integer;
        DROP INDEX t_note;
        INSERT INTO t (id, note) VALUES (1, 'seed');
        INSERT OR IGNORE INTO t (id) VALUES (2);
      `),
    ).toEqual([]);
  });

  test('statements inside a trigger body are not top-level statements', () => {
    expect(
      reasons(`
        CREATE TRIGGER t_insert AFTER INSERT ON t WHEN new.id > 0 BEGIN
          INSERT INTO t_fts(t_fts, rowid, note) VALUES('delete', old.id, old.note);
          DELETE FROM other WHERE id = new.id;
          UPDATE other SET note = CASE WHEN new.note = 'end;' THEN 'x' ELSE 'y' END WHERE id = new.id;
          INSERT OR IGNORE INTO words(term) WITH RECURSIVE w(x) AS (SELECT 1) SELECT x FROM w;
        END;
        CREATE TEMP TRIGGER t_delete BEFORE DELETE ON t BEGIN SELECT 1; END
      `),
    ).toEqual([]);
  });

  test('data changes are flagged, each with its reason', () => {
    expect(
      nonSchemaStatements(`
        UPDATE t SET note = '';
        DELETE FROM t;
        WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x;
        INSERT INTO t (id) SELECT id FROM other;
        INSERT INTO t (id) VALUES (1), (2);
        INSERT INTO t (id) VALUES ((SELECT max(id) FROM other));
        INSERT OR REPLACE INTO t (id) VALUES (1);
        REPLACE INTO t (id) VALUES (1);
        INSERT INTO t (id) VALUES (1) ON CONFLICT DO NOTHING;
        INSERT INTO t_fts(t_fts) VALUES('rebuild');
        INSERT INTO "t_fts"("t_fts", rank) VALUES('rank', 'bm25(1)');
        CREATE TABLE copy AS SELECT * FROM t;
        PRAGMA foreign_keys=OFF;
      `),
    ).toEqual([
      { statement: "UPDATE t SET note = ''", reason: 'UPDATE is not a schema change' },
      { statement: 'DELETE FROM t', reason: 'DELETE is not a schema change' },
      {
        statement: 'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
        reason: 'WITH is not a schema change',
      },
      {
        statement: 'INSERT INTO t (id) SELECT id FROM other',
        reason: 'only INSERT ... VALUES of one literal row is schema',
      },
      { statement: 'INSERT INTO t (id) VALUES (1), (2)', reason: 'an INSERT may add only one row' },
      {
        statement: 'INSERT INTO t (id) VALUES ((SELECT max(id) FROM other))',
        reason: 'an INSERT row may not read other rows',
      },
      {
        statement: 'INSERT OR REPLACE INTO t (id) VALUES (1)',
        reason: 'INSERT OR REPLACE and its kin rewrite rows',
      },
      { statement: 'REPLACE INTO t (id) VALUES (1)', reason: 'REPLACE is not a schema change' },
      {
        statement: 'INSERT INTO t (id) VALUES (1) ON CONFLICT DO NOTHING',
        reason: 'an INSERT may not carry a clause after its row',
      },
      {
        statement: "INSERT INTO t_fts(t_fts) VALUES('rebuild')",
        reason: 'an FTS command insert rewrites the index',
      },
      {
        statement: `INSERT INTO "t_fts"("t_fts", rank) VALUES('rank', 'bm25(1)')`,
        reason: 'an FTS command insert rewrites the index',
      },
      {
        statement: 'CREATE TABLE copy AS SELECT * FROM t',
        reason: 'CREATE TABLE ... AS copies rows',
      },
      { statement: 'PRAGMA foreign_keys=OFF', reason: 'PRAGMA is not a schema change' },
    ]);
  });
});

describe('base migrations stay out of the local search overlay', () => {
  const overlay = shippedLocalSearchSql();
  const after = (sql: string, tag = '0062_next') =>
    localSearchConflicts([{ tag, sql: [sql] }], overlay);
  const repairAdvice =
    'add an overlay migration in drizzle-local/search that recreates the triggers and list this tag in LOCAL_SEARCH_REPAIRED_BASE_TAGS; the upgrade check in local-search-migrations.test.ts proves the repair';

  test('the guarded objects and trigger tables are read from the overlay folder', () => {
    const objects = localSearchObjects(overlay);
    expect([...objects.names].sort()).toEqual([
      'doc_md_chunks_search_delete',
      'doc_md_chunks_search_insert',
      'doc_md_chunks_search_update',
      'search_documents',
      'search_fts',
      'search_name_deletions',
      'search_name_deletions_doc',
      'search_names_delete',
      'search_names_insert',
      'search_names_update',
      'search_trigram',
    ]);
    expect([...objects.virtualTables].sort()).toEqual(['search_fts', 'search_trigram']);
    expect([...objects.triggerTables].sort()).toEqual(['doc_md_chunks', 'docs']);
  });

  test('a planted docs rebuild fires once, and dropping a table whose name only begins with docs does not', () => {
    expect(
      after(
        'CREATE TABLE `__new_docs` AS SELECT * FROM `docs`;--> statement-breakpoint\nDROP TABLE `docs`;--> statement-breakpoint\nALTER TABLE `__new_docs` RENAME TO `docs`;',
      ),
    ).toEqual([
      `0062_next drops docs, which carries local search triggers that a rebuild drops; ${repairAdvice}`,
    ]);
    expect(after('DROP TABLE IF EXISTS `docs_archive`;')).toEqual([]);
    expect(after('CREATE INDEX `docs_name` ON `docs` (`name`);')).toEqual([]);
  });

  test('a rename-then-drop of a trigger table fires on the rename, and adding a column to it does not', () => {
    expect(
      after(
        'ALTER TABLE `doc_md_chunks` RENAME TO `doc_md_chunks_old`;--> statement-breakpoint\nDROP TABLE `doc_md_chunks_old`;',
      ),
    ).toEqual([
      `0062_next alters doc_md_chunks, which carries local search triggers that a rebuild drops; ${repairAdvice}`,
    ]);
    expect(after('ALTER TABLE `doc_md_chunks` DROP COLUMN `overlap`;')).toEqual([
      `0062_next alters doc_md_chunks, which carries local search triggers that a rebuild drops; ${repairAdvice}`,
    ]);
    expect(after('ALTER TABLE `docs` ADD `color` text;')).toEqual([]);
    expect(after('ALTER TABLE `docs` ADD COLUMN `color` text;')).toEqual([]);
  });

  test('renaming a column of a trigger table keeps its triggers, so it does not fire', () => {
    expect(after('ALTER TABLE `docs` RENAME COLUMN `project_id` TO `brain_id`;')).toEqual([]);
    expect(after('ALTER TABLE `docs` RENAME `project_id` TO `brain_id`;')).toEqual([]);
  });

  test('a tag listed as repaired passes its trigger-table rebuild but still may not name an overlay object', () => {
    LOCAL_SEARCH_REPAIRED_BASE_TAGS.add('0061_repaired');
    try {
      expect(after('DROP TABLE `doc_md_chunks`;', '0061_repaired')).toEqual([]);
      expect(after('DROP TABLE `doc_md_chunks`;', '0061_other')).toHaveLength(1);
      expect(after('DROP TRIGGER IF EXISTS doc_md_chunks_search_update;', '0061_repaired')).toEqual(
        [
          '0061_repaired names doc_md_chunks_search_update, a local search object; put search schema in drizzle-local/search instead',
        ],
      );
    } finally {
      LOCAL_SEARCH_REPAIRED_BASE_TAGS.delete('0061_repaired');
    }
  });

  test('a planted statement naming an overlay object or an FTS shadow table fires once, and the search_jobs queue that stays in the base does not', () => {
    expect(after('CREATE INDEX `search_documents_title` ON `search_documents` (`title`);')).toEqual(
      [
        '0062_next names search_documents, a local search object; put search schema in drizzle-local/search instead',
      ],
    );
    expect(after('DROP TRIGGER IF EXISTS doc_md_chunks_search_update;')).toEqual([
      '0062_next names doc_md_chunks_search_update, a local search object; put search schema in drizzle-local/search instead',
    ]);
    expect(after('DROP TABLE `search_fts_data`;')).toEqual([
      '0062_next names search_fts_data, a local search object; put search schema in drizzle-local/search instead',
    ]);
    expect(after('ALTER TABLE `search_jobs` ADD `priority` integer DEFAULT 0 NOT NULL;')).toEqual(
      [],
    );
    expect(after('DROP TABLE IF EXISTS `search_jobs_archive`;')).toEqual([]);
  });

  test('the shipped base chain has no conflict with local search', () => {
    expect(shippedBaseConflicts()).toEqual([]);
  });
});

describe('new brain databases are compared on their schema, rows and header', () => {
  const opened: NodeBrainDb[] = [];
  let directory: string | undefined;

  afterEach(() => {
    for (const db of opened.splice(0)) db.close();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const newBrain = async (name: string) => {
    directory ??= mkdtempSync(join(tmpdir(), 'ok-checkpoint-compare-'));
    const db = openNodeSqliteDb(join(directory, name));
    opened.push(db);
    await applyLocalBrainMigrations(db);
    return db;
  };

  const rootRevision = async (db: NodeBrainDb) =>
    (
      await db.query<{ child_count: number; updated_at: number }>(
        "SELECT child_count, updated_at FROM directory_revisions WHERE parent_folder_key = '~root'",
      )
    ).rows[0];

  test('two new brains whose root differs only in the time it was stamped compare equal', async () => {
    const first = await newBrain('first.sqlite');
    const second = await newBrain('second.sqlite');
    await second.query(
      "UPDATE directory_revisions SET updated_at = updated_at + 60000 WHERE parent_folder_key = '~root'",
    );
    expect((await rootRevision(second))?.updated_at).not.toBe(
      (await rootRevision(first))?.updated_at,
    );
    expect(shapeDifferences(await databaseShape(first), await databaseShape(second))).toEqual([]);
  });

  test('a row value beside the stamped one is named', async () => {
    const first = await newBrain('first.sqlite');
    const second = await newBrain('second.sqlite');
    await second.query(
      "UPDATE directory_revisions SET child_count = 1 WHERE parent_folder_key = '~root'",
    );
    const differences = shapeDifferences(await databaseShape(first), await databaseShape(second));
    expect(differences).toHaveLength(1);
    expect(differences[0]).toMatch(
      /^rows of directory_revisions: .*"child_count":0.*"child_count":1/,
    );
  });

  test('a schema object one brain lacks is named', async () => {
    const first = await newBrain('first.sqlite');
    const second = await newBrain('second.sqlite');
    await second.query('CREATE INDEX extra_docs_name ON docs (name)');
    const differences = shapeDifferences(await databaseShape(first), await databaseShape(second));
    expect(differences).toHaveLength(1);
    expect(differences[0]).toMatch(
      /^schema object \d+: expected undefined, built .*extra_docs_name/,
    );
  });

  test('a header value a migration could set is named', async () => {
    const first = await newBrain('first.sqlite');
    const second = await newBrain('second.sqlite');
    await second.query('PRAGMA user_version = 7');
    expect(shapeDifferences(await databaseShape(first), await databaseShape(second))).toEqual([
      'user_version: expected 0, built 7',
    ]);
  });
});

describe('overlay statements renamed for the renamed base schema', () => {
  const entries = [entry('0000_overlay', 100), entry('0001_overlay', 200)];
  const migration = (sql: string[]) => ({ sql, hash: `hash-${sql.length}`, folderMillis: 100 });
  const rename = {
    tag: '0000_overlay',
    statement: 'UPDATE projects SET search_initialized=0;',
    applied: 'UPDATE brains SET search_initialized=0;',
  };

  test('the listed statement is applied under the new name and every other statement and the hash stay as shipped', () => {
    const shipped = [
      migration(['CREATE TABLE `t` (`a` text);', '\nUPDATE projects SET search_initialized=0;\n']),
      migration(['SELECT 1;']),
    ];

    const applied = renamedBaseStatements(entries, shipped, [rename]);

    expect(applied).toEqual([
      {
        ...shipped[0],
        sql: ['CREATE TABLE `t` (`a` text);', '\nUPDATE brains SET search_initialized=0;\n'],
      },
      shipped[1],
    ]);
    expect(shipped[0]?.sql[1]).toBe('\nUPDATE projects SET search_initialized=0;\n');
  });

  test('a listed statement the migration no longer carries, or carries twice, is refused', () => {
    expect(() =>
      renamedBaseStatements(entries, [migration(['SELECT 1;']), migration([])], [rename]),
    ).toThrow(/0000_overlay has no single statement/);
    expect(() =>
      renamedBaseStatements(
        entries,
        [migration([rename.statement, rename.statement]), migration([])],
        [rename],
      ),
    ).toThrow(/0000_overlay has no single statement/);
  });
});
