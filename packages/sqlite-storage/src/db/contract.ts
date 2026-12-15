import { drizzle, type RemoteCallback } from 'drizzle-orm/sqlite-proxy';
import type { RebuildGuard } from '../persistence/rebuild-guard.ts';
import type { BrainDbCapacity } from './capacity.ts';
import { DerivedTransactionWriteError } from './errors.ts';
import * as schema from './schema.ts';

export type DrizzleMethod = 'run' | 'all' | 'values' | 'get';

export interface DrizzleResult {
  readonly rows: unknown[] | undefined;
}

type DrizzleExecutor = (
  text: string,
  params: unknown[],
  method: DrizzleMethod,
) => Promise<DrizzleResult>;

export type Db = ReturnType<typeof createDrizzle>;

export function createDrizzle(execute: DrizzleExecutor) {
  return drizzle(execute as RemoteCallback, { schema });
}

export interface BrainQueryResult<R> {
  readonly rows: R[];
  readonly rowCount: number;
}

export interface BrainQueryable {
  query<R = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<BrainQueryResult<R>>;
}

export type RebuildRestartCause =
  | 'first-recorded-start'
  | 'new-version'
  | 'reset-with-sockets'
  | 'hibernation-wake'
  | 'idle-restart'
  | 'unrecorded';

export interface RebuildMarker {
  readonly docId: string;
  readonly epoch: string;
  readonly caller: string;
  readonly storedBytes: number;
  readonly startedAt: number;
  readonly instance: string;
}

export interface RebuildGuardDocState {
  readonly strikes: Readonly<Record<string, number>>;
  readonly quarantinedAt?: number;
  readonly lastCaller: string;
  readonly lastStoredBytes: number;
}

export interface RebuildGuardStore {
  readMarker(): RebuildMarker | undefined;
  writeMarker(marker: RebuildMarker): void;
  deleteMarker(): void;
  readDoc(docId: string, epoch: string): RebuildGuardDocState | undefined;
  writeDoc(docId: string, epoch: string, state: RebuildGuardDocState): void;
  deleteDoc(docId: string): void;
}

export type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

export const WRITE_ENTITIES = [
  'document',
  'document-head',
  'document-log',
  'folder',
  'asset',
  'stored-object',
  'upload',
  'upload-part-receipt',
  'search-job',
  'link-index',
] as const;

export type WriteEntity = (typeof WRITE_ENTITIES)[number];

export const DERIVED_WRITE_ENTITIES = [
  'document-head',
  'search-job',
  'link-index',
] as const satisfies readonly WriteEntity[];

const derivedWriteEntities: ReadonlySet<WriteEntity> = new Set(DERIVED_WRITE_ENTITIES);

export type WritesListener = (written: ReadonlySet<WriteEntity>) => void;

export interface WriteAudit {
  begin(tx: BrainTransaction): void;
  end(tx: BrainTransaction, written: ReadonlySet<WriteEntity>): void;
}

export interface BrainTransaction {
  query<R = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): BrainQueryResult<R>;
  nested<T>(body: () => Synchronous<T>): T;
  wrote(entity: WriteEntity): void;
}

export interface BrainTransactionOptions {
  readonly mode?: 'deferred' | 'immediate';
  readonly beginTimeoutMs?: number;
  readonly onBeginBusy?: (waitedMs: number) => void;
  readonly alarmScheduling?: boolean;
  readonly suspendForeignKeys?: boolean;
  readonly durability?: 'derived';
}

export interface BrainDb extends BrainQueryable {
  readonly drizzle: Db;
  readonly closeSignal?: AbortSignal;
  readonly now: () => number;
  readonly maxBoundParameters: number;
  transaction<T>(
    fn: (tx: BrainTransaction) => Synchronous<T>,
    options?: BrainTransactionOptions,
  ): Promise<T>;
  outputGateTransaction?<T>(fn: (tx: BrainTransaction) => Synchronous<T>): T;
  readonly laneDepth: number;
  readonly capacity: BrainDbCapacity;
  readonly inTransaction: boolean;
  readonly rebuildGuard?: RebuildGuard;
  close(): void;
  readonly closed: boolean;
}

export function alarmSchedulingTransaction<T>(
  db: BrainDb,
  fn: (tx: BrainTransaction) => Synchronous<T>,
  options: Omit<BrainTransactionOptions, 'alarmScheduling'> = {},
): Promise<T> {
  return db.transaction(fn, { ...options, alarmScheduling: true });
}

export function derivedTransaction<T>(
  db: BrainDb,
  fn: (tx: BrainTransaction) => Synchronous<T>,
  options: Omit<BrainTransactionOptions, 'durability'> = {},
): Promise<T> {
  return db.transaction(fn, { ...options, durability: 'derived' });
}

export function derivedWritesOnly(tx: BrainTransaction): BrainTransaction {
  return {
    query<R>(text: string, params?: readonly unknown[]) {
      return tx.query<R>(text, params);
    },
    nested<R>(body: () => Synchronous<R>) {
      return tx.nested(body);
    },
    wrote(entity: WriteEntity) {
      if (!derivedWriteEntities.has(entity)) throw new DerivedTransactionWriteError(entity);
      tx.wrote(entity);
    },
  };
}

export function runTransactionBody<T>(
  execute: BrainTransaction['query'],
  fn: (tx: BrainTransaction) => T,
  written: Set<WriteEntity>,
  nest: <R>(body: () => Synchronous<R>) => R,
  audit?: WriteAudit,
): T {
  let active = true;
  const tx: BrainTransaction = {
    query(text, params = []) {
      if (!active) throw new Error('BrainTransaction is no longer active');
      return execute(text, params);
    },
    wrote(entity) {
      if (!active) throw new Error('BrainTransaction is no longer active');
      written.add(entity);
    },
    nested(body) {
      if (!active) throw new Error('BrainTransaction is no longer active');
      return nest(body);
    },
  };
  try {
    audit?.begin(tx);
    const result = fn(tx);
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      void Promise.resolve(result).catch(() => undefined);
      throw new TypeError('BrainDb.transaction callback must complete synchronously');
    }
    audit?.end(tx, written);
    return result;
  } finally {
    active = false;
  }
}
