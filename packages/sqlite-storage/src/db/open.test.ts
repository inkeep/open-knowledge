import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { classifyAppendFailure } from '../persistence/append.ts';
import { DERIVED_WRITE_ENTITIES, derivedTransaction, WRITE_ENTITIES } from './contract.ts';
import { dbErrorFields } from './error-fields.ts';
import { DerivedTransactionWriteError, isClosedHandleError } from './errors.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import {
  type BrainTransaction,
  type NodeBrainDb,
  type OpenNodeSqliteDbOptions,
  openNodeSqliteDb,
  toPositionalParams,
} from './open.ts';
import { brains } from './schema.ts';

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

function freshDb(options: OpenNodeSqliteDbOptions = {}): NodeBrainDb {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-open-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'lane.sqlite'), options);
  handles.push(db);
  return db;
}

function peerOf(db: NodeBrainDb, options: OpenNodeSqliteDbOptions = {}): NodeBrainDb {
  const peer = openNodeSqliteDb(db.file, options);
  handles.push(peer);
  return peer;
}

function driverFault(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

afterEach(() => {
  for (const db of handles.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('toPositionalParams', () => {
  test('leaves a statement with no placeholders untouched', () => {
    const { text, params } = toPositionalParams('SELECT 1', []);
    expect(text).toBe('SELECT 1');
    expect(params).toEqual([]);
  });

  test('reorders arguments to match the numbering rather than the call order', () => {
    const { text, params } = toPositionalParams('SELECT $2, $1', ['first', 'second']);
    expect(text).toBe('SELECT ?, ?');
    expect(params).toEqual(['second', 'first']);
  });

  test('duplicates a value referenced by more than one placeholder', () => {
    const { text, params } = toPositionalParams(
      'SELECT * FROM t WHERE a = $1 OR b = $1 OR c = $2',
      ['x', 'y'],
    );
    expect(text).toBe('SELECT * FROM t WHERE a = ? OR b = ? OR c = ?');
    expect(params).toEqual(['x', 'x', 'y']);
  });

  test('refuses a placeholder with no argument instead of binding null', () => {
    expect(() => toPositionalParams('SELECT $1, $2', ['only'])).toThrow(
      /references \$2 but 1 parameters/,
    );
  });

  test('refuses a statement whose string literal holds a $n, rather than rewriting the literal', () => {
    expect(() => toPositionalParams("SELECT 'costs $2' AS label, $1 AS bound", ['x'])).toThrow(
      /inside a string literal or comment/,
    );
  });

  test('refuses a statement whose comment holds a $n', () => {
    expect(() => toPositionalParams('SELECT $1 -- also $2\n', ['x'])).toThrow(
      /inside a string literal or comment/,
    );
    expect(() => toPositionalParams('SELECT /* $2 */ $1', ['x'])).toThrow(
      /inside a string literal or comment/,
    );
  });

  test('accepts a literal that holds a bare dollar sign with no digits after it', () => {
    const { text, params } = toPositionalParams("SELECT 'costs $ plenty' AS label, $1", ['x']);
    expect(text).toBe("SELECT 'costs $ plenty' AS label, ?");
    expect(params).toEqual(['x']);
  });
});

describe('store file permissions', () => {
  test.skipIf(process.platform === 'win32')(
    'creates the store file readable and writable only by its owner',
    () => {
      const db = freshDb();
      expect(statSync(db.file).mode & 0o777).toBe(0o600);
    },
  );
});

describe('capacity without a limit', () => {
  async function usedBytes(db: NodeBrainDb): Promise<number> {
    const [pages, free, pageSize] = await Promise.all(
      ['page_count', 'freelist_count', 'page_size'].map(async (pragma) => {
        const { rows } = await db.query<Record<string, number>>(`PRAGMA ${pragma}`);
        return Number(rows[0]?.[pragma]);
      }),
    );
    return ((pages ?? 0) - (free ?? 0)) * (pageSize ?? 0);
  }

  test('measures the used bytes when read and keeps the last measurement after close', async () => {
    let clock = 1_700_000_000_000;
    const db = freshDb({ now: () => clock });
    await db.query('CREATE TABLE padding (bytes BLOB)');
    await db.query('INSERT INTO padding (bytes) VALUES (zeroblob(200000))');
    const measured = await usedBytes(db);
    expect(measured).toBeGreaterThan(200_000);
    expect(db.capacity.snapshot()).toEqual({
      bytes: measured,
      limitBytes: Number.POSITIVE_INFINITY,
      ratio: 0,
      state: 'ok',
      sampledAt: 1_700_000_000_000,
    });

    clock = 1_700_000_001_000;
    await db.query('INSERT INTO padding (bytes) VALUES (zeroblob(200000))');
    expect(db.capacity.sample().bytes).toBe(measured);
    const grown = await usedBytes(db);
    expect(grown).toBeGreaterThan(measured);
    expect(db.capacity.snapshot()).toMatchObject({ bytes: grown, sampledAt: 1_700_000_001_000 });

    db.close();
    clock = 1_700_000_002_000;
    expect(db.capacity.snapshot()).toMatchObject({ bytes: grown, sampledAt: 1_700_000_001_000 });
    expect(() => db.capacity.assertGrowthAllowed('agent-write')).not.toThrow();
  });
});

describe('lane depth', () => {
  test('is zero once an awaited statement has finished', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');
    expect(db.laneDepth).toBe(0);
  });

  test('counts work still queued, and drains back to zero', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');

    const burst = Array.from({ length: 8 }, (_unused, n) =>
      db.query('INSERT INTO t (n) VALUES (?)', [n]),
    );
    expect(db.laneDepth).toBe(8);
    await Promise.all(burst);
    expect(db.laneDepth).toBe(0);

    const rows = await db.query<{ c: number }>('SELECT count(*) AS c FROM t');
    expect(rows.rows[0]?.c).toBe(8);
  });

  test('does not leak a unit when a statement rejects', async () => {
    const db = freshDb();
    await expect(db.query('SELECT * FROM does_not_exist')).rejects.toThrow();
    expect(db.laneDepth).toBe(0);
  });

  test('counts an open hold for as long as it is held', async () => {
    const db = freshDb();
    const conn = await db.connect();
    expect(db.laneDepth).toBe(1);

    const queuedBehind = db.query('SELECT 1');
    expect(db.laneDepth).toBe(2);

    conn.release();
    await queuedBehind;
    expect(db.laneDepth).toBe(0);
  });

  test('ignores a redundant release rather than double-counting it', async () => {
    const db = freshDb();
    const conn = await db.connect();
    conn.release();
    conn.release();
    expect(db.laneDepth).toBe(0);
    await expect(db.query('SELECT 1')).resolves.toBeTruthy();
  });
});

describe('lane exclusivity', () => {
  test('a statement issued during a hold cannot join the open transaction', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');

    const conn = await db.connect();
    await db.beginImmediate(conn);
    await conn.query('INSERT INTO t (n) VALUES (1)');

    let outsiderRan = false;
    const outsider = db.query<{ c: number }>('SELECT count(*) AS c FROM t').then((r) => {
      outsiderRan = true;
      return r;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(outsiderRan).toBe(false);

    await conn.query('ROLLBACK');
    conn.release();

    expect((await outsider).rows[0]?.c).toBe(0);
  });

  test('exclusive serializes units that interleave awaits', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');

    const order: string[] = [];
    const unit = (label: string) =>
      db.exclusive(async (conn) => {
        order.push(`${label}:enter`);
        await conn.query('INSERT INTO t (n) VALUES (1)');
        await new Promise((resolve) => setImmediate(resolve));
        order.push(`${label}:exit`);
      });

    await Promise.all([unit('a'), unit('b')]);
    expect(order).toEqual(['a:enter', 'a:exit', 'b:enter', 'b:exit']);
  });
});

describe('re-entrancy guard', () => {
  test('db.query from inside an exclusive body is refused rather than deadlocking', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');
    await expect(
      db.exclusive(async () => {
        await db.query('SELECT 1');
      }),
    ).rejects.toThrow(/db\.query was called while this context holds the exclusive lane/);
    expect(db.laneDepth).toBe(0);
    await expect(db.query('SELECT 1')).resolves.toBeTruthy();
  });

  test('db.connect from inside an exclusive body is refused rather than deadlocking', async () => {
    const db = freshDb();
    await expect(
      db.exclusive(async () => {
        await db.connect();
      }),
    ).rejects.toThrow(/db\.connect was called while this context holds the exclusive lane/);
    expect(db.laneDepth).toBe(0);
  });

  test('db.drizzle from inside an exclusive body is refused rather than deadlocking', async () => {
    const db = freshDb();
    await applyLocalBrainMigrations(db);
    const refusal = await db
      .exclusive(async () => {
        await db.drizzle.select().from(brains);
      })
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(String((refusal as Error).cause ?? refusal)).toMatch(
      /db\.drizzle was called while this context holds the exclusive lane/,
    );
    expect(db.laneDepth).toBe(0);
  });

  test('a Drizzle call from outside a hold queues behind the exclusive unit and then succeeds', async () => {
    const db = freshDb();
    await applyLocalBrainMigrations(db);

    const order: string[] = [];
    const { promise: gate, resolve: releaseUnit } = Promise.withResolvers<void>();

    const unit = db.exclusive(async (conn) => {
      order.push('unit:enter');
      await conn.query('INSERT INTO brains (brain_id, name) VALUES ($1, $2)', ['w', 'w']);
      await gate;
      order.push('unit:exit');
    });
    const outsider = db.drizzle
      .select()
      .from(brains)
      .then((rows) => {
        order.push('drizzle');
        return rows;
      });

    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['unit:enter']);

    releaseUnit();
    await unit;
    expect(await outsider).toHaveLength(1);
    expect(order).toEqual(['unit:enter', 'unit:exit', 'drizzle']);
  });
});

