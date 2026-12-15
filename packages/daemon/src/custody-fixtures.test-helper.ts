import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, openSync, readFileSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const BETA_FIXTURES = [
  { fixture: 'custody-v26-fresh', version: 26 },
  { fixture: 'custody-v26-upgraded', version: 26 },
  { fixture: 'custody-v27-upgraded', version: 27 },
] as const;

type CustodyFixture = (typeof BETA_FIXTURES)[number]['fixture'] | 'custody-v15';

export const FIXTURE_WORKSPACE = '00000000-0000-4000-8000-0000000000aa';

const CURRENT_COLUMN_NAMES: Readonly<Record<string, string>> = {
  completed_at_ms: 'completed_at',
  created_ms: 'created_at',
  deadline_at_ms: 'deadline_at',
  first_seen_ms: 'first_seen_at',
  kept_paused_ms: 'kept_paused_at',
  local_mtime_ms: 'local_file_modified_at',
  marked_ms: 'marked_at',
  mtime_ms: 'file_modified_at',
  next_due_at_ms: 'next_due_at',
  next_retry_at_ms: 'next_retry_at',
  not_linked_since_ms: 'not_linked_since',
  recorded_ms: 'recorded_at',
  resolved_at_ms: 'resolved_at',
  since_ms: 'held_since',
  staged_ms: 'staged_at',
  started_at_ms: 'started_at',
  updated_ms: 'updated_at',
};

export type StoredRows = Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;

export function withDatabase<T>(path: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

export function fixtureSql(fixture: CustodyFixture): string {
  return readFileSync(new URL(`./custody-fixtures/${fixture}.sql`, import.meta.url), 'utf8');
}

export function writeCustody(path: string, sql: string): void {
  withDatabase(path, (db) => {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(sql);
  });
}

export function writeCustodyWithRowsOnlyInTheLog(path: string, sql: string): void {
  const source = `${path}.source`;
  withDatabase(source, (db) => {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA wal_autocheckpoint = 0');
    db.exec(sql);
    copyFileSync(source, path);
    copyFileSync(`${source}-wal`, `${path}-wal`);
  });
}

export function damageTablePage(path: string, table: string): void {
  const { rootPage, pageSize } = withDatabase(path, (db) => {
    const found = db.prepare('SELECT rootpage FROM sqlite_schema WHERE name = ?').get(table);
    if (typeof found?.rootpage !== 'number') throw new Error(`${path} has no table ${table}`);
    return {
      rootPage: found.rootpage,
      pageSize: Number(db.prepare('PRAGMA page_size').get()?.page_size),
    };
  });
  const file = openSync(path, 'r+');
  try {
    writeSync(file, Buffer.alloc(pageSize, 9), 0, pageSize, (rootPage - 1) * pageSize);
  } finally {
    closeSync(file);
  }
}

export function userVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

export function storedRows(db: DatabaseSync): StoredRows {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND (name NOT GLOB 'sqlite_*' OR name = 'sqlite_sequence')
       ORDER BY name`,
    )
    .all();
  return Object.fromEntries(
    tables.map(({ name }) => {
      const table = String(name);
      const columns = db
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all(table)
        .map((column) => `quote(${column.name}) AS ${column.name}`);
      return [table, db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY rowid`).all()];
    }),
  );
}

export function underCurrentNames(rows: StoredRows): StoredRows {
  return Object.fromEntries(
    Object.entries(rows).map(([table, stored]) => [
      table,
      stored.map((row) => ({
        ...(table === 'folder_sync_operation' ? { upload_etag: 'NULL' } : {}),
        ...Object.fromEntries(
          Object.entries(row).map(([column, value]) => [
            CURRENT_COLUMN_NAMES[column] ?? column,
            table === 'asset_link' && column === 'doc_name' && value === "'notes/Plan'"
              ? "'notes/Plan.md'"
              : value,
          ]),
        ),
      })),
    ]),
  );
}

function digest(file: string): string {
  const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
  return `${bytes.length} bytes, sha256 ${createHash('sha256').update(bytes).digest('hex')}`;
}

export function storedBytes(path: string): { readonly database: string; readonly log: string } {
  return { database: digest(path), log: digest(`${path}-wal`) };
}
