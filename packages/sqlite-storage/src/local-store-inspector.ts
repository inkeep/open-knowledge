import { statSync } from 'node:fs';
import {
  isRacyStat,
  sampleWallClockNs,
  statSignature,
} from '@inkeep/openknowledge-server/stat-signature';
import Database from 'better-sqlite3';
import { isBusyError, isCorruptDatabase } from './db/errors.ts';
import { localSearchMigrations } from './db/local-search-migrations.generated.ts';
import type { BrainMigration } from './db/migration-bundle.ts';
import { migrations as shippedMigrations } from './db/migrations.generated.ts';
import { preSquashLedger } from './db/pre-squash-ledger.ts';
import {
  STORED_BRAIN_NAMES_QUERY,
  type StoredBrainNames,
  storedBrainNames,
} from './db/stored-brain-names.ts';

export interface InspectedBrainRow {
  readonly brainId: string;
  readonly name: string;
  readonly description: string;
  readonly createdAt: number;
}

export interface InspectedBinding {
  readonly bindingId: string;
  readonly projectId: string;
  readonly generation: string;
  readonly state: 'preparing' | 'active' | 'paused';
  readonly rootPath: string;
  readonly rootIdentity?: {
    readonly path: string;
    readonly device: string;
    readonly inode: string;
    readonly volumeUuid: string | null;
    readonly birth: string | null;
  };
}

export interface InspectedBrainOpen {
  readonly brainId: string;
  readonly lastOpenedAt: number;
}

export type LocalStoreInspection =
  | {
      readonly ok: true;
      readonly schema: 'current' | 'older';
      readonly brains: readonly InspectedBrainRow[];
      readonly bindings: readonly InspectedBinding[];
      readonly lastOpens: readonly InspectedBrainOpen[];
    }
  | {
      readonly ok: false;
      readonly reason: 'missing' | 'newer-schema' | 'unreadable' | 'busy';
      readonly detail: string;
    };

export interface InspectLocalStoreOptions {
  readonly includeRootIdentity?: boolean;
  readonly nativeBinding?: string;
  readonly migrations?: readonly BrainMigration[];
  readonly whenBusy?: 'answer-at-once' | 'answer-after-wait';
}

const BINDING_STATES = new Set(['preparing', 'active', 'paused']);

function tableExists(conn: Database.Database, name: string): boolean {
  return (
    conn
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

function columnExists(conn: Database.Database, table: string, column: string): boolean {
  return (
    conn
      .prepare('SELECT 1 AS present FROM pragma_table_info(?) WHERE name = ?')
      .get(table, column) !== undefined
  );
}

interface LedgerRow {
  readonly hash: string;
  readonly created_at: number | null;
}

type LedgerEntry = Pick<BrainMigration, 'folderMillis' | 'hash'>;

const retiredMigrations: readonly LedgerEntry[] = preSquashLedger.map(([folderMillis, hash]) => ({
  folderMillis,
  hash,
}));

function matchesPrefix(rows: readonly LedgerRow[], known: readonly LedgerEntry[]): boolean {
  return rows.every((row, index) => {
    const step = known[index];
    return step !== undefined && row.created_at === step.folderMillis && row.hash === step.hash;
  });
}

function classifySchema(
  conn: Database.Database,
  known: readonly BrainMigration[],
): 'current' | 'older' | 'newer' | { readonly retiredVersion: number } {
  if (!tableExists(conn, '__drizzle_migrations')) return 'older';
  const rows = conn
    .prepare<[], LedgerRow>('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at')
    .all();
  if (matchesPrefix(rows, known)) return rows.length === known.length ? 'current' : 'older';
  const first = known[0];
  if (!first || first.folderMillis === preSquashLedger[0][0]) return 'newer';
  if (!matchesPrefix(rows, retiredMigrations)) return 'newer';
  if (tableExists(conn, '__local_search_migrations')) {
    const search = conn
      .prepare<[], LedgerRow>(
        'SELECT hash, created_at FROM __local_search_migrations ORDER BY created_at',
      )
      .all();
    if (!matchesPrefix(search, localSearchMigrations.migrations)) return 'newer';
  }
  return { retiredVersion: preSquashLedger[rows.length - 1][0] };
}

export function inspectLocalRebuild(
  file: string,
  nativeBinding?: string,
):
  | {
      readonly reason: 'migration-squash';
      readonly schemaVersion: number;
      readonly branchLock: string | undefined;
    }
  | { readonly reason: 'corruption'; readonly cause: unknown; readonly schemaVersion?: number }
  | undefined {
  let db: Database.Database | undefined;
  let schemaVersion: number | undefined;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true, nativeBinding });
    const schema = classifySchema(db, shippedMigrations);
    if (typeof schema !== 'object') return undefined;
    schemaVersion = schema.retiredVersion;
    const branchLock = tableExists(db, 'local_branch_locks')
      ? db
          .prepare<[], { lock_json: string }>(
            "SELECT lock_json FROM local_branch_locks JOIN local_projection_bindings USING (binding_id) WHERE state = 'active'",
          )
          .get()?.lock_json
      : undefined;
    return { reason: 'migration-squash', schemaVersion: schema.retiredVersion, branchLock };
  } catch (error) {
    if (isCorruptDatabase(error))
      return schemaVersion === undefined
        ? { reason: 'corruption', cause: error }
        : { reason: 'corruption', cause: error, schemaVersion };
    throw error;
  } finally {
    db?.close();
  }
}

