import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { isClosedHandleError, isUniqueViolation } from './errors.ts';
import {
  __statementCacheCapacityForTests,
  type BrainQueryable,
  type Db,
  type NodeBrainDb,
  type OpenNodeSqliteDbOptions,
  openNodeSqliteDb,
} from './open.ts';

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

function freshDb(options: OpenNodeSqliteDbOptions = {}): NodeBrainDb {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-open-reuse-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'reuse.sqlite'), options);
  handles.push(db);
  return db;
}

function peerOf(db: NodeBrainDb, options: OpenNodeSqliteDbOptions = {}): NodeBrainDb {
  const peer = openNodeSqliteDb(db.file, options);
  handles.push(peer);
  return peer;
}

afterEach(() => {
  for (const db of handles.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const items = sqliteTable('items', {
  id: integer('id').primaryKey(),
  label: text('label').notNull(),
});

const CREATE_ITEMS = 'CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)';

function countNativePrepares(): (sqlText: string) => number {
  const prepare = vi.spyOn(Database.prototype, 'prepare');
  onTestFinished(() => {
    prepare.mockRestore();
  });
  return (sqlText) => prepare.mock.calls.filter(([source]) => source === sqlText).length;
}

interface ItemAccess {
  insert(id: number): Promise<void>;
  labelOf(id: number): Promise<string | undefined>;
}

function rawAccess(queryable: BrainQueryable): ItemAccess {
  return {
    async insert(id) {
      await queryable.query('INSERT INTO items (id, label) VALUES ($1, $2)', [id, `label-${id}`]);
    },
    async labelOf(id) {
      const result = await queryable.query<{ label: string }>(
        'SELECT label FROM items WHERE id = $1',
        [id],
      );
      return result.rows[0]?.label;
    },
  };
}

const RAW_PREPARED_TEXTS = [
  'INSERT INTO items (id, label) VALUES (?, ?)',
  'SELECT label FROM items WHERE id = ?',
];

function drizzleAccess(builder: Db): ItemAccess {
  return {
    async insert(id) {
      await builder.insert(items).values({ id, label: `label-${id}` });
    },
    async labelOf(id) {
      const rows = await builder.select({ label: items.label }).from(items).where(eq(items.id, id));
      return rows[0]?.label;
    },
  };
}

function drizzlePreparedTexts(builder: Db): string[] {
  return [
    builder.insert(items).values({ id: 0, label: '' }).toSQL().sql,
    builder.select({ label: items.label }).from(items).where(eq(items.id, 0)).toSQL().sql,
  ];
}

const EXECUTIONS = 5;

async function exerciseRepeatedly(access: ItemAccess): Promise<(string | undefined)[]> {
  const labels: (string | undefined)[] = [];
  for (let id = 1; id <= EXECUTIONS; id += 1) {
    await access.insert(id);
    labels.push(await access.labelOf(id));
  }
  return labels;
}

async function onHold<T>(
  db: NodeBrainDb,
  fn: (conn: Awaited<ReturnType<NodeBrainDb['connect']>>) => Promise<T>,
): Promise<T> {
  const conn = await db.connect();
  try {
    return await fn(conn);
  } finally {
    conn.release();
  }
}

interface SurfaceCase {
  readonly surface: string;
  readonly preparedTexts: (db: NodeBrainDb) => string[];
  readonly exercise: (db: NodeBrainDb) => Promise<(string | undefined)[]>;
}

const surfaces: SurfaceCase[] = [
  {
    surface: 'db.query',
    preparedTexts: () => RAW_PREPARED_TEXTS,
    exercise: (db) => exerciseRepeatedly(rawAccess(db)),
  },
  {
    surface: 'db.drizzle',
    preparedTexts: (db) => drizzlePreparedTexts(db.drizzle),
    exercise: (db) => exerciseRepeatedly(drizzleAccess(db.drizzle)),
  },
  {
    surface: 'connect().query',
    preparedTexts: () => RAW_PREPARED_TEXTS,
    exercise: (db) => onHold(db, (conn) => exerciseRepeatedly(rawAccess(conn))),
  },
  {
    surface: 'connect().drizzle',
    preparedTexts: (db) => drizzlePreparedTexts(db.drizzle),
    exercise: (db) => onHold(db, (conn) => exerciseRepeatedly(drizzleAccess(conn.drizzle))),
  },
];

describe('statement reuse', () => {
  test.each(surfaces)(
    '$surface prepares one native statement for repeated executions of one SQL text',
    async ({ preparedTexts, exercise }) => {
      const db = freshDb();
      await db.query(CREATE_ITEMS);
      const texts = preparedTexts(db);
      const preparesOf = countNativePrepares();

      const labels = await exercise(db);

      expect(labels).toEqual(Array.from({ length: EXECUTIONS }, (_unused, n) => `label-${n + 1}`));
      expect(texts.map((sqlText) => ({ sqlText, prepares: preparesOf(sqlText) }))).toEqual(
        texts.map((sqlText) => ({ sqlText, prepares: 1 })),
      );
    },
  );
});

describe('results on a reused SQL text', () => {
  test.each([
    { order: 'query, then drizzle, then query', steps: ['query', 'drizzle', 'query'] as const },
    { order: 'drizzle, then query, then drizzle', steps: ['drizzle', 'query', 'drizzle'] as const },
  ])(
    'one SELECT text answers objects through query and mapped rows through drizzle ($order)',
    async ({ steps }) => {
      const db = freshDb();
      await db.query(CREATE_ITEMS);
      await db.query('INSERT INTO items (id, label) VALUES ($1, $2)', [1, 'one']);
      const selectAllText = db.drizzle.select().from(items).toSQL().sql;

      for (const step of steps) {
        if (step === 'query') {
          expect((await db.query(selectAllText)).rows).toEqual([{ id: 1, label: 'one' }]);
        } else {
          expect(await db.drizzle.select().from(items)).toEqual([{ id: 1, label: 'one' }]);
          expect(await db.drizzle.values(sql.raw(selectAllText))).toEqual([[1, 'one']]);
        }
      }
    },
  );

  test.each([
    { kind: 'a writer', insertText: 'INSERT INTO items (id, label) VALUES ($1, $2)' },
    {
      kind: 'a RETURNING reader',
      insertText: 'INSERT INTO items (id, label) VALUES ($1, $2) RETURNING id',
    },
  ])(
    '$kind text that failed on a constraint runs again with new parameters',
    async ({ insertText }) => {
      const db = freshDb();
      await db.query(CREATE_ITEMS);

      await db.query(insertText, [1, 'one']);
      const refusal = await db.query(insertText, [1, 'again']).catch((caught: unknown) => caught);
      expect(isUniqueViolation(refusal)).toBe(true);
      await db.query(insertText, [2, 'two']);

      const rows = await db.query('SELECT id, label FROM items ORDER BY id');
      expect(rows.rows).toEqual([
        { id: 1, label: 'one' },
        { id: 2, label: 'two' },
      ]);
    },
  );

  test('a text that waited out a busy peer runs again afterwards', async () => {
    const retries: number[] = [];
    let peerHold: Awaited<ReturnType<NodeBrainDb['connect']>> | undefined;
    let peerCommit: Promise<unknown> | undefined;
    const db = freshDb({
      onBusyRetry: (attempt) => {
        retries.push(attempt);
        if (peerHold === undefined || peerCommit !== undefined) return;
        peerCommit = peerHold.query('COMMIT');
      },
    });
    await db.query(CREATE_ITEMS);
    await db.query('INSERT INTO items (id, label) VALUES ($1, $2)', [1, 'one']);

    const peer = peerOf(db);
    const held = await peer.connect();
    onTestFinished(() => {
      held.release();
    });
    await peer.beginImmediate(held);
    await held.query('UPDATE items SET label = $1 WHERE id = $2', ['peer', 1]);
    peerHold = held;

    const updateText = 'UPDATE items SET label = $1 WHERE id = $2';
    await db.query(updateText, ['first', 1]);
    expect(retries).toEqual([1]);
    await peerCommit;
    expect((await db.query('SELECT label FROM items WHERE id = 1')).rows).toEqual([
      { label: 'first' },
    ]);

    await db.query(updateText, ['second', 1]);
    expect(retries).toEqual([1]);
    expect((await db.query('SELECT label FROM items WHERE id = 1')).rows).toEqual([
      { label: 'second' },
    ]);
  });

  test('a SELECT * run again after ALTER TABLE ADD COLUMN returns the new column', async () => {
    const db = freshDb();
    await db.query(CREATE_ITEMS);
    await db.query('INSERT INTO items (id, label) VALUES ($1, $2)', [1, 'one']);
    const selectAllText = 'SELECT * FROM items';

    expect((await db.query(selectAllText)).rows).toEqual([{ id: 1, label: 'one' }]);
    expect(await db.drizzle.values(sql.raw(selectAllText))).toEqual([[1, 'one']]);

    await db.query('ALTER TABLE items ADD COLUMN note TEXT');
    await db.query('UPDATE items SET note = $1 WHERE id = $2', ['added', 1]);

    expect((await db.query(selectAllText)).rows).toEqual([{ id: 1, label: 'one', note: 'added' }]);
    expect(await db.drizzle.values(sql.raw(selectAllText))).toEqual([[1, 'one', 'added']]);
  });
});

describe('statements after close()', () => {
  test('a query text that ran before close() rejects as a closed handle afterwards', async () => {
    const db = freshDb();
    await db.query(CREATE_ITEMS);
    const selectText = 'SELECT id, label FROM items';
    expect((await db.query(selectText)).rows).toEqual([]);

    db.close();

    const err = await db.query(selectText).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toBe('The database connection is not open');
    expect(isClosedHandleError(err)).toBe(true);
  });

  test('a drizzle query that ran before close() rejects as a closed handle afterwards', async () => {
    const db = freshDb();
    await db.query(CREATE_ITEMS);
    expect(await db.drizzle.select().from(items)).toEqual([]);

    db.close();

    const err = await db.drizzle
      .select()
      .from(items)
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(Error);
    expect(isClosedHandleError((err as Error).cause ?? err)).toBe(true);
    expect(String((err as Error).cause ?? err)).toMatch(/The database connection is not open/);
  });
});

describe('statement cache capacity', () => {
  test('a text in steady use outlives more distinct texts than the capacity, and the least recently used text is prepared again with correct results', async () => {
    const db = freshDb();
    const steadyText = 'SELECT 0 AS n';
    const oneShotText = (n: number): string => `SELECT ${n} AS n`;
    const preparesOf = countNativePrepares();

    expect((await db.query(steadyText)).rows).toEqual([{ n: 0 }]);
    for (let n = 1; n <= __statementCacheCapacityForTests; n += 1) {
      expect((await db.query(oneShotText(n))).rows).toEqual([{ n }]);
      expect((await db.query(steadyText)).rows).toEqual([{ n: 0 }]);
    }
    expect((await db.query(oneShotText(2))).rows).toEqual([{ n: 2 }]);
    expect((await db.query(oneShotText(1))).rows).toEqual([{ n: 1 }]);

    const observed = [steadyText, oneShotText(2), oneShotText(1)];
    expect(observed.map((sqlText) => ({ sqlText, prepares: preparesOf(sqlText) }))).toEqual([
      { sqlText: steadyText, prepares: 1 },
      { sqlText: oneShotText(2), prepares: 1 },
      { sqlText: oneShotText(1), prepares: 2 },
    ]);
  });
});
