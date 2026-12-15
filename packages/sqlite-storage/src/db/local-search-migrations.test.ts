import { SearchIndexBuildingError } from '@inkeep/openknowledge-core/public-api/search-refused';
import { afterEach, expect, test } from 'vitest';
import { writeHeadMirrorTransaction } from '../persistence/head-mirror.ts';
import { SearchProjection } from '../search-projection.ts';
import { indexSearchMigrations } from './index-search-migrations.generated.ts';
import { localSearchMigrations } from './local-search-migrations.generated.ts';
import {
  overlayObjects,
  overlaySurvivesBaseUpgrades,
  schemaObjects,
  shippedLocalSearchMigrations,
  storeHeadAtShippedPosition,
} from './local-search-upgrade.test-helper.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const db of handles.splice(0)) db.close();
});

function database(): NodeBrainDb {
  const db = openNodeSqliteDb(':memory:', { now: () => 1_800_000_000_000 });
  handles.push(db);
  return db;
}

async function objects(db: NodeBrainDb, filter: string): Promise<string[]> {
  return (
    await db.query<{ name: string }>(
      `SELECT type||':'||name AS name FROM sqlite_master WHERE ${filter} ORDER BY type, name`,
    )
  ).rows.map((row) => row.name);
}

const SEARCH_OBJECTS = `(name LIKE 'search_%' OR name LIKE 'doc_md_chunks_search_%')
  AND name NOT LIKE 'search_fts_%' AND name NOT LIKE 'search_trigram_%'`;

