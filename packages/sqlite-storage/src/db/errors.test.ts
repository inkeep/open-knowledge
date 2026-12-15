import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import {
  isClosedHandleError,
  isForeignKeyViolation,
  isUniqueViolationOn,
  uniqueViolationIndex,
} from './errors.ts';

const handles: Database.Database[] = [];

function memoryDb(): Database.Database {
  const db = new Database(':memory:');
  handles.push(db);
  return db;
}

function raised(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error('expected the statement to fail, but it succeeded');
}

afterEach(() => {
  for (const db of handles.splice(0)) {
    if (db.open) db.close();
  }
});

describe('uniqueViolationIndex against a real driver error', () => {
  test('a unique expression index reports its own name, which isUniqueViolationOn matches', () => {
    const db = memoryDb();
    db.exec('CREATE TABLE t (a text)');
    db.exec('CREATE UNIQUE INDEX t_lower_a ON t (lower(a))');
    db.prepare('INSERT INTO t (a) VALUES (?)').run('Alpha');

    const err = raised(() => db.prepare('INSERT INTO t (a) VALUES (?)').run('ALPHA'));

    expect((err as Error).message).toContain("index 't_lower_a'");
    expect(uniqueViolationIndex(err)).toBe('t_lower_a');
    expect(isUniqueViolationOn(err, 't_lower_a')).toBe(true);
  });

  test('a unique index over plain columns reports the column list instead, and does not match', () => {
    const db = memoryDb();
    db.exec('CREATE TABLE t (b text)');
    db.exec('CREATE UNIQUE INDEX t_b ON t (b)');
    db.prepare('INSERT INTO t (b) VALUES (?)').run('x');

    const err = raised(() => db.prepare('INSERT INTO t (b) VALUES (?)').run('x'));

    expect((err as Error).message).toContain('UNIQUE constraint failed: t.b');
    expect(uniqueViolationIndex(err)).toBeUndefined();
    expect(isUniqueViolationOn(err, 't_b')).toBe(false);
  });
});

describe('isClosedHandleError against a real driver error', () => {
  test('a statement prepared on a closed handle is recognised as a closed handle', () => {
    const db = memoryDb();
    db.exec('CREATE TABLE t (a text)');
    db.close();

    const err = raised(() => db.prepare('SELECT 1'));

    expect(isClosedHandleError(err)).toBe(true);
  });

  test('an ordinary statement failure is not mistaken for a closed handle', () => {
    const db = memoryDb();

    const err = raised(() => db.prepare('SELECT * FROM absent'));

    expect(isClosedHandleError(err)).toBe(false);
  });
});

describe('isForeignKeyViolation against a real driver error', () => {
  test('a child row with no parent, under enforcement, is recognised as a foreign-key violation', () => {
    const db = memoryDb();
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE parent (id integer PRIMARY KEY)');
    db.exec(
      'CREATE TABLE child (id integer PRIMARY KEY, parent_id integer REFERENCES parent (id))',
    );

    const err = raised(() =>
      db.prepare('INSERT INTO child (id, parent_id) VALUES (?, ?)').run(1, 99),
    );

    expect((err as { code?: string }).code).toBe('SQLITE_CONSTRAINT_FOREIGNKEY');
    expect(isForeignKeyViolation(err)).toBe(true);
  });

  test('the same insert with enforcement off raises nothing, so the predicate has something to be about', () => {
    const db = memoryDb();
    db.pragma('foreign_keys = OFF');
    db.exec('CREATE TABLE parent (id integer PRIMARY KEY)');
    db.exec(
      'CREATE TABLE child (id integer PRIMARY KEY, parent_id integer REFERENCES parent (id))',
    );

    expect(() =>
      db.prepare('INSERT INTO child (id, parent_id) VALUES (?, ?)').run(1, 99),
    ).not.toThrow();
  });

  test('a unique violation is not mistaken for a foreign-key violation', () => {
    const db = memoryDb();
    db.exec('CREATE TABLE t (a text UNIQUE)');
    db.prepare('INSERT INTO t (a) VALUES (?)').run('x');

    const err = raised(() => db.prepare('INSERT INTO t (a) VALUES (?)').run('x'));

    expect(isForeignKeyViolation(err)).toBe(false);
  });
});