function readBindings(
  conn: Database.Database,
  names: StoredBrainNames,
  { includeRootIdentity }: InspectLocalStoreOptions,
): InspectedBinding[] {
  if (!tableExists(conn, 'local_projection_bindings')) return [];
  const columns = `binding_id, ${names.brainId} AS brain_id, generation, state, root_path`;
  let query = `SELECT ${columns} FROM local_projection_bindings`;
  if (includeRootIdentity && tableExists(conn, 'local_import_manifests')) {
    const identity = columnExists(conn, 'local_import_manifests', 'root_volume_uuid')
      ? 'root_volume_uuid, root_birth_ns'
      : 'NULL AS root_volume_uuid, NULL AS root_birth_ns';
    query = `SELECT ${columns}, root_device, root_inode, ${identity}
       FROM local_projection_bindings LEFT JOIN local_import_manifests USING (binding_id)`;
  }
  type BindingRow = {
    binding_id: string;
    brain_id: string;
    generation: string;
    state: string;
    root_path: string;
  } & (
    | { root_inode?: null }
    | {
        root_inode: string;
        root_device: string;
        root_volume_uuid: string | null;
        root_birth_ns: string | null;
      }
  );
  const rows = conn.prepare<[], BindingRow>(query).all();
  return rows.flatMap((row) =>
    BINDING_STATES.has(row.state)
      ? [
          {
            bindingId: row.binding_id,
            projectId: row.brain_id,
            generation: row.generation,
            state: row.state as InspectedBinding['state'],
            rootPath: row.root_path,
            ...(row.root_inode != null
              ? {
                  rootIdentity: {
                    path: row.root_path,
                    device: row.root_device,
                    inode: row.root_inode,
                    volumeUuid: row.root_volume_uuid,
                    birth: row.root_birth_ns,
                  },
                }
              : {}),
          },
        ]
      : [],
  );
}

function readLastOpens(conn: Database.Database): InspectedBrainOpen[] {
  if (!tableExists(conn, 'brain_opens')) return [];
  const rows = conn
    .prepare('SELECT brain_id, max(opened_at) AS last_opened_at FROM brain_opens GROUP BY brain_id')
    .all() as { brain_id: string; last_opened_at: number }[];
  return rows.map((row) => ({ brainId: row.brain_id, lastOpenedAt: row.last_opened_at }));
}

interface HeldInspection {
  readonly signature: string;
  readonly migrations: readonly BrainMigration[];
  readonly inspection: LocalStoreInspection;
}

const heldInspections = new Map<string, HeldInspection>();