describe('stranded transactions', () => {
  test('releasing a hold that left a transaction open rolls it back', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');

    const conn = await db.connect();
    await db.beginImmediate(conn);
    await conn.query('INSERT INTO t (n) VALUES (1)');
    expect(db.inTransaction).toBe(true);

    conn.release();

    expect(db.inTransaction).toBe(false);
    const after = await db.query<{ c: number }>('SELECT count(*) AS c FROM t');
    expect(after.rows[0]?.c).toBe(0);
    await expect(db.query('INSERT INTO t (n) VALUES (2)')).resolves.toBeTruthy();
  });

  test('an exclusive body that left a transaction open has it rolled back before the next unit', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');

    await db.exclusive(async (conn) => {
      await db.beginImmediate(conn);
      await conn.query('INSERT INTO t (n) VALUES (1)');
    });

    expect(db.inTransaction).toBe(false);
    const after = await db.query<{ c: number }>('SELECT count(*) AS c FROM t');
    expect(after.rows[0]?.c).toBe(0);
  });

  test('the reset is not gated on the interceptor: it rolls back while every intercepted statement faults', async () => {
    let faulting = false;
    const db = freshDb({
      interceptor: () => {
        if (faulting) throw driverFault('SQLITE_IOERR', 'disk I/O error (injected)');
      },
    });
    await db.query('CREATE TABLE t (n INTEGER)');

    const conn = await db.connect();
    await db.beginImmediate(conn);
    faulting = true;
    conn.release();
    faulting = false;

    expect(db.inTransaction).toBe(false);
    await expect(db.query('INSERT INTO t (n) VALUES (1)')).resolves.toBeTruthy();
  });

  test('a reset that cannot roll back shuts the handle, and later writes classify as unusable', async () => {
    let faulting = false;
    const db = freshDb({
      onResetRollback: () => {
        if (faulting) throw driverFault('SQLITE_IOERR', 'disk I/O error (injected)');
      },
    });
    await db.query('CREATE TABLE t (n INTEGER)');

    const conn = await db.connect();
    await db.beginImmediate(conn);
    await conn.query('INSERT INTO t (n) VALUES (1)');
    faulting = true;
    conn.release();

    expect(db.closed).toBe(true);
    const err = await db.query('INSERT INTO t (n) VALUES (2)').catch((caught: unknown) => caught);
    expect(isClosedHandleError(err)).toBe(true);
    expect(classifyAppendFailure(err)).toBe('unusable');
  });

  test('a suspended-FK transaction whose rollback is refused still leaves enforcement on', async () => {
    const db = freshDb({
      interceptor: (text) => {
        if (text === 'ROLLBACK') throw driverFault('SQLITE_IOERR', 'disk I/O error (injected)');
      },
    });
    await db.query('CREATE TABLE t (n INTEGER)');

    await expect(
      db.transaction(
        (conn) => {
          conn.query('INSERT INTO t (n) VALUES (1)');
          throw new Error('body failed');
        },
        { suspendForeignKeys: true },
      ),
    ).rejects.toThrow('body failed');

    expect(db.inTransaction).toBe(false);
    const enforcement = await db.query<{ foreign_keys: number }>('PRAGMA foreign_keys');
    expect(enforcement.rows[0]?.foreign_keys).toBe(1);
  });
});

