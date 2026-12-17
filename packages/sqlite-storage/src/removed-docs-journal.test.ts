import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger } from '@inkeep/openknowledge-server';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrainDb, BrainTransaction, BrainTransactionOptions } from './db/contract.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { openRemovedDocsJournal, type RemovedDocsJournalOptions } from './removed-docs-journal.ts';

const nothingNamed: RemovedDocsJournalOptions = { isNamed: () => false };

function syncTransaction(connection: Database.Database): BrainTransaction {
  return {
    query<R>(text: string, params: readonly unknown[] = []) {
      const statement = connection.prepare(text);
      const rows = (statement.reader ? statement.all(...params) : []) as R[];
      if (!statement.reader) statement.run(...params);
      return { rows, rowCount: rows.length };
    },
    wrote: () => {},
    nested: () => {
      throw new Error('the journal double runs no nested transactions');
    },
  };
}

describe('the removed-page journal', () => {
  let directory: string;
  let db: NodeBrainDb;
  let brainId: string;

  const addBrain = async (): Promise<string> => {
    const id = randomUUID();
    await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [id, 'p']);
    return id;
  };
  const written = (): Promise<void> => db.transaction(() => undefined);
  const reopened = (id = brainId, options = nothingNamed) =>
    openRemovedDocsJournal(db, id, options);

  let runtimeLoggers: ReturnType<typeof setRuntimeLoggerFactory>;
  beforeAll(() => {
    runtimeLoggers = setRuntimeLoggerFactory(getLogger);
  });
  afterAll(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ok-removed-docs-journal-'));
    db = openNodeSqliteDb(join(directory, 'project.sqlite'));
    await applyLocalBrainMigrations(db);
    brainId = await addBrain();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  test('a deleted page and a renamed page are remembered after reopening', async () => {
    const journal = await reopened();
    journal.setDeleted(storedDocumentPath('gone.md'));
    journal.setRenamed(storedDocumentPath('old.md'), storedDocumentPath('new.md'));
    await written();

    const after = await reopened();
    expect(after.peek(storedDocumentPath('gone.md'))).toMatchObject({ kind: 'deleted' });
    expect(after.peek(storedDocumentPath('old.md'))).toMatchObject({
      kind: 'renamed',
      newDocumentPath: 'new.md',
    });
  });

  test('a page created again at a removed name is forgotten after reopening', async () => {
    const journal = await reopened();
    journal.setDeleted(storedDocumentPath('back.md'));
    journal.setRenamed(storedDocumentPath('moved.md'), storedDocumentPath('elsewhere.md'));
    journal.delete(storedDocumentPath('back.md'));
    journal.delete(storedDocumentPath('moved.md'));
    await written();

    const after = await reopened();
    expect(after.has(storedDocumentPath('back.md'))).toBe(false);
    expect(after.has(storedDocumentPath('moved.md'))).toBe(false);
  });

  test('an entry evicted at capacity does not come back after reopening', async () => {
    const journal = await reopened(brainId, { ...nothingNamed, capacity: 2 });
    journal.setDeleted(storedDocumentPath('first.md'));
    journal.setDeleted(storedDocumentPath('second.md'));
    journal.setDeleted(storedDocumentPath('third.md'));
    await written();

    expect((await reopened()).entries().map(([name]) => name)).toEqual(['second.md', 'third.md']);
  });

  test('a name the brain has registered again is not restored as removed', async () => {
    const journal = await reopened();
    journal.setDeleted(storedDocumentPath('restored.md'));
    journal.setDeleted(storedDocumentPath('still-gone.md'));
    await written();

    const after = await reopened(brainId, { isNamed: (path) => path === 'restored.md' });
    expect(after.has(storedDocumentPath('restored.md'))).toBe(false);
    expect(after.has(storedDocumentPath('still-gone.md'))).toBe(true);
  });

  test('each brain sharing a database sees only its own removed pages', async () => {
    const other = await addBrain();
    (await reopened()).setDeleted(storedDocumentPath('shared-name.md'));
    (await reopened(other)).setRenamed(
      storedDocumentPath('shared-name.md'),
      storedDocumentPath('moved.md'),
    );
    await written();

    expect((await reopened()).peek(storedDocumentPath('shared-name.md'))).toMatchObject({
      kind: 'deleted',
    });
    expect((await reopened(other)).peek(storedDocumentPath('shared-name.md'))).toMatchObject({
      kind: 'renamed',
      newDocumentPath: 'moved.md',
    });
  });

  test('on a database that gates output on its writes, a removal is stored before the change returns', async () => {
    const connection = new Database(join(directory, 'project.sqlite'));
    try {
      const gated: BrainDb = Object.assign(Object.create(db), {
        outputGateTransaction: <T>(fn: (tx: BrainTransaction) => T): T =>
          connection.transaction(() => fn(syncTransaction(connection)))(),
      });
      const journal = await openRemovedDocsJournal(gated, brainId, nothingNamed);
      journal.setDeleted(storedDocumentPath('gone.md'));
      expect(
        connection
          .prepare('SELECT kind FROM removed_docs_journal WHERE brain_id = ? AND doc_name = ?')
          .get(brainId, 'gone.md'),
      ).toEqual({ kind: 'deleted' });
    } finally {
      connection.close();
    }
  });

  test('on a gated database, a removal whose write throws does not fail the change and is saved by the next one', async () => {
    const warn = vi.spyOn(getLogger('sqlite-storage:removed-docs'), 'warn');
    const open = new Database(join(directory, 'project.sqlite'));
    const closed = new Database(join(directory, 'project.sqlite'));
    closed.close();
    let connection = closed;
    try {
      const gated: BrainDb = Object.assign(Object.create(db), {
        outputGateTransaction: <T>(fn: (tx: BrainTransaction) => T): T =>
          connection.transaction(() => fn(syncTransaction(connection)))(),
      });
      const journal = await openRemovedDocsJournal(gated, brainId, nothingNamed);
      expect(() => journal.setDeleted(storedDocumentPath('lost.md'))).not.toThrow();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ brainId, path: 'lost.md', kind: 'deleted' }),
        expect.any(String),
      );

      connection = open;
      journal.setRenamed(storedDocumentPath('moved.md'), storedDocumentPath('elsewhere.md'));
    } finally {
      open.close();
    }

    const after = await reopened();
    expect(after.peek(storedDocumentPath('lost.md'))).toMatchObject({ kind: 'deleted' });
    expect(after.peek(storedDocumentPath('moved.md'))).toMatchObject({
      kind: 'renamed',
      newDocumentPath: 'elsewhere.md',
    });
  });

  test('a removal whose write failed is saved by the next change, and the failure names the brain and kind', async () => {
    const warn = vi.spyOn(getLogger('sqlite-storage:removed-docs'), 'warn');
    let refuseNext = false;
    const flaky: BrainDb = Object.assign(Object.create(db), {
      transaction: <T>(
        fn: (tx: BrainTransaction) => T,
        options?: BrainTransactionOptions,
      ): Promise<T> => {
        if (!refuseNext) return db.transaction((tx) => fn(tx) as never, options);
        refuseNext = false;
        return Promise.reject(new Error('the disk is full'));
      },
    });
    const journal = await openRemovedDocsJournal(flaky, brainId, nothingNamed);
    refuseNext = true;
    journal.setDeleted(storedDocumentPath('lost.md'));
    await written();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ brainId, path: 'lost.md', kind: 'deleted' }),
      expect.any(String),
    );

    journal.setRenamed(storedDocumentPath('moved.md'), storedDocumentPath('elsewhere.md'));
    await written();

    const after = await reopened();
    expect(after.peek(storedDocumentPath('lost.md'))).toMatchObject({ kind: 'deleted' });
    expect(after.peek(storedDocumentPath('moved.md'))).toMatchObject({
      kind: 'renamed',
      newDocumentPath: 'elsewhere.md',
    });
  });
});
