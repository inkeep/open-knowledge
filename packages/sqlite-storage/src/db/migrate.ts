import { getLogger } from '@inkeep/openknowledge-server/storage-runtime';
import Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { BrainDbBusyError, BrainIntegrityError } from './errors.ts';
import { localSearchMigrations } from './local-search-migrations.generated.ts';
import { baseMigrationSet, type MigrationSet, runMigrations } from './migration-bundle.ts';
import { migrations as shippedMigrations } from './migrations.generated.ts';
import { migrationsCheckpoint } from './migrations-checkpoint.generated.ts';
import type { BrainDb } from './open.ts';

const log = getLogger('sqlite-storage:migrate');

const LOCK_WAIT_TIMEOUT_MS = 120_000;

const EXCLUSIVE_WAIT_MS = 1_000;

export interface ApplyLocalBrainMigrationsOptions {
  readonly baseMigrationsFolder?: string;
}

export function localBrainMigrationSets({
  baseMigrationsFolder,
}: ApplyLocalBrainMigrationsOptions = {}): readonly MigrationSet[] {
  if (baseMigrationsFolder)
    return [baseMigrationSet(readMigrationFiles({ migrationsFolder: baseMigrationsFolder }))];
  return [
    { ...baseMigrationSet(shippedMigrations), checkpoint: migrationsCheckpoint },
    localSearchMigrations,
  ];
}

export function assertBrainIntact(file: string, nativeBinding?: string): void {
  const db = new Database(file, { readonly: true, fileMustExist: true, nativeBinding });
  try {
    const result = db.pragma('integrity_check', { simple: true });
    if (result !== 'ok')
      throw new BrainIntegrityError(`SQLite reported damage to the brain database: ${result}`);
  } finally {
    db.close();
  }
}

export function checkpointForRebuild(file: string, nativeBinding?: string): void {
  const db = new Database(file, {
    fileMustExist: true,
    timeout: EXCLUSIVE_WAIT_MS,
    nativeBinding,
  });
  try {
    db.pragma('schema_version');
    db.pragma('locking_mode = EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE');
    db.exec('COMMIT');
    const busy = db.pragma('wal_checkpoint(TRUNCATE)', { simple: true });
    if (busy !== 0) throw new BrainDbBusyError(0, busy);
  } finally {
    db.close();
  }
}

export async function applyLocalBrainMigrations(
  db: BrainDb,
  options: ApplyLocalBrainMigrationsOptions = {},
): Promise<void> {
  const sets = localBrainMigrationSets(options);
  const startedAt = Date.now();
  let announced = false;

  try {
    await db.transaction(
      (conn) => {
        if (announced) {
          log.info(
            { waitedMs: Date.now() - startedAt },
            'migration lock acquired; applying migrations',
          );
        }
        for (const set of sets) runMigrations(conn, set);
      },
      {
        suspendForeignKeys: true,
        beginTimeoutMs: LOCK_WAIT_TIMEOUT_MS,
        onBeginBusy: () => {
          if (announced) return;
          announced = true;
          log.info(
            { timeoutMs: LOCK_WAIT_TIMEOUT_MS },
            'another process is migrating this database; waiting for it to finish',
          );
        },
      },
    );
  } catch (err) {
    if (err instanceof BrainDbBusyError) {
      throw new Error(
        `timed out after ${LOCK_WAIT_TIMEOUT_MS}ms waiting for the migration write lock; ` +
          'another process is holding it (check for a wedged or crashed migrator)',
        { cause: err },
      );
    }
    throw err;
  }
}
