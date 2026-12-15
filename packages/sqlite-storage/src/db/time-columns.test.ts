import { afterEach, describe, expect, test } from 'vitest';
import { indexReadMigrations } from './index-read-migrations.generated.ts';
import { indexSearchMigrations } from './index-search-migrations.generated.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';
import { timeColumnName } from './time-column-names.test-helper.ts';

interface StoredColumn {
  readonly database: string;
  readonly table: string;
  readonly column: string;
  readonly declaredType: string;
}

const STATEMENT_BREAKPOINT = '--> statement-breakpoint';
const INTEGER_AFFINITY = /INT/i;
const TIME_TYPE = /DATE|TIME/i;
const BOOLEAN_TYPE = /^BOOLEAN$/i;
const MIGRATION_LEDGER_TIMES: Readonly<Record<string, string>> = {
  '__drizzle_migrations.created_at':
    "`runMigrations` in `src/db/migration-bundle.ts` creates the migration ledger with `created_at numeric`, holding each applied migration's journal time in Unix milliseconds; it records migrations, not brain data, and changing it would rebuild the ledger in every brain database",
  '__local_search_migrations.created_at':
    'The local search overlay ledger is created by the same runner in the same shape as `__drizzle_migrations`',
};

const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
});

function memoryDb(): NodeBrainDb {
  const db = openNodeSqliteDb(':memory:');
  handles.push(db);
  return db;
}

async function storedColumns(database: string, db: NodeBrainDb): Promise<StoredColumn[]> {
  const tables = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  const columns: StoredColumn[] = [];
  for (const { name: table } of tables.rows) {
    const info = await db.query<{ name: string; type: string }>(
      'SELECT name, type FROM pragma_table_info(?)',
      [table],
    );
    for (const { name, type } of info.rows)
      columns.push({ database, table, column: name, declaredType: type });
  }
  return columns;
}

function holdsTime({ column, declaredType }: StoredColumn): boolean {
  const named = timeColumnName(column);
  return (
    named === 'time' ||
    (named === 'change' && !BOOLEAN_TYPE.test(declaredType)) ||
    TIME_TYPE.test(declaredType)
  );
}

function storedAsInteger({ declaredType }: StoredColumn): boolean {
  return INTEGER_AFFINITY.test(declaredType);
}

function brainTimeColumnFindings(
  columns: readonly StoredColumn[],
  exceptions: Readonly<Record<string, string>> = {},
): string[] {
  return columns
    .filter(
      (column) =>
        holdsTime(column) &&
        !storedAsInteger(column) &&
        !Object.hasOwn(exceptions, `${column.table}.${column.column}`),
    )
    .map(
      ({ database, table, column, declaredType }) =>
        `${database} ${table}.${column} is declared ${declaredType === '' ? 'with no type' : declaredType}. Brain SQLite times are INTEGER Unix milliseconds, since SQLite has no date type: declare the column with integer('${column}'), with or without { mode: 'timestamp_ms' }, and add a migration that stores it as INTEGER. A column that holds no time needs a name packages/sqlite-storage/src/db/time-column-names.test-helper.ts does not count as a time`,
    );
}

async function fixtureColumns(definition: string): Promise<StoredColumn[]> {
  const db = memoryDb();
  await db.query(definition);
  return storedColumns('fixture', db);
}

async function brainColumns(): Promise<StoredColumn[]> {
  const db = memoryDb();
  await applyLocalBrainMigrations(db);
  return storedColumns('brain', db);
}

async function indexRoleColumns(
  role: string,
  { migrations }: typeof indexSearchMigrations,
): Promise<StoredColumn[]> {
  const db = memoryDb();
  for (const migration of Object.values(migrations))
    for (const statement of migration.split(STATEMENT_BREAKPOINT))
      if (statement.trim() !== '') await db.query(statement);
  return storedColumns(`index ${role}`, db);
}

