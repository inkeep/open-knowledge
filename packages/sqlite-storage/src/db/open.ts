import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync } from 'node:fs';
import { getLogger, incrementDbBusyRetry } from '@inkeep/openknowledge-server/storage-runtime';
import Database from 'better-sqlite3';
import {
  type BrainDbCapacity,
  type CapacitySampleListener,
  createCapacityTracker,
  createMeasuredUnboundedCapacity,
} from './capacity.ts';
import {
  type BrainDb,
  type BrainQueryable,
  type BrainQueryResult,
  type BrainTransaction,
  type BrainTransactionOptions,
  createDrizzle,
  type Db,
  type DrizzleMethod,
  type DrizzleResult,
  derivedWritesOnly,
  runTransactionBody,
  type Synchronous,
  type WriteAudit,
  type WriteEntity,
  type WritesListener,
} from './contract.ts';
import { BrainDbBusyError, isBusyError } from './errors.ts';
import { isSqliteNativeLoadError, sqliteNativeLoadError } from './native-binding.ts';
import { bindable, toPositionalParams } from './sql.ts';

export type {
  BrainDb,
  BrainQueryable,
  BrainTransaction,
  Db,
} from './contract.ts';
export { toPositionalParams } from './sql.ts';

const log = getLogger('sqlite-storage:db');

declare const heldLane: unique symbol;

interface BrainHeldQueryable extends BrainQueryable {
  readonly [heldLane]: true;
}

interface BrainConnection extends BrainHeldQueryable {
  readonly drizzle: Db;
  release(): void;
}

export type StatementInterceptor = (text: string, paramCount: number) => void;

