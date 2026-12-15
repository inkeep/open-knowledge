import { fileURLToPath } from 'node:url';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { writeHeadMirrorTransaction } from '../persistence/head-mirror.ts';
import type { BrainTransaction } from './contract.ts';
import {
  type BrainMigration,
  baseMigrationSet,
  type MigrationSet,
  runMigrations,
} from './migration-bundle.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

export interface SchemaObject {
  readonly type: string;
  readonly name: string;
  readonly tblName: string;
  readonly sql: string;
}

export async function schemaObjects(db: NodeBrainDb): Promise<Map<string, SchemaObject>> {
  const rows = await db.query<{ type: string; name: string; tbl_name: string; sql: string | null }>(
    'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name',
  );
  return new Map(
    rows.rows.map((row) => [
      `${row.type}:${row.name}`,
      {
        type: row.type,
        name: row.name,
        tblName: row.tbl_name,
        sql: (row.sql ?? '').replace(/\s+/g, ' ').trim(),
      },
    ]),
  );
}

export const shippedLocalSearchMigrations: MigrationSet = {
  ledger: '__local_search_migrations',
  migrations: readMigrationFiles({
    migrationsFolder: fileURLToPath(new URL('../../drizzle-local/search', import.meta.url)),
  }),
};

function withDb<T>(fn: (db: NodeBrainDb) => Promise<T>): Promise<T> {
  const db = openNodeSqliteDb(':memory:', { now: () => 1_800_000_000_000 });
  return fn(db).finally(() => db.close());
}

function applyBoth(db: NodeBrainDb, base: readonly BrainMigration[], overlay: MigrationSet) {
  return db.transaction(
    (tx) => {
      runMigrations(tx, baseMigrationSet(base));
      runMigrations(tx, overlay);
    },
    { suspendForeignKeys: true },
  );
}

export async function overlayObjects(
  base: readonly BrainMigration[],
  overlay: MigrationSet,
): Promise<Map<string, SchemaObject>> {
  const baseOnly = await withDb(async (db) => {
    await db.transaction((tx) => runMigrations(tx, baseMigrationSet(base)), {
      suspendForeignKeys: true,
    });
    return schemaObjects(db);
  });
  return withDb(async (db) => {
    await applyBoth(db, base, overlay);
    const both = await schemaObjects(db);
    for (const key of baseOnly.keys()) both.delete(key);
    for (const [key, object] of both) if (object.tblName === overlay.ledger) both.delete(key);
    return both;
  });
}

export function storeHeadAtShippedPosition(
  tx: BrainTransaction,
  head: {
    readonly docId: string;
    readonly epoch: string;
    readonly seq: number;
    readonly mdText: string;
  },
): void {
  tx.query(
    'INSERT INTO doc_md_heads (doc_id,epoch,seq,total_bytes,chunk_count) VALUES (?,?,?,?,1)',
    [head.docId, head.epoch, head.seq, Buffer.byteLength(head.mdText, 'utf8')],
  );
  tx.query('INSERT INTO doc_md_chunks (doc_id,chunk_index,md_text,overlap) VALUES (?,0,?,?)', [
    head.docId,
    head.mdText,
    '',
  ]);
}

async function seedBrain(db: NodeBrainDb, suffix: string): Promise<void> {
  await db.transaction((tx) => {
    tx.query(`INSERT INTO brains(brain_id,name) VALUES('p','Project')`);
    tx.query(`INSERT INTO folders(folder_id,brain_id,name) VALUES('f','p','notes')`);
    tx.query(
      `INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,'p','f',?,'e')`,
      [`seed-${suffix}`, `seeded-${suffix}`],
    );
    tx.query(
      "INSERT INTO doc_log_state(doc_id,epoch,head_seq,archived_through) VALUES(?,'e',1,1)",
      [`seed-${suffix}`],
    );
    storeHeadAtShippedPosition(tx, {
      docId: `seed-${suffix}`,
      epoch: 'e',
      seq: 1,
      mdText: `# Seeded\n\nseedbody${suffix} text.\n`,
    });
  });
}

async function behaviorProblems(db: NodeBrainDb, position: number): Promise<string[]> {
  const problems: string[] = [];
  const docId = `later-${position}`;
  await db.query(
    "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,'p','f','telemetry','e')",
    [docId],
  );
  const keys = (await db.query('SELECT term FROM search_name_deletions WHERE doc_id=?', [docId]))
    .rowCount;
  if (keys === 0)
    problems.push(`position ${position}: a doc insert wrote no search_name_deletions rows`);
  await db.transaction((tx) =>
    writeHeadMirrorTransaction(tx, {
      docId: parseDocId(docId),
      epoch: 'e',
      seq: 1,
      mdText: `# Telemetry\n\nhistogramword${position} latency.\n`,
    }),
  );
  for (const [table, match] of [
    ['search_fts', `histogramword${position}`],
    ['search_trigram', '"ogr" AND "gra" AND "ram"'],
  ] as const) {
    const hits = (await db.query(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`, [match]))
      .rowCount;
    if (hits !== 1)
      problems.push(
        `position ${position}: a head mirror write reached ${table} ${hits} times, not once`,
      );
  }
  return problems;
}

export interface OverlayUpgradeReport {
  readonly iterations: number;
  readonly problems: readonly string[];
}

export async function overlaySurvivesBaseUpgrades(
  base: readonly BrainMigration[],
  overlay: MigrationSet,
): Promise<OverlayUpgradeReport> {
  const expected = await overlayObjects(base, overlay);
  const problems: string[] = [];
  let iterations = 0;
  for (let position = 0; position < base.length; position++) {
    iterations += 1;
    const nextBase = base[position + 1]?.folderMillis ?? Number.POSITIVE_INFINITY;
    const installed = {
      ledger: overlay.ledger,
      migrations: overlay.migrations.filter((migration) => migration.folderMillis < nextBase),
    };
    await withDb(async (db) => {
      await applyBoth(db, base.slice(0, position + 1), installed);
      await seedBrain(db, String(position));
      await applyBoth(db, base, overlay);
      const actual = await schemaObjects(db);
      for (const [key, object] of expected) {
        const found = actual.get(key);
        if (found === undefined)
          problems.push(`position ${position}: ${key} is missing after the upgrade`);
        else if (found.sql !== object.sql)
          problems.push(`position ${position}: ${key} differs after the upgrade: ${found.sql}`);
      }
      problems.push(...(await behaviorProblems(db, position)));
    });
  }
  return { iterations, problems };
}