describe('brain SQLite time columns', () => {
  test('fail a time column declared TEXT or REAL, or with a date type, naming the convention and its fix', async () => {
    const findings = brainTimeColumnFindings(
      await fixtureColumns(
        'CREATE TABLE notes (id TEXT PRIMARY KEY, created_at TEXT, deleted_at REAL, synced DATETIME, birth_day DATE, opens TIME, updated TEXT, retry_at_ms TEXT)',
      ),
    );
    expect(findings).toEqual([
      expect.stringContaining('fixture notes.created_at is declared TEXT.'),
      expect.stringContaining('fixture notes.deleted_at is declared REAL.'),
      expect.stringContaining('fixture notes.synced is declared DATETIME.'),
      expect.stringContaining('fixture notes.birth_day is declared DATE.'),
      expect.stringContaining('fixture notes.opens is declared TIME.'),
      expect.stringContaining('fixture notes.updated is declared TEXT.'),
      expect.stringContaining('fixture notes.retry_at_ms is declared TEXT.'),
    ]);
    expect(findings[0]).toContain(
      "Brain SQLite times are INTEGER Unix milliseconds, since SQLite has no date type: declare the column with integer('created_at'), with or without { mode: 'timestamp_ms' }",
    );
  });

  test('pass the same columns declared INTEGER', async () => {
    expect(
      brainTimeColumnFindings(
        await fixtureColumns(
          'CREATE TABLE notes (id TEXT PRIMARY KEY, created_at INTEGER, deleted_at integer, synced INTEGER, birth_day INTEGER, opens INTEGER, updated INTEGER, retry_at_ms INTEGER)',
        ),
      ),
    ).toEqual([]);
  });

  test('fail a TEXT column under each time word, change word and unit the recognizer lists', async () => {
    const names = [
      'run_at',
      'run_time',
      'run_date',
      'run_datetime',
      'run_timestamp',
      'run_ts',
      'seen_since',
      'valid_until',
      'check_after',
      'not_before',
      'trial_start',
      'trial_end',
      'link_expires',
      'token_expiry',
      'lease_deadline',
      'created',
      'modified',
      'updated',
      'deleted',
      'published',
      'edited',
      'expired',
      'revoked',
      'created_ms',
      'edited_millis',
      'revoked_seconds',
      'trial_start_secs',
    ];
    const findings = brainTimeColumnFindings(
      await fixtureColumns(
        `CREATE TABLE notes (id TEXT PRIMARY KEY, ${names.map((name) => `${name} TEXT`).join(', ')})`,
      ),
    );
    expect(findings.map((finding) => finding.slice(0, finding.indexOf('. ')))).toEqual(
      names.map((name) => `fixture notes.${name} is declared TEXT`),
    );
  });

  test('leave columns whose names and types say nothing of time, even beside time words, and a change word on a BOOLEAN flag', async () => {
    expect(
      brainTimeColumnFindings(
        await fixtureColumns(
          'CREATE TABLE notes (id TEXT, created_by TEXT, part_ends TEXT, seen_round TEXT, lease_epoch TEXT, retention_days REAL, attempt_count REAL, timeline TEXT, start_cursor TEXT, deleted BOOLEAN, elapsed_ms TEXT, before TEXT, after TEXT, since TEXT, until TEXT, start TEXT, end_secs TEXT)',
        ),
      ),
    ).toEqual([]);
  });

  test('find every time column INTEGER in the brain database and each index role, but for the migration ledgers', async () => {
    const databases = [
      await brainColumns(),
      await indexRoleColumns('search', indexSearchMigrations),
      await indexRoleColumns('read', indexReadMigrations),
    ];
    for (const columns of databases) {
      expect(columns.filter(holdsTime).length, columns[0]?.database).toBeGreaterThan(0);
      expect(brainTimeColumnFindings(columns, MIGRATION_LEDGER_TIMES)).toEqual([]);
    }
  });

  test('list only ledger columns the brain database still declares without INTEGER', async () => {
    const declared = (await brainColumns())
      .filter((column) => holdsTime(column) && !storedAsInteger(column))
      .map(({ table, column }) => `${table}.${column}`);
    expect(declared).toEqual(Object.keys(MIGRATION_LEDGER_TIMES));
  });
});
