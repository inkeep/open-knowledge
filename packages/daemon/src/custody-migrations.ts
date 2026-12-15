import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { custodyMigrations } from '@inkeep/openknowledge-sqlite-storage/local-projection/custody-migrations.generated';
import { pathFold } from './asset-model.ts';
import {
  CustodyIntegrityError,
  CustodyOutdatedError,
  CustodyTooNewError,
  CustodyUnrecognizedError,
} from './custody-errors.ts';
import { type SchemaFacts, schemaDifferences, schemaFacts } from './custody-schema-shape.ts';
import type { DaemonLogger } from './logger.ts';

interface CustodyStep {
  readonly version: number;
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

export class CustodyMigrationError extends Error {
  readonly version: number;
  readonly migration: string;

  constructor(step: Pick<CustodyStep, 'version' | 'name'>, cause: unknown) {
    super(`custody migration ${step.version} (${step.name}) failed`, { cause });
    this.name = 'CustodyMigrationError';
    this.version = step.version;
    this.migration = step.name;
  }
}

const BUSY_TIMEOUT_MS = 5000;
const BASELINE_VERSION = 28;
const UPLOAD_ETAG_VERSION = 27;
const OLDEST_UPGRADABLE_VERSION = 26;

const BUNDLED_STEPS: readonly CustodyStep[] = custodyMigrations.map(({ tag, sql }, index) => ({
  version: BASELINE_VERSION + index,
  name: tag,
  up: (db) => {
    for (const statement of sql) db.exec(statement);
  },
}));

const NEWEST_VERSION = BASELINE_VERSION + BUNDLED_STEPS.length - 1;

const TABLES_OF_EVERY_BETA = ['doc_mapping', 'replica', 'base_content', 'pending_op'] as const;

const RENAMED_COLUMNS = [
  ['asset_alias', 'mtime_ms', 'file_modified_at'],
  ['asset_custody', 'mtime_ms', 'file_modified_at'],
  ['asset_divergence', 'created_ms', 'created_at'],
  ['asset_drain_mark', 'marked_ms', 'marked_at'],
  ['asset_drain_mark', 'mtime_ms', 'file_modified_at'],
  ['asset_hold', 'first_seen_ms', 'first_seen_at'],
  ['asset_link', 'created_ms', 'created_at'],
  ['asset_link', 'local_mtime_ms', 'local_file_modified_at'],
  ['asset_link', 'not_linked_since_ms', 'not_linked_since'],
  ['asset_owed_end', 'recorded_ms', 'recorded_at'],
  ['asset_upload', 'created_ms', 'created_at'],
  ['asset_upload', 'mtime_ms', 'file_modified_at'],
  ['binding_git_policy', 'updated_ms', 'updated_at'],
  ['binding_local_step', 'updated_ms', 'updated_at'],
  ['binding_review', 'created_ms', 'created_at'],
  ['binding_review_state', 'kept_paused_ms', 'kept_paused_at'],
  ['binding_review_state', 'updated_ms', 'updated_at'],
  ['binding_safety', 'created_ms', 'created_at'],
  ['binding_safety', 'updated_ms', 'updated_at'],
  ['binding_safety_hold', 'since_ms', 'held_since'],
  ['binding_staged_choice', 'staged_ms', 'staged_at'],
  ['doc_mapping', 'mtime_ms', 'file_modified_at'],
  ['doc_status', 'first_seen_ms', 'first_seen_at'],
  ['doc_status', 'next_retry_at_ms', 'next_retry_at'],
  ['folder_sync_batch', 'created_ms', 'created_at'],
  ['folder_sync_batch', 'updated_ms', 'updated_at'],
  ['folder_sync_binding', 'updated_ms', 'updated_at'],
  ['folder_sync_operation', 'updated_ms', 'updated_at'],
  ['incident_history', 'first_seen_ms', 'first_seen_at'],
  ['incident_history', 'resolved_at_ms', 'resolved_at'],
  ['page_demotion', 'created_ms', 'created_at'],
  ['recovery_episode', 'deadline_at_ms', 'deadline_at'],
  ['recovery_episode', 'next_due_at_ms', 'next_due_at'],
  ['recovery_episode', 'started_at_ms', 'started_at'],
  ['recovery_operation', 'completed_at_ms', 'completed_at'],
  ['recovery_operation', 'started_at_ms', 'started_at'],
  ['staging_copy', 'recorded_ms', 'recorded_at'],
] as const;

export function syncMappingFolds(db: DatabaseSync): void {
  const rows = db
    .prepare('SELECT workspace_id, doc_id, rel_path, rel_path_fold FROM doc_mapping')
    .all();
  const update = db.prepare(
    'UPDATE doc_mapping SET rel_path_fold = ? WHERE workspace_id = ? AND doc_id = ?',
  );
  for (const row of rows) {
    const fold = pathFold(String(row.rel_path));
    if (row.rel_path_fold === fold) continue;
    update.run(fold, row.workspace_id, row.doc_id);
  }
}

function userVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

function inMemory<T>(use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(':memory:');
  try {
    return use(db);
  } finally {
    db.close();
  }
}

function baselineFacts(): SchemaFacts {
  return inMemory((db) => {
    BUNDLED_STEPS[0]?.up(db);
    return schemaFacts(db);
  });
}

function upgradeBetaSchema(db: DatabaseSync, version: number): void {
  if (version < UPLOAD_ETAG_VERSION)
    db.exec('ALTER TABLE folder_sync_operation ADD COLUMN upload_etag TEXT');
  for (const [table, before, after] of RENAMED_COLUMNS)
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${before} TO ${after}`);
  const differences = schemaDifferences(baselineFacts(), schemaFacts(db));
  if (differences.length > 0) throw new CustodyUnrecognizedError(version, differences.join('; '));
}

function isUpgradableBeta(version: number): boolean {
  return version >= OLDEST_UPGRADABLE_VERSION && version < BASELINE_VERSION;
}

function nextStep(db: DatabaseSync): CustodyStep | null {
  const version = userVersion(db);
  if (version > NEWEST_VERSION) throw new CustodyTooNewError(version, NEWEST_VERSION);
  if (version >= BASELINE_VERSION) return BUNDLED_STEPS[version + 1 - BASELINE_VERSION] ?? null;
  if (isUpgradableBeta(version))
    return {
      version: BASELINE_VERSION,
      name: `upgrade-from-${version}`,
      up: (db) => upgradeBetaSchema(db, version),
    };
  const objects = db.prepare('SELECT name FROM sqlite_schema').all();
  if (version === 0 && objects.length === 0) return BUNDLED_STEPS[0] ?? null;
  const missing = TABLES_OF_EVERY_BETA.filter(
    (table) => !objects.some(({ name }) => name === table),
  );
  if (missing.length > 0)
    throw new CustodyUnrecognizedError(version, `missing table ${missing.join(', ')}`);
  throw new CustodyOutdatedError(version);
}

function assertIntact(db: DatabaseSync): void {
  const [finding] = db.prepare('PRAGMA quick_check(1)').all();
  if (finding?.quick_check !== 'ok') throw new CustodyIntegrityError(String(finding?.quick_check));
}

function rehearseBetaUpgrade(db: DatabaseSync, version: number): void {
  const statements = db
    .prepare(
      `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid`,
    )
    .all();
  inMemory((rehearsal) => {
    try {
      for (const { sql } of statements) rehearsal.exec(String(sql));
      upgradeBetaSchema(rehearsal, version);
    } catch (error) {
      if (error instanceof CustodyUnrecognizedError) throw error;
      throw new CustodyUnrecognizedError(version, String(error));
    }
  });
}

function refuseWithoutWriting(path: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec('BEGIN');
    nextStep(db);
    const version = userVersion(db);
    if (!isUpgradableBeta(version)) return;
    assertIntact(db);
    rehearseBetaUpgrade(db, version);
  } finally {
    db.close();
  }
}

function takeNextStep(db: DatabaseSync, log: DaemonLogger): void {
  db.exec('BEGIN IMMEDIATE');
  let step: CustodyStep | null = null;
  try {
    step = nextStep(db);
    if (step === null) {
      db.exec('ROLLBACK');
      return;
    }
    step.up(db);
    db.exec(`PRAGMA user_version = ${step.version}`);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (step === null || error instanceof CustodyUnrecognizedError) throw error;
    throw new CustodyMigrationError(step, error);
  }
  log.info({ version: step.version, migration: step.name }, 'updated the folder sync database');
}

export function openCustodyDatabase(path: string, log: DaemonLogger): DatabaseSync {
  if (existsSync(path)) refuseWithoutWriting(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec('PRAGMA journal_mode = WAL');
    while (nextStep(db) !== null) takeNextStep(db, log);
    syncMappingFolds(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
