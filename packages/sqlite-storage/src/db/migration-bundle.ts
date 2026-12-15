import { alarmSchedulingTransaction, type BrainDb, type BrainTransaction } from './contract.ts';

export interface BrainMigration {
  readonly sql: readonly string[];
  readonly hash: string;
  readonly folderMillis: number;
}

export type MigrationLedger = '__drizzle_migrations' | '__local_search_migrations';

export interface MigrationCheckpoint {
  readonly statements: readonly string[];
}

export interface MigrationSet {
  readonly ledger: MigrationLedger;
  readonly migrations: readonly BrainMigration[];
  readonly checkpoint?: MigrationCheckpoint;
}

export const BASE_LEDGER = '__drizzle_migrations' satisfies MigrationLedger;

export function baseMigrationSet(migrations: readonly BrainMigration[]): MigrationSet {
  return { ledger: BASE_LEDGER, migrations };
}

type MigrationRow = { created_at: number | null; hash: string };

export class UnsupportedMigrationHistoryError extends Error {
  constructor() {
    super('Unsupported migration history; open this brain with a compatible application version');
    this.name = 'UnsupportedMigrationHistoryError';
  }
}

function migrationRows(conn: BrainTransaction, ledger: MigrationLedger): MigrationRow[] {
  return conn.query<MigrationRow>(`SELECT created_at, hash FROM ${ledger} ORDER BY created_at`)
    .rows;
}

function startingRows(conn: BrainTransaction, set: MigrationSet): MigrationRow[] {
  const rows = migrationRows(conn, set.ledger);
  if (rows.length > 0 || set.checkpoint === undefined) return rows;
  for (const statement of set.checkpoint.statements) conn.query(statement);
  return migrationRows(conn, set.ledger);
}

function applyMigration(
  conn: BrainTransaction,
  set: MigrationSet,
  migration: BrainMigration,
): void {
  for (const statement of migration.sql) {
    if (statement.trim().length === 0) continue;
    conn.query(statement);
  }
  conn.query(`INSERT INTO ${set.ledger} ("hash", "created_at") VALUES($1, $2)`, [
    migration.hash,
    migration.folderMillis,
  ]);
}

function migrationWatermark(rows: readonly MigrationRow[], set: MigrationSet): number {
  const { migrations } = set;
  for (const [index, row] of rows.entries()) {
    const expected = migrations[index];
    if (
      expected === undefined ||
      row.created_at === null ||
      Number(row.created_at) !== expected.folderMillis ||
      row.hash !== expected.hash
    ) {
      throw new UnsupportedMigrationHistoryError();
    }
  }
  return Number(rows.at(-1)?.created_at ?? -1);
}

function hasPendingMigrations(conn: BrainTransaction, set: MigrationSet): boolean {
  const ledger = conn.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [
    set.ledger,
  ]);
  if (ledger.rowCount === 0) return set.migrations.length > 0;
  const rows = migrationRows(conn, set.ledger);
  const watermark = migrationWatermark(rows, set);
  return set.migrations.some((migration) => migration.folderMillis > watermark);
}

export function runMigrations(conn: BrainTransaction, set: MigrationSet): void {
  conn.query(
    `CREATE TABLE IF NOT EXISTS ${set.ledger} (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at numeric
    )`,
  );
  const rows = startingRows(conn, set);
  const watermark = migrationWatermark(rows, set);
  let applied = 0;
  for (const migration of set.migrations) {
    if (migration.folderMillis <= watermark) continue;
    applyMigration(conn, set, migration);
    applied += 1;
  }
  if (applied === 0) return;

  const orphans = conn.query<{ table: string; rowid: number | null }>('PRAGMA foreign_key_check');
  if (orphans.rows.length > 0) {
    throw new Error(
      `migrations left ${orphans.rows.length} row(s) violating a foreign key (first offender: table ${orphans.rows[0]?.table}); rolling back`,
    );
  }
}

export async function applyMigrationSet(db: BrainDb, set: MigrationSet): Promise<void> {
  const pending = await db.transaction((tx) => hasPendingMigrations(tx, set), { mode: 'deferred' });
  if (!pending) return;
  await alarmSchedulingTransaction(db, (tx) => runMigrations(tx, set), {
    suspendForeignKeys: true,
  });
}

export function applyMigrationBundle(
  db: BrainDb,
  migrations: readonly BrainMigration[],
): Promise<void> {
  return applyMigrationSet(db, baseMigrationSet(migrations));
}