describe('released holds', () => {
  test('a released BrainConnection refuses further statements instead of running off-lane', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');

    const conn = await db.connect();
    conn.release();

    await expect(conn.query('SELECT 1')).rejects.toThrow(/already released/);
    conn.release();
    expect(db.laneDepth).toBe(0);
  });

  test('a hold carries its own query builder, usable in place', async () => {
    const db = freshDb();
    await applyLocalBrainMigrations(db);

    const conn = await db.connect();
    try {
      await conn.query('INSERT INTO brains (brain_id, name) VALUES ($1, $2)', ['w', 'w']);
      expect(await conn.drizzle.select().from(brains)).toHaveLength(1);
    } finally {
      conn.release();
    }
  });
});

describe('drizzle results', () => {
  test('a .get() that matches no row answers undefined rather than a row of undefined fields', async () => {
    const db = freshDb();
    await applyLocalBrainMigrations(db);

    const missing = await db.drizzle
      .select()
      .from(brains)
      .where(eq(brains.brainId, 'absent'))
      .get();
    expect(missing).toBeUndefined();

    await db.query('INSERT INTO brains (brain_id, name) VALUES ($1, $2)', ['w', 'Work']);
    const found = await db.drizzle.select().from(brains).where(eq(brains.brainId, 'w')).get();
    expect(found).toMatchObject({ brainId: 'w', name: 'Work' });
  });
});