function storeSignature(databasePath: string): string | undefined {
  const sampledAtNs = sampleWallClockNs();
  try {
    const database = statSync(databasePath, { bigint: true, throwIfNoEntry: false });
    const wal = statSync(`${databasePath}-wal`, { bigint: true, throwIfNoEntry: false });
    if (database === undefined || wal === undefined) return undefined;
    if (isRacyStat(database, sampledAtNs) || isRacyStat(wal, sampledAtNs)) return undefined;
    return `${statSignature(database)}|${statSignature(wal)}`;
  } catch {
    return undefined;
  }
}

function indexSignature(databasePath: string): string | undefined {
  try {
    const index = statSync(`${databasePath}-shm`, { bigint: true, throwIfNoEntry: false });
    return index === undefined ? 'absent' : statSignature(index);
  } catch {
    return undefined;
  }
}

export function inspectLocalStore(
  databasePath: string,
  options: InspectLocalStoreOptions = {},
): LocalStoreInspection {
  const inspection = inspectStore(databasePath, options);
  if (!inspection.ok || options.includeRootIdentity) return inspection;
  return {
    ...inspection,
    bindings: inspection.bindings.map(({ rootIdentity: _, ...binding }) => binding),
  };
}

function inspectStore(
  databasePath: string,
  options: InspectLocalStoreOptions,
): LocalStoreInspection {
  const migrations = options.migrations ?? shippedMigrations;
  const signature = storeSignature(databasePath);
  const held = heldInspections.get(databasePath);
  if (signature !== undefined && held?.signature === signature && held.migrations === migrations)
    return held.inspection;
  const indexBefore = indexSignature(databasePath);
  const inspection = readStore(
    databasePath,
    signature === undefined ? options : { ...options, includeRootIdentity: true },
    migrations,
  );
  const indexAfter = indexSignature(databasePath);
  const rebuiltIndex =
    indexBefore !== undefined && indexAfter !== undefined && indexAfter !== indexBefore;
  if (
    signature !== undefined &&
    rebuiltIndex &&
    (inspection.ok || inspection.reason === 'newer-schema')
  )
    heldInspections.set(databasePath, { signature, migrations, inspection });
  else heldInspections.delete(databasePath);
  return inspection;
}

function readStore(
  databasePath: string,
  options: InspectLocalStoreOptions,
  migrations: readonly BrainMigration[],
): LocalStoreInspection {
  const answerBusy = options.whenBusy !== undefined;
  const failed = (error: unknown, otherwise: 'missing' | 'unreadable'): LocalStoreInspection => ({
    ok: false,
    reason: answerBusy && isBusyError(error) ? 'busy' : otherwise,
    detail: error instanceof Error ? error.message : String(error),
  });
  let conn: Database.Database;
  try {
    conn = new Database(databasePath, {
      readonly: true,
      fileMustExist: true,
      ...(options.whenBusy === 'answer-at-once' ? { timeout: 0 } : {}),
      ...(options.nativeBinding === undefined ? {} : { nativeBinding: options.nativeBinding }),
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    return failed(error, code === 'SQLITE_CANTOPEN' ? 'missing' : 'unreadable');
  }
  try {
    conn.pragma('query_only = ON');
    const schema = classifySchema(conn, migrations);
    if (schema === 'newer')
      return {
        ok: false,
        reason: 'newer-schema',
        detail: 'This brain was written by a newer OpenKnowledge version.',
      };
    const names = storedBrainNames(
      conn.prepare(STORED_BRAIN_NAMES_QUERY).all() as { name: string }[],
    );
    const description = columnExists(conn, names.brains, 'description') ? 'description' : "''";
    const brains = tableExists(conn, names.brains)
      ? (conn
          .prepare(
            `SELECT ${names.brainId} AS brain_id, name, ${description} AS description, created_at FROM ${names.brains}`,
          )
          .all() as {
          brain_id: string;
          name: string;
          description: string;
          created_at: number;
        }[])
      : [];
    return {
      ok: true,
      schema: typeof schema === 'object' ? 'older' : schema,
      brains: brains.map((row) => ({
        brainId: row.brain_id,
        name: row.name,
        description: row.description,
        createdAt: Number(row.created_at),
      })),
      bindings: readBindings(conn, names, options),
      lastOpens: readLastOpens(conn),
    };
  } catch (error) {
    return failed(error, 'unreadable');
  } finally {
    conn.close();
  }
}