export interface OpenNodeSqliteDbOptions {
  readonly fileMustExist?: boolean;
  readonly nativeBinding?: string;
  readonly busyTimeoutMs?: number;
  readonly laneStallWarnMs?: number;
  readonly interceptor?: StatementInterceptor;
  readonly now?: () => number;
  readonly onBusyRetry?: (attempt: number, waitedMs: number) => void;
  readonly onResetRollback?: () => void;
  readonly capacityLimitBytes?: number;
  readonly onCapacitySample?: CapacitySampleListener;
  readonly onWrites?: WritesListener;
  readonly writeAudit?: WriteAudit;
  readonly derivedSynchronous?: 'normal';
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_LANE_STALL_WARN_MS = 30_000;
const BUSY_RETRY_BASE_MS = 5;
const BUSY_RETRY_CAP_MS = 100;
const SLOW_ACQUISITION_WARN_MS = 500;
const STATEMENT_CACHE_CAPACITY = 512;
const SYNCHRONOUS_FULL = 2;

export const __statementCacheCapacityForTests = STATEMENT_CACHE_CAPACITY;

export interface NodeBrainDb extends BrainDb {
  readonly file: string;
  onWrites(listener: WritesListener): () => void;
  connect(): Promise<BrainConnection>;
  exclusive<T>(fn: (conn: BrainHeldQueryable) => Promise<T> | T): Promise<T>;
  beginImmediate(conn: BrainHeldQueryable): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function nestWithSavepoint(run: (text: string, params: readonly unknown[]) => unknown) {
  let depth = 0;
  return <R>(body: () => Synchronous<R>): R => {
    depth += 1;
    const name = `nested_${depth}`;
    run(`SAVEPOINT ${name}`, []);
    try {
      const result = body();
      run(`RELEASE ${name}`, []);
      return result;
    } catch (error) {
      run(`ROLLBACK TO ${name}`, []);
      run(`RELEASE ${name}`, []);
      throw error;
    } finally {
      depth -= 1;
    }
  };
}

export function openNodeSqliteDb(file: string, options: OpenNodeSqliteDbOptions = {}): NodeBrainDb {
  let conn: Database.Database;
  try {
    conn = new Database(file, {
      fileMustExist: options.fileMustExist ?? false,
      ...(options.nativeBinding === undefined ? {} : { nativeBinding: options.nativeBinding }),
    });
  } catch (error) {
    if (isSqliteNativeLoadError(error))
      throw sqliteNativeLoadError(error, options.nativeBinding !== undefined);
    throw error;
  }
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const laneStallWarnMs = options.laneStallWarnMs ?? DEFAULT_LANE_STALL_WARN_MS;
  const now = options.now ?? Date.now;
  const onBusyRetry = options.onBusyRetry ?? (() => incrementDbBusyRetry());

  if (file !== '' && file !== ':memory:') chmodSync(file, 0o600);

  const journaledInWal = conn.pragma('journal_mode = WAL', { simple: true }) === 'wal';
  conn.pragma('synchronous = FULL');
  conn.pragma('foreign_keys = ON');
  conn.pragma('busy_timeout = 0');

  let closed = false;
  const closeController = new AbortController();
  let lane: Promise<void> = Promise.resolve();
  let laneDepth = 0;
  let lastCompletionAt = Date.now();
  let stallReported = false;
  const statements = new Map<string, Database.Statement>();

  const holding = new AsyncLocalStorage<boolean>();

  const assertOpen = (): void => {
    if (closeController.signal.aborted)
      throw new TypeError('The database connection is not open', {
        cause: closeController.signal.reason,
      });
  };

  const assertNotHolding = (what: string): void => {
    if (holding.getStore() !== true) return;
    throw new Error(
      `${what} was called while this context holds the exclusive lane, which would deadlock; use the BrainConnection from exclusive()/connect() instead`,
    );
  };

  const noteCompletion = (): void => {
    lastCompletionAt = Date.now();
    stallReported = false;
  };

  const handleInTransaction = (): boolean => {
    if (closed) return false;
    try {
      return conn.inTransaction;
    } catch {
      return false;
    }
  };

  const shutHandle = (): void => {
    closed = true;
    closeController.abort(new TypeError('The database connection is not open'));
    clearInterval(watchdog);
    statements.clear();
    try {
      conn.close();
    } catch (closeErr) {
      log.error(
        { err: closeErr, file },
        'cloud storage could not close its SQLite handle; the process is leaking it',
      );
    }
  };

  const resetStrandedTransaction = (context: string): void => {
    if (!handleInTransaction()) return;
    try {
      options.onResetRollback?.();
      conn.exec('ROLLBACK');
      log.warn(
        { context, file },
        'cloud storage found the shared handle still inside a transaction when the lane was handed on; rolled it back',
      );
    } catch (err) {
      log.error(
        { err, context, file },
        'cloud storage could not roll back a stranded transaction; closing the shared handle so later writes fail loudly instead of stalling forever',
      );
      shutHandle();
    }
  };

  const writeListeners = new Set<WritesListener>(options.onWrites ? [options.onWrites] : []);
  const deliverWrites = (written: ReadonlySet<WriteEntity>): void => {
    if (written.size === 0) return;
    for (const listener of writeListeners)
      try {
        listener(written);
      } catch (err) {
        log.error(
          { err, file, written: [...written] },
          'cloud storage committed a transaction but its write listener failed',
        );
      }
  };

  const warnIfSlowAcquisition = (startedAt: number, attempts: number): void => {
    const waitedMs = Date.now() - startedAt;
    if (waitedMs <= SLOW_ACQUISITION_WARN_MS) return;
    log.warn(
      { waitedMs, attempts, file },
      'cloud storage spent longer than its warning threshold waiting out SQLite write-lock contention',
    );
  };

  const backoffMs = (attempt: number): number =>
    Math.round(
      Math.random() * Math.min(BUSY_RETRY_BASE_MS * 2 ** (attempt - 1), BUSY_RETRY_CAP_MS),
    );

  const statementFor = (sqlText: string): Database.Statement => {
    assertOpen();
    const cached = statements.get(sqlText);
    if (cached !== undefined) {
      statements.delete(sqlText);
      statements.set(sqlText, cached);
      return cached;
    }
    const statement = conn.prepare(sqlText);
    statements.set(sqlText, statement);
    for (const eldest of statements.keys()) {
      if (statements.size <= STATEMENT_CACHE_CAPACITY) break;
      statements.delete(eldest);
    }
    return statement;
  };

  const run = <R>(text: string, params: readonly unknown[]): BrainQueryResult<R> => {
    try {
      assertOpen();
      options.interceptor?.(text, params.length);
      const positional = toPositionalParams(text, params);
      const bound = positional.params.map(bindable);
      const statement = statementFor(positional.text);
      if (statement.reader) {
        const rows = statement.raw(false).all(...bound) as R[];
        return { rows, rowCount: rows.length };
      }
      const info = statement.run(...bound);
      return { rows: [], rowCount: info.changes };
    } finally {
      noteCompletion();
    }
  };

  const runDrizzle = (text: string, params: unknown[], method: DrizzleMethod): DrizzleResult => {
    try {
      assertOpen();
      options.interceptor?.(text, params.length);
      const bound = params.map(bindable);
      const statement = statementFor(text);
      if (method === 'run' || !statement.reader) {
        statement.run(...bound);
        return { rows: [] };
      }
      const raw = statement.raw(true);
      if (method === 'get') return { rows: raw.get(...bound) as unknown[] | undefined };
      return { rows: raw.all(...bound) as unknown[][] };
    } finally {
      noteCompletion();
    }
  };

  const withBusyRetry = async <T>(exec: () => T): Promise<T> => {
    const startedAt = Date.now();
    const deadline = startedAt + busyTimeoutMs;
    let attempt = 0;
    for (;;) {
      try {
        const result = exec();
        if (attempt > 0) warnIfSlowAcquisition(startedAt, attempt);
        return result;
      } catch (err) {
        if (!isBusyError(err) || handleInTransaction() || Date.now() >= deadline) throw err;
        attempt += 1;
        const waitedMs = backoffMs(attempt);
        onBusyRetry(attempt, waitedMs);
        await sleep(waitedMs);
      }
    }
  };

  const settled = (promise: Promise<unknown>): Promise<void> =>
    promise.then(
      () => undefined,
      () => undefined,
    );

  const readUsedBytes = (): number => {
    const pages = Number(conn.pragma('page_count', { simple: true }));
    const free = Number(conn.pragma('freelist_count', { simple: true }));
    const pageSize = Number(conn.pragma('page_size', { simple: true }));
    return (pages - free) * pageSize;
  };

  const capacity: BrainDbCapacity =
    options.capacityLimitBytes === undefined
      ? createMeasuredUnboundedCapacity({ readSize: readUsedBytes, isOpen: () => !closed, now })
      : createCapacityTracker({
          limitBytes: options.capacityLimitBytes,
          now,
          readSize: readUsedBytes,
          ...(options.onCapacitySample ? { onSample: options.onCapacitySample } : {}),
        });

  const sampleCapacity = (): void => {
    if (!closed) capacity.sample();
  };

  const enqueue = <T>(fn: () => Promise<T> | T): Promise<T> => {
    laneDepth += 1;
    const myTurn = lane;
    const result = myTurn.then(async () => {
      try {
        return await fn();
      } finally {
        laneDepth -= 1;
        sampleCapacity();
      }
    });
    lane = settled(result);
    return result;
  };

  const unlanedQueryable = {
    async query<R>(text: string, params: readonly unknown[] = []) {
      return run<R>(text, params);
    },
  } as BrainHeldQueryable;

  const beginImmediateOn = async (
    target: BrainHeldQueryable,
    transactionOptions: BrainTransactionOptions = {},
  ): Promise<void> => {
    const timeoutMs = transactionOptions.beginTimeoutMs ?? busyTimeoutMs;
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let attempt = 0;
    for (;;) {
      try {
        await target.query('BEGIN IMMEDIATE');
        if (attempt > 0) warnIfSlowAcquisition(startedAt, attempt);
        return;
      } catch (err) {
        if (!isBusyError(err)) throw err;
        if (Date.now() >= deadline) throw new BrainDbBusyError(timeoutMs, err);
        attempt += 1;
        const waitedMs = backoffMs(attempt);
        onBusyRetry(attempt, waitedMs);
        transactionOptions.onBeginBusy?.(Date.now() - startedAt);
        await sleep(waitedMs);
      }
    }
  };

  const rollbackAfterFailure = async (
    target: BrainHeldQueryable,
    cause: unknown,
  ): Promise<void> => {
    try {
      await target.query('ROLLBACK');
    } catch (rollbackErr) {
      if (!handleInTransaction()) return;
      log.error(
        { err: rollbackErr, cause, file },
        'cloud storage could not roll back a failed transaction and the shared handle is still inside it',
      );
    }
  };

  const restoreForeignKeys = async (target: BrainHeldQueryable): Promise<void> => {
    try {
      await target.query('PRAGMA foreign_keys = ON');
      const state = await target.query<{ foreign_keys: number }>('PRAGMA foreign_keys');
      const enforcing = state.rows[0]?.foreign_keys;
      if (enforcing === 1) return;
      log.error(
        { enforcing, file },
        'cloud storage restored foreign-key enforcement after a transaction that suspended it and read it back still off; closing the shared handle rather than serving writes that skip referential integrity',
      );
    } catch (err) {
      log.error(
        { err, file },
        'cloud storage could not restore foreign-key enforcement after a transaction that suspended it; closing the shared handle rather than serving writes that skip referential integrity',
      );
    }
    shutHandle();
  };

  const restoreFullSync = async (target: BrainHeldQueryable): Promise<void> => {
    if (closed) return;
    try {
      await target.query('PRAGMA synchronous = FULL');
      const state = await target.query<{ synchronous: number }>('PRAGMA synchronous');
      const level = state.rows[0]?.synchronous;
      if (level === SYNCHRONOUS_FULL) return;
      log.error(
        { level, file },
        'cloud storage restored full sync after a derived transaction and read it back lower; closing the shared handle rather than committing later writes without it',
      );
    } catch (err) {
      log.error(
        { err, file },
        'cloud storage could not restore full sync after a derived transaction; closing the shared handle rather than committing later writes without it',
      );
    }
    shutHandle();
  };

  const watchdog = setInterval(
    () => {
      if (closed || laneDepth === 0 || stallReported) return;
      const stalledMs = Date.now() - lastCompletionAt;
      if (stalledMs < laneStallWarnMs) return;
      stallReported = true;
      log.error(
        { laneDepth, stalledMs, file },
        'cloud storage write lane has completed no statement while work is queued; a holder has most likely leaked its release()',
      );
    },
    Math.max(1_000, Math.round(laneStallWarnMs / 2)),
  );
  watchdog.unref?.();

  const drizzle = createDrizzle(async (text, params, method) => {
    assertNotHolding('db.drizzle');
    assertOpen();
    return enqueue(() => withBusyRetry(() => runDrizzle(text, params, method)));
  });

  const query = async <R>(
    text: string,
    params: readonly unknown[],
  ): Promise<BrainQueryResult<R>> => {
    assertOpen();
    return enqueue(() => withBusyRetry(() => run<R>(text, params)));
  };

  const db: NodeBrainDb = {
    get drizzle() {
      assertNotHolding('db.drizzle');
      return drizzle;
    },
    file,
    closeSignal: closeController.signal,
    now,
    maxBoundParameters: 32_766,
    onWrites(listener) {
      writeListeners.add(listener);
      return () => {
        writeListeners.delete(listener);
      };
    },
    get closed() {
      return closed;
    },
    get inTransaction() {
      return handleInTransaction();
    },
    query<R>(text: string, params: readonly unknown[] = []) {
      assertNotHolding('db.query');
      return query<R>(text, params);
    },
    get laneDepth() {
      return laneDepth;
    },
    capacity,
    async connect() {
      assertNotHolding('db.connect');
      const { promise: held, resolve: releaseLane } = Promise.withResolvers<void>();
      laneDepth += 1;
      const myTurn = lane;
      lane = settled(myTurn.then(() => held));
      await myTurn;
      let released = false;
      const refuseIfReleased = (what: string): void => {
        if (!released) return;
        throw new Error(
          `${what} was called on a BrainConnection that was already released, so it would run outside the lane; acquire a fresh hold with db.connect() instead`,
        );
      };
      let heldDrizzle: Db | undefined;
      return {
        async query<R>(text: string, params: readonly unknown[] = []) {
          refuseIfReleased('BrainConnection.query');
          return run<R>(text, params);
        },
        get drizzle() {
          heldDrizzle ??= createDrizzle(async (text, params, method) => {
            refuseIfReleased('BrainConnection.drizzle');
            return runDrizzle(text, params, method);
          });
          return heldDrizzle;
        },
        release() {
          if (released) return;
          released = true;
          laneDepth -= 1;
          resetStrandedTransaction('BrainConnection.release');
          releaseLane();
        },
      } as BrainConnection;
    },
    exclusive(fn) {
      return enqueue(() =>
        holding.run(true, async () => {
          try {
            return await fn(unlanedQueryable);
          } finally {
            resetStrandedTransaction('exclusive');
          }
        }),
      );
    },
    async transaction(fn, transactionOptions) {
      const suspendForeignKeys = transactionOptions?.suspendForeignKeys === true;
      const derived = transactionOptions?.durability === 'derived';
      const relaxSync = derived && options.derivedSynchronous === 'normal' && journaledInWal;
      const body = derived ? (tx: BrainTransaction) => fn(derivedWritesOnly(tx)) : fn;
      const held = await db.connect();
      const written = new Set<WriteEntity>();
      let committed = false;
      try {
        return await holding.run(true, async () => {
          if (suspendForeignKeys) await held.query('PRAGMA foreign_keys = OFF');
          try {
            if (relaxSync) await held.query('PRAGMA synchronous = NORMAL');
            if (transactionOptions?.mode === 'deferred') await held.query('BEGIN');
            else await beginImmediateOn(held, transactionOptions);
            let open = true;
            try {
              const result = runTransactionBody(
                run,
                body,
                written,
                nestWithSavepoint(run),
                options.writeAudit,
              );
              run('COMMIT', []);
              open = false;
              committed = true;
              return result;
            } catch (err) {
              if (open) await rollbackAfterFailure(held, err);
              throw err;
            }
          } finally {
            if (suspendForeignKeys || relaxSync) resetStrandedTransaction('transaction');
            if (suspendForeignKeys) await restoreForeignKeys(held);
            if (relaxSync) await restoreFullSync(held);
          }
        });
      } finally {
        held.release();
        sampleCapacity();
        if (committed) deliverWrites(written);
      }
    },
    beginImmediate(target) {
      return beginImmediateOn(target);
    },
    close() {
      if (closed) return;
      shutHandle();
    },
  };
  return db;
}