describe('transaction', () => {
  test('commits the body and leaves no transaction open', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');

    const answer = await db.transaction((conn) => {
      conn.query('INSERT INTO t (n) VALUES (1)');
      return 'done';
    });

    expect(answer).toBe('done');
    expect(db.inTransaction).toBe(false);
    expect(db.laneDepth).toBe(0);
    const rows = await db.query<{ c: number }>('SELECT count(*) AS c FROM t');
    expect(rows.rows[0]?.c).toBe(1);
  });

  test('rolls the body back on a throw, and still releases the lane', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');

    await expect(
      db.transaction((conn) => {
        conn.query('INSERT INTO t (n) VALUES (1)');
        throw new Error('body failed');
      }),
    ).rejects.toThrow('body failed');

    expect(db.inTransaction).toBe(false);
    expect(db.laneDepth).toBe(0);
    const rows = await db.query<{ c: number }>('SELECT count(*) AS c FROM t');
    expect(rows.rows[0]?.c).toBe(0);
  });

  test('hands the writes a committed transaction declared to onWrites, once each', async () => {
    const delivered: string[][] = [];
    const db = freshDb({ onWrites: (written) => delivered.push([...written].sort()) });
    await db.query('CREATE TABLE t (n INTEGER)');

    await db.transaction((conn) => {
      conn.query('INSERT INTO t (n) VALUES (1)');
      conn.wrote('document');
      conn.wrote('document-head');
      conn.wrote('document');
    });

    expect(delivered).toEqual([['document', 'document-head']]);
  });

  test('a listener subscribed after open hears each commit until it unsubscribes, beside the opening listener', async () => {
    const opening: string[][] = [];
    const subscribed: string[][] = [];
    const db = freshDb({ onWrites: (written) => opening.push([...written].sort()) });
    const stop = db.onWrites((written) => subscribed.push([...written].sort()));

    await db.transaction((conn) => {
      conn.wrote('link-index');
    });
    stop();
    await db.transaction((conn) => {
      conn.wrote('document');
    });

    expect(opening).toEqual([['link-index'], ['document']]);
    expect(subscribed).toEqual([['link-index']]);
  });

  test('a write listener can start its own database work once the transaction commits', async () => {
    let followUp: Promise<unknown> | undefined;
    const db = freshDb({
      onWrites: () => {
        followUp = db.query('SELECT 1 AS one');
      },
    });

    await db.transaction((conn) => {
      conn.wrote('document');
    });

    await expect(followUp).resolves.toMatchObject({ rows: [{ one: 1 }] });
  });

  test('a failing write listener does not fail the committed transaction', async () => {
    const db = freshDb({
      onWrites: () => {
        throw new Error('listener failure');
      },
    });
    await db.query('CREATE TABLE t (n INTEGER)');

    await expect(
      db.transaction((conn) => {
        conn.query('INSERT INTO t (n) VALUES (1)');
        conn.wrote('document');
        return 'done';
      }),
    ).resolves.toBe('done');

    const rows = await db.query<{ c: number }>('SELECT count(*) AS c FROM t');
    expect(rows.rows[0]?.c).toBe(1);
  });

  test('hands nothing to onWrites when the transaction rolls back', async () => {
    const delivered: string[][] = [];
    const db = freshDb({ onWrites: (written) => delivered.push([...written]) });
    await db.query('CREATE TABLE t (n INTEGER)');

    await expect(
      db.transaction((conn) => {
        conn.query('INSERT INTO t (n) VALUES (1)');
        conn.wrote('document');
        throw new Error('body failed');
      }),
    ).rejects.toThrow('body failed');

    expect(delivered).toEqual([]);
    const rows = await db.query<{ c: number }>('SELECT count(*) AS c FROM t');
    expect(rows.rows[0]?.c).toBe(0);
  });

  test('does not issue a ROLLBACK when BEGIN IMMEDIATE itself failed', async () => {
    const seen: string[] = [];
    let failBegin = false;
    const db = freshDb({
      interceptor: (text) => {
        seen.push(text);
        if (failBegin && text === 'BEGIN IMMEDIATE') {
          throw driverFault('SQLITE_IOERR', 'disk I/O error (injected)');
        }
      },
    });
    await db.query('CREATE TABLE t (n INTEGER)');

    failBegin = true;
    let bodyRan = false;
    await expect(
      db.transaction(() => {
        bodyRan = true;
      }),
    ).rejects.toThrow(/disk I\/O error/);
    failBegin = false;

    expect(bodyRan).toBe(false);
    expect(seen).not.toContain('ROLLBACK');
    expect(db.laneDepth).toBe(0);
  });
});

