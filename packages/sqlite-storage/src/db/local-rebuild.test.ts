import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, onTestFinished, test } from 'vitest';
import { inspectLocalRebuild, inspectLocalStore } from '../local-store-inspector.ts';
import { isCorruptDatabase } from './errors.ts';
import { localSearchMigrations } from './local-search-migrations.generated.ts';
import { assertBrainIntact, checkpointForRebuild } from './migrate.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { openNodeSqliteDb } from './open.ts';
import { preSquashLedger } from './pre-squash-ledger.ts';

function fileInNewDirectory() {
  const dir = mkdtempSync(join(tmpdir(), 'ok-rebuild-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'project.sqlite');
}

function oldDatabase() {
  const file = fileInNewDirectory();
  const db = new Database(file);
  onTestFinished(() => {
    db.close();
  });
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE __drizzle_migrations (hash TEXT, created_at NUMERIC)');
  db.exec('CREATE TABLE __local_search_migrations (hash TEXT, created_at NUMERIC)');
  db.exec('CREATE TABLE local_projection_bindings (binding_id TEXT, state TEXT)');
  db.exec("INSERT INTO local_projection_bindings VALUES ('notes', 'active')");
  db.exec('CREATE TABLE local_branch_locks (binding_id TEXT, lock_json TEXT)');
  db.exec(`INSERT INTO local_branch_locks VALUES ('notes', '{"branch":"main"}')`);
  const base = db.prepare('INSERT INTO __drizzle_migrations VALUES (?, ?)');
  const search = db.prepare('INSERT INTO __local_search_migrations VALUES (?, ?)');
  db.transaction(() => {
    for (const [folderMillis, hash] of preSquashLedger) base.run(hash, folderMillis);
    for (const step of localSearchMigrations.migrations) search.run(step.hash, step.folderMillis);
  })();
  return { db, file };
}

test('a squashed build recognizes the complete previous ledger and reads its saved Git lock', () => {
  const { file } = oldDatabase();
  expect(inspectLocalRebuild(file)).toEqual({
    reason: 'migration-squash',
    schemaVersion: preSquashLedger.at(-1)?.[0],
    branchLock: '{"branch":"main"}',
  });
});

test('does not use a different binding’s Git lock when the active folder has none', () => {
  const { file, db } = oldDatabase();
  db.exec("UPDATE local_branch_locks SET binding_id = 'stale'");
  expect(inspectLocalRebuild(file)).toEqual({
    reason: 'migration-squash',
    schemaVersion: preSquashLedger.at(-1)?.[0],
    branchLock: undefined,
  });
});

test.each([
  ['a changed hash', "UPDATE __drizzle_migrations SET hash='unknown' WHERE rowid=9"],
  ['a changed timestamp', 'UPDATE __drizzle_migrations SET created_at=1 WHERE rowid=12'],
  ['a gap', 'DELETE FROM __drizzle_migrations WHERE rowid=47'],
  ['an extra migration', "INSERT INTO __drizzle_migrations VALUES ('future', 1800000000050)"],
  [
    'a future search ledger',
    "INSERT INTO __local_search_migrations VALUES ('future', 1800000000050)",
  ],
])('never rebuilds a ledger with %s', (_, change) => {
  const { db, file } = oldDatabase();
  db.exec(change);
  expect(inspectLocalRebuild(file)).toBeUndefined();
  expect(inspectLocalStore(file)).toMatchObject({ ok: false, reason: 'newer-schema' });
});

test('the new baseline and an empty ledger use normal startup', async () => {
  const emptyFile = fileInNewDirectory();
  const empty = new Database(emptyFile);
  onTestFinished(() => {
    empty.close();
  });
  empty.exec('CREATE TABLE __drizzle_migrations (hash TEXT, created_at NUMERIC)');
  expect(inspectLocalRebuild(emptyFile)).toBeUndefined();
  expect(inspectLocalStore(emptyFile)).toMatchObject({ ok: true, schema: 'older' });

  const file = fileInNewDirectory();
  const db = openNodeSqliteDb(file);
  onTestFinished(() => db.close());
  await applyMigrationBundle(db, migrations.slice(0, 1));
  const brainId = '11111111-1111-4111-8111-111111111111';
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Local project']);

  expect(inspectLocalRebuild(file)).toBeUndefined();
  expect(inspectLocalStore(file)).toMatchObject({
    ok: true,
    brains: [{ brainId, name: 'Local project' }],
  });
});

test('a file SQLite rejects as NOTADB offers recovery, but an inaccessible file fails to open', () => {
  const file = fileInNewDirectory();
  expect(() => inspectLocalRebuild(file)).toThrow(
    expect.objectContaining({ code: 'SQLITE_CANTOPEN' }),
  );
  writeFileSync(file, 'This is a damaged database with a broken header.');
  expect(inspectLocalRebuild(file)).toEqual({
    reason: 'corruption',
    cause: expect.objectContaining({ code: 'SQLITE_NOTADB' }),
  });
});

test.each([
  ['an open handle', 'SELECT * FROM __drizzle_migrations'],
  ['a reader pinning its WAL', 'BEGIN; SELECT * FROM __drizzle_migrations'],
  ['a writer', 'BEGIN IMMEDIATE'],
])('requires exclusive access before copying a database held by %s', (_, statement) => {
  const { file, db } = oldDatabase();
  db.exec(statement);
  expect(() => checkpointForRebuild(file)).toThrow(
    expect.objectContaining({ code: 'SQLITE_BUSY' }),
  );
});

test('checkpoints committed data left in a WAL before copying the main file', () => {
  const { file: live, db } = oldDatabase();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec("UPDATE local_branch_locks SET lock_json = 'newer'");
  const abandoned = fileInNewDirectory();
  copyFileSync(live, abandoned);
  copyFileSync(`${live}-wal`, `${abandoned}-wal`);
  expect(inspectLocalRebuild(abandoned)).toMatchObject({ branchLock: 'newer' });
  checkpointForRebuild(abandoned);
  expect(existsSync(`${abandoned}-shm`)).toBe(false);
  const backup = fileInNewDirectory();
  copyFileSync(abandoned, backup);
  expect(existsSync(`${abandoned}-wal`)).toBe(false);
  expect(inspectLocalRebuild(backup)).toMatchObject({ branchLock: 'newer' });
});

test('a corrupt index outside the ledger fails the integrity check before activation', () => {
  const { file, db } = oldDatabase();
  db.exec('CREATE UNIQUE INDEX corrupt_index ON local_branch_locks(lock_json)');
  const image = db.serialize();
  db.close();
  image.write('lost', image.lastIndexOf('main'));
  writeFileSync(file, image);
  let failure: unknown;
  try {
    assertBrainIntact(file);
  } catch (error) {
    failure = error;
  }
  expect(isCorruptDatabase(failure)).toBe(true);
});
