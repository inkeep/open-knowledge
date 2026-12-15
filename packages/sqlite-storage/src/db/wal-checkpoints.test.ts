import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';
import { BULK_WRITE_CHECKPOINT_PAGES, raiseWalCheckpointSize } from './wal-checkpoints.ts';

let dir: string;
let file: string;
let db: NodeBrainDb;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ok-wal-checkpoints-'));
  file = join(dir, 'project.sqlite');
  db = openNodeSqliteDb(file);
  await db.query('CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)');
});

afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const checkpointSize = async (): Promise<number | undefined> =>
  (await db.query<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')).rows[0]
    ?.wal_autocheckpoint;

const writeNotes = async (): Promise<void> => {
  for (let note = 0; note < 50; note += 1)
    await db.query('INSERT INTO notes(body) VALUES(?)', ['x'.repeat(4_096)]);
};

test('a raised checkpoint size holds until it is restored, and the restore empties the write-ahead log', async () => {
  const restore = await raiseWalCheckpointSize(db, { phase: 'test' });
  expect(await checkpointSize()).toBe(BULK_WRITE_CHECKPOINT_PAGES);
  await writeNotes();
  expect((await stat(`${file}-wal`)).size).toBeGreaterThan(0);

  await restore();

  expect(await checkpointSize()).toBe(1_000);
  expect((await stat(`${file}-wal`)).size).toBe(0);
});

test('a restore that cannot reset the size still empties the write-ahead log', async () => {
  const restore = await raiseWalCheckpointSize(
    {
      query<R>(text: string, params?: readonly unknown[]) {
        return text === 'PRAGMA wal_autocheckpoint = 1000'
          ? Promise.reject(new Error('database is locked'))
          : db.query<R>(text, params);
      },
    },
    { phase: 'test' },
  );
  await writeNotes();

  await restore();

  expect(await checkpointSize()).toBe(BULK_WRITE_CHECKPOINT_PAGES);
  expect((await stat(`${file}-wal`)).size).toBe(0);
});