async function hits(db: NodeBrainDb, table: 'search_fts' | 'search_trigram', match: string) {
  return (await db.query(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`, [match])).rowCount;
}

async function nameKeys(db: NodeBrainDb, docId: string): Promise<string[]> {
  return (
    await db.query<{ term: string }>(
      'SELECT DISTINCT term FROM search_name_deletions WHERE doc_id=? ORDER BY term',
      [docId],
    )
  ).rows.map((row) => row.term);
}

async function seedBrainWithoutLocalSearch(db: NodeBrainDb): Promise<void> {
  await applyMigrationBundle(db, migrations);
  await db.transaction((tx) => {
    tx.query("INSERT INTO brains(brain_id,name,search_initialized) VALUES('p','Project',1)");
    tx.query("INSERT INTO folders(folder_id,brain_id,name) VALUES('f','p','notes')");
    for (const [id, name, body] of [
      [
        'd1',
        'observability.md',
        '# Observability guide\n\nThe serviceability dashboards read traces.\n',
      ],
      ['d2', 'quantum.md', '# Quantum notes\n\n量子纠缠の測定。\n'],
    ]) {
      tx.query(
        "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,'p','f',?,'e')",
        [id, name],
      );
      tx.query(
        "INSERT INTO doc_log_state(doc_id,epoch,head_seq,archived_through) VALUES(?,'e',1,1)",
        [id],
      );
      storeHeadAtShippedPosition(tx, { docId: id, epoch: 'e', seq: 1, mdText: body });
    }
  });
}

const SHIPPED_OVERLAY_LEDGER = [
  {
    hash: 'a4d47a991e4d9fe7ba5e04a30a4179997cad145578507828ee6790e591f03137',
    folderMillis: 1792620544114,
  },
  {
    hash: '50486cb7594a6f4f0dae47acc764286d253cd6f2613e2e8dc5f363fe658c2dc3',
    folderMillis: 1796933390413,
  },
];

test.each([
  ['the overlay migration files', shippedLocalSearchMigrations],
  ['the bundled overlay migrations', localSearchMigrations],
])('%s keep the ledger entries every existing brain recorded', (_source, overlay) => {
  expect(overlay.migrations.map(({ hash, folderMillis }) => ({ hash, folderMillis }))).toEqual(
    SHIPPED_OVERLAY_LEDGER,
  );
});

test('adding local search indexes existing documents and queues titles before reporting ready', async () => {
  const db = database();
  await seedBrainWithoutLocalSearch(db);
  await applyLocalBrainMigrations(db);
  await applyLocalBrainMigrations(db);

  expect(await objects(db, SEARCH_OBJECTS)).toEqual([
    'index:search_jobs_available',
    'index:search_name_deletions_doc',
    'table:search_documents',
    'table:search_fts',
    'table:search_jobs',
    'table:search_name_deletions',
    'table:search_trigram',
    'trigger:doc_md_chunks_search_delete',
    'trigger:doc_md_chunks_search_insert',
    'trigger:doc_md_chunks_search_update',
    'trigger:search_names_delete',
    'trigger:search_names_insert',
    'trigger:search_names_update',
  ]);
  expect(await hits(db, 'search_fts', 'serviceability')).toBe(1);
  expect(await hits(db, 'search_trigram', '"rvi" AND "vic" AND "ice"')).toBe(1);
  expect(await nameKeys(db, 'd1')).toEqual(['observability']);
  expect((await db.query('SELECT doc_id FROM search_jobs ORDER BY doc_id')).rows).toEqual([
    { doc_id: 'd1' },
    { doc_id: 'd2' },
  ]);
  expect((await db.query('SELECT * FROM search_documents')).rows).toEqual([]);
  expect((await db.query('SELECT search_initialized FROM brains')).rows).toEqual([
    { search_initialized: 0 },
  ]);

  const projection = new SearchProjection(db, 'p');
  const search = (query: string) =>
    projection.buildSearchResponse({
      query,
      intent: 'full_text',
      ranking: undefined,
      scopes: undefined,
      limit: 20,
    });
  await expect(search('rviceabil')).rejects.toBeInstanceOf(SearchIndexBuildingError);
  await projection.alarm();
  expect(
    (await db.query('SELECT doc_id,title FROM search_documents ORDER BY doc_id')).rows,
  ).toEqual([
    { doc_id: 'd1', title: 'Observability guide' },
    { doc_id: 'd2', title: 'Quantum notes' },
  ]);
  const paths = async (query: string) => (await search(query)).items.map((hit) => hit.path);
  expect(await paths('rviceabil')).toEqual(['notes/observability.md']);
  expect(await paths('Quantum notes')).toEqual(['notes/quantum.md']);
  expect(await paths('量子纠')).toEqual(['notes/quantum.md']);
  expect(await paths('子纠')).toEqual([]);
});

test('a document insert, rename, head mirror write and chunk removal keep the overlay objects in sync', async () => {
  const db = database();
  await seedBrainWithoutLocalSearch(db);
  await applyLocalBrainMigrations(db);

  await db.query(
    "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES('d3','p','f','telemetry','e')",
  );
  expect(await nameKeys(db, 'd3')).toEqual(['telemetry']);
  expect(
    (await db.query("SELECT doc_id FROM search_name_deletions WHERE deletion='telemety'")).rows,
  ).toEqual([{ doc_id: 'd3' }]);
  await db.query("UPDATE docs SET name='metrics' WHERE doc_id='d3'");
  expect(await nameKeys(db, 'd3')).toEqual(['metrics']);
  await db.transaction((tx) =>
    writeHeadMirrorTransaction(tx, {
      docId: 'd3' as never,
      epoch: 'e',
      seq: 1,
      mdText: '# Metrics\n\nLatency histograms per route.\n',
    }),
  );
  expect(await hits(db, 'search_fts', 'histograms')).toBe(1);
  expect(await hits(db, 'search_trigram', '"his" AND "ist" AND "sto"')).toBe(1);
  await db.query(
    "UPDATE doc_md_chunks SET md_text='# Metrics\n\nCounters only.\n' WHERE doc_id='d3'",
  );
  expect(await hits(db, 'search_fts', 'histograms')).toBe(0);
  expect(await hits(db, 'search_fts', 'counters')).toBe(1);
  await db.query("DELETE FROM doc_md_heads WHERE doc_id='d3'");
  expect(await hits(db, 'search_fts', 'counters')).toBe(0);
  expect(await hits(db, 'search_trigram', '"cou"')).toBe(0);
  await db.query("DELETE FROM docs WHERE doc_id='d3'");
  expect(await nameKeys(db, 'd3')).toEqual([]);
});

test('local search omits page extensions from name terms', async () => {
  const db = database();
  await applyLocalBrainMigrations(db);
  await db.transaction((tx) => {
    tx.query("INSERT INTO brains(brain_id,name) VALUES('b','Brain')");
    tx.query(
      "INSERT INTO docs(doc_id,brain_id,name,current_epoch) VALUES('plain','b','guide.md','e'),('mdx','b','tutorial.mdx','e')",
    );
  });
  expect(await nameKeys(db, 'plain')).toEqual(['guide']);
  expect(await nameKeys(db, 'mdx')).toEqual(['tutorial']);
});

function synthetic(sql: string[], folderMillis: number, hash: string) {
  return { folderMillis, hash, sql };
}

async function chunkTableDdl(): Promise<string> {
  const db = database();
  await applyLocalBrainMigrations(db);
  const row = (
    await db.query<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='doc_md_chunks'",
    )
  ).rows[0];
  if (!row) throw new Error('doc_md_chunks is missing');
  return row.sql;
}

function chunkRebuild(ddl: string): string[] {
  return [
    'ALTER TABLE `doc_md_chunks` RENAME TO `doc_md_chunks_old`;',
    `${ddl};`,
    'INSERT INTO `doc_md_chunks` SELECT * FROM `doc_md_chunks_old`;',
    'DROP TABLE `doc_md_chunks_old`;',
    'CREATE UNIQUE INDEX `doc_md_chunks_doc_index` ON `doc_md_chunks` (`doc_id`,`chunk_index`);',
  ];
}

function chunkTriggerRepair(): string[] {
  const statements = localSearchMigrations.migrations.flatMap((migration) => migration.sql);
  const triggers = statements.filter((statement) =>
    /CREATE TRIGGER doc_md_chunks_search_/.test(statement),
  );
  if (triggers.length !== 3)
    throw new Error(`expected three chunk triggers, found ${triggers.length}`);
  return triggers.flatMap((statement) => {
    const name = /CREATE TRIGGER (\w+)/.exec(statement)?.[1];
    return [`DROP TRIGGER IF EXISTS ${name};`, statement];
  });
}

const lastBase = migrations.at(-1)?.folderMillis ?? 0;
const lastOverlay = localSearchMigrations.migrations.at(-1)?.folderMillis ?? 0;

test('every shipped base position upgrades with local search objects and behavior intact', async () => {
  const report = await overlaySurvivesBaseUpgrades(migrations, localSearchMigrations);
  expect(report.iterations).toBe(migrations.length);
  expect(report.problems).toEqual([]);
});

test('the upgrade check fires on a doc_md_chunks rename-then-drop, which the statement guard cannot always see', async () => {
  const base = [
    ...migrations,
    synthetic(chunkRebuild(await chunkTableDdl()), lastBase + 1, 'rebuild'),
  ];
  const report = await overlaySurvivesBaseUpgrades(base, localSearchMigrations);
  expect(report.iterations).toBe(migrations.length + 1);
  expect(report.problems.filter((problem) => problem.startsWith('position 0:'))).toEqual([
    'position 0: trigger:doc_md_chunks_search_delete is missing after the upgrade',
    'position 0: trigger:doc_md_chunks_search_insert is missing after the upgrade',
    'position 0: trigger:doc_md_chunks_search_update is missing after the upgrade',
    'position 0: a head mirror write reached search_fts 0 times, not once',
    'position 0: a head mirror write reached search_trigram 0 times, not once',
  ]);
});

test('the upgrade check stays green for an added docs column, an index on docs and a search_jobs column', async () => {
  const base = [
    ...migrations,
    synthetic(['ALTER TABLE `docs` ADD `color` text;'], lastBase + 1, 'color'),
    synthetic(['CREATE INDEX `docs_color` ON `docs` (`color`);'], lastBase + 2, 'index'),
    synthetic(
      ['ALTER TABLE `search_jobs` ADD `priority` integer DEFAULT 0 NOT NULL;'],
      lastBase + 3,
      'priority',
    ),
  ];
  const report = await overlaySurvivesBaseUpgrades(base, localSearchMigrations);
  expect(report.iterations).toBe(migrations.length + 3);
  expect(report.problems).toEqual([]);
});

test('the upgrade check stays green when a doc_md_chunks rebuild is paired with an overlay migration that recreates its triggers', async () => {
  const base = [
    ...migrations,
    synthetic(chunkRebuild(await chunkTableDdl()), lastBase + 1, 'rebuild'),
  ];
  const overlay = {
    ledger: localSearchMigrations.ledger,
    migrations: [
      ...localSearchMigrations.migrations,
      synthetic(chunkTriggerRepair(), Math.max(lastBase, lastOverlay) + 2, 'repair'),
    ],
  };
  const report = await overlaySurvivesBaseUpgrades(base, overlay);
  expect(report.iterations).toBe(migrations.length + 1);
  expect(report.problems).toEqual([]);
});

test('the local overlay and the index search role create identical search objects', async () => {
  const index = database();
  await index.transaction((tx) => {
    for (const entry of indexSearchMigrations.journal.entries) {
      const key = `m${String(entry.idx).padStart(4, '0')}`;
      const sql = indexSearchMigrations.migrations[key];
      if (sql === undefined)
        throw new Error(`${entry.tag} has no ${key} in the search role bundle`);
      for (const statement of sql.split('--> statement-breakpoint'))
        if (statement.trim()) tx.query(statement);
    }
  });
  const overlay = await overlayObjects(migrations, localSearchMigrations);
  const indexSide = await schemaObjects(index);
  const overlayTables = new Set(
    [...overlay.values()].filter((object) => object.type === 'table').map((object) => object.name),
  );
  const triggerTables = new Set(
    [...overlay.values()]
      .filter((object) => object.type === 'trigger')
      .map((object) => object.tblName),
  );
  const missingOrDifferent = [...overlay.entries()].flatMap(([key, object]) => {
    const other = indexSide.get(key);
    if (other === undefined) return [`${key} is missing from the search role`];
    return other.sql === object.sql ? [] : [`${key} differs in the search role: ${other.sql}`];
  });
  const extra = [...indexSide.entries()].flatMap(([key, object]) =>
    !overlay.has(key) &&
    ((object.type !== 'trigger' && overlayTables.has(object.tblName)) ||
      (object.type === 'trigger' && triggerTables.has(object.tblName)))
      ? [`${key} exists in the search role but not in the overlay`]
      : [],
  );
  expect(overlay.size).toBeGreaterThanOrEqual(11);
  expect([...missingOrDifferent, ...extra]).toEqual([]);
});