describe('derived transactions', () => {
  const FULL = 2;
  const NORMAL = 1;
  const syncLevel = (conn: BrainTransaction) =>
    conn.query<{ synchronous: number }>('PRAGMA synchronous').rows[0]?.synchronous;
  const connectionLevel = async (db: NodeBrainDb) =>
    (await db.query<{ synchronous: number }>('PRAGMA synchronous')).rows[0]?.synchronous;
  const count = async (db: NodeBrainDb) =>
    (await db.query<{ c: number }>('SELECT count(*) AS c FROM t')).rows[0]?.c;

  test('on a connection opened for it, a derived transaction commits at NORMAL and leaves the connection at FULL', async () => {
    const delivered: string[][] = [];
    const db = freshDb({
      derivedSynchronous: 'normal',
      onWrites: (written) => delivered.push([...written].sort()),
    });
    await db.query('CREATE TABLE t (n INTEGER)');

    const inside = await derivedTransaction(db, (conn) => {
      conn.query('INSERT INTO t (n) VALUES (1)');
      for (const entity of DERIVED_WRITE_ENTITIES) conn.wrote(entity);
      return syncLevel(conn);
    });

    expect(inside).toBe(NORMAL);
    expect(await connectionLevel(db)).toBe(FULL);
    expect(await count(db)).toBe(1);
    expect(delivered).toEqual([[...DERIVED_WRITE_ENTITIES].sort()]);
  });

  test('an ordinary transaction queued behind a derived one commits at FULL', async () => {
    const db = freshDb({ derivedSynchronous: 'normal' });

    const levels = await Promise.all([
      derivedTransaction(db, syncLevel),
      db.transaction(syncLevel),
      derivedTransaction(db, syncLevel),
    ]);

    expect(levels).toEqual([NORMAL, FULL, NORMAL]);
  });

  test('a derived transaction whose body throws rolls back and leaves the connection at FULL', async () => {
    const db = freshDb({ derivedSynchronous: 'normal' });
    await db.query('CREATE TABLE t (n INTEGER)');

    await expect(
      derivedTransaction(db, (conn) => {
        conn.query('INSERT INTO t (n) VALUES (1)');
        throw new Error('body failed');
      }),
    ).rejects.toThrow('body failed');

    expect(db.inTransaction).toBe(false);
    expect(await connectionLevel(db)).toBe(FULL);
    expect(await count(db)).toBe(0);
  });

  test('without the opt-in, a derived transaction commits at FULL', async () => {
    const db = freshDb();

    expect(await derivedTransaction(db, syncLevel)).toBe(FULL);
    expect(await connectionLevel(db)).toBe(FULL);
  });

  test('on a connection that could not enter WAL, a derived transaction commits at FULL despite the opt-in', async () => {
    const db = openNodeSqliteDb(':memory:', { derivedSynchronous: 'normal' });
    handles.push(db);
    expect((await db.query<{ journal_mode: string }>('PRAGMA journal_mode')).rows).toEqual([
      { journal_mode: 'memory' },
    ]);

    expect(await derivedTransaction(db, syncLevel)).toBe(FULL);
  });

  test('a derived transaction that declares any other write is refused and rolled back, with or without the opt-in', async () => {
    const others = WRITE_ENTITIES.filter(
      (entity) => !(DERIVED_WRITE_ENTITIES as readonly string[]).includes(entity),
    );
    expect(others).toContain('document');
    for (const opened of [{ derivedSynchronous: 'normal' as const }, {}])
      for (const entity of others) {
        const db = freshDb(opened);
        await db.query('CREATE TABLE t (n INTEGER)');

        await expect(
          derivedTransaction(db, (conn) => {
            conn.query('INSERT INTO t (n) VALUES (1)');
            conn.wrote(entity);
          }),
        ).rejects.toBeInstanceOf(DerivedTransactionWriteError);

        expect(await count(db)).toBe(0);
        expect(await connectionLevel(db)).toBe(FULL);
      }
  });

  test('a connection that cannot restore FULL after a derived transaction closes rather than commit later writes without it', async () => {
    const db = freshDb({
      derivedSynchronous: 'normal',
      interceptor: (text) => {
        if (text === 'PRAGMA synchronous = FULL')
          throw driverFault('SQLITE_IOERR', 'disk I/O error (injected)');
      },
    });

    await derivedTransaction(db, syncLevel);

    expect(db.closed).toBe(true);
  });
});

describe('synchronous transaction boundary', () => {
  test('rejects an async callback, rolls back, and refuses its delayed continuation', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');
    const { promise: pause, resolve: resume } = Promise.withResolvers<void>();
    let continuation: Promise<void> | undefined;
    const callback = async (tx: BrainTransaction) => {
      tx.query('INSERT INTO t VALUES (1)');
      await pause;
      tx.query('INSERT INTO t VALUES (2)');
    };
    await expect(
      db.transaction((tx) => {
        continuation = callback(tx);
        return continuation as unknown as undefined;
      }),
    ).rejects.toThrow('must complete synchronously');
    resume();
    await expect(continuation).rejects.toThrow('no longer active');
    expect((await db.query('SELECT * FROM t')).rows).toEqual([]);
    expect(db.inTransaction).toBe(false);
    expect(db.laneDepth).toBe(0);
  });

  test('refuses retained transaction contexts after successful commit', async () => {
    const db = freshDb();
    let retained!: BrainTransaction;
    await db.transaction((tx) => {
      retained = tx;
    });
    expect(() => retained.query('SELECT 1')).toThrow('no longer active');
  });

  test('rolls back when a synchronous callback uses the outer raw query API', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');
    await expect(
      db.transaction((tx) => {
        tx.query('INSERT INTO t VALUES (1)');
        void db.query('INSERT INTO t VALUES (2)');
      }),
    ).rejects.toThrow('db.query was called while this context holds the exclusive lane');
    expect((await db.query('SELECT * FROM t')).rows).toEqual([]);
  });

  test('rolls back when a callback reaches for the outer Drizzle builder', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');
    await expect(
      db.transaction((tx) => {
        tx.query('INSERT INTO t VALUES (1)');
        void db.drizzle;
      }),
    ).rejects.toThrow('db.drizzle was called while this context holds the exclusive lane');
    expect((await db.query('SELECT * FROM t')).rows).toEqual([]);
  });

  test('async callbacks are rejected by the transaction type', () => {
    function neverRun(db: NodeBrainDb) {
      // @ts-expect-error Transaction callbacks must complete synchronously.
      return db.transaction(async () => 1);
    }
    expect(neverRun).toBeTypeOf('function');
  });

  test('retries lock acquisition without repeating the transaction body', async () => {
    const db = freshDb();
    await db.query('CREATE TABLE t (n INTEGER)');
    const peer = peerOf(db);
    const held = await peer.connect();
    await peer.beginImmediate(held);
    let calls = 0;
    const result = db.transaction((tx) => {
      calls += 1;
      tx.query('INSERT INTO t VALUES (1)');
    });
    setTimeout(() => {
      void held.query('COMMIT').then(() => held.release());
    }, 30);
    await result;
    expect(calls).toBe(1);
    expect((await db.query('SELECT * FROM t')).rows).toEqual([{ n: 1 }]);
  });
});

describe('busy handling', () => {
  test.each(['migration', 'write', 'timeout'])(
    'a foreground %s settles when no unrelated event-loop handle remains',
    (mode) => {
      const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ok-foreground-busy-')));
      dirs.push(directory);
      const result = spawnSync(
        process.execPath,
        [
          '--conditions=development',
          fileURLToPath(new URL('./foreground-busy.test-helper.ts', import.meta.url)),
          mode,
          directory,
        ],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`"completed":"${mode}"`);
    },
  );

  test('an autocommit write waits out a peer that briefly holds the write lock', async () => {
    const retries: number[] = [];
    const db = freshDb({ onBusyRetry: (attempt) => retries.push(attempt) });
    await db.query('CREATE TABLE t (n INTEGER)');
    await db.query('INSERT INTO t (n) VALUES (1)');

    const peer = peerOf(db);
    const held = await peer.connect();
    await peer.beginImmediate(held);
    await held.query('INSERT INTO t (n) VALUES (2)');

    const contender = db.query('UPDATE t SET n = 9 WHERE n = 1');
    setTimeout(() => {
      void held.query('COMMIT').then(() => {
        held.release();
      });
    }, 30).unref?.();

    await expect(contender).resolves.toBeTruthy();
    expect(retries.length).toBeGreaterThan(0);

    const rows = await db.query<{ n: number }>('SELECT n FROM t ORDER BY n');
    expect(rows.rows.map((row) => row.n)).toEqual([2, 9]);
  });

  test('a peer that holds the write lock past the busy window is reported busy, not left hanging', async () => {
    const retries: number[] = [];
    const db = freshDb({ busyTimeoutMs: 120, onBusyRetry: (attempt) => retries.push(attempt) });
    await db.query('CREATE TABLE t (n INTEGER)');

    const peer = peerOf(db);
    const held = await peer.connect();
    await peer.beginImmediate(held);
    await held.query('INSERT INTO t (n) VALUES (1)');

    const conn = await db.connect();
    try {
      await expect(db.beginImmediate(conn)).rejects.toThrow(
        /could not acquire the SQLite write lock within 120ms/,
      );
      expect(retries.length).toBeGreaterThan(0);
    } finally {
      conn.release();
      await held.query('ROLLBACK');
      held.release();
    }
  });

  test('a write transaction waits out another connection recovering the WAL index', async () => {
    let recovering = true;
    const db = freshDb({
      interceptor: (text) => {
        if (recovering && text === 'BEGIN IMMEDIATE') {
          recovering = false;
          throw driverFault('SQLITE_BUSY_RECOVERY', 'database is locked');
        }
      },
    });
    await db.query('CREATE TABLE t (n INTEGER)');

    await db.transaction((conn) => {
      conn.query('INSERT INTO t (n) VALUES (1)');
    });

    expect(recovering).toBe(false);
    const rows = await db.query<{ n: number }>('SELECT n FROM t');
    expect(rows.rows).toEqual([{ n: 1 }]);
  });

  test('beginImmediate refuses a handle that holds no lane, and the refusal is a type error', () => {
    function neverRun(db: NodeBrainDb): Promise<void> {
      // @ts-expect-error db is not a lane hold; beginImmediate must refuse it
      return db.beginImmediate(db);
    }
    expect(neverRun).toBeTypeOf('function');
  });
});

test('keeps the failing caller stack on each query after close', async () => {
  const db = freshDb();
  await applyLocalBrainMigrations(db);
  await expect(db.query('SELECT 1 AS one')).resolves.toMatchObject({ rows: [{ one: 1 }] });
  db.close();

  async function firstPostCloseCaller() {
    return db.query('SELECT 1');
  }

  async function secondPostCloseCaller() {
    return db.drizzle.select().from(brains).all();
  }

  const firstError = await firstPostCloseCaller().catch((error: unknown) => error);
  const secondError = await secondPostCloseCaller().catch((error: unknown) => error);
  expect(firstError).toBeInstanceOf(Error);
  expect(secondError).toBeInstanceOf(Error);

  const firstFields = dbErrorFields(firstError);
  const secondFields = dbErrorFields(secondError);
  const firstStack = firstFields.stack ?? '';
  const secondStack = secondFields.stack ?? '';
  expect.soft(firstStack).toContain('firstPostCloseCaller');
  expect.soft(secondStack).toContain('secondPostCloseCaller');
});
