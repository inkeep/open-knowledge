import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type MovingJournalRecord, SqliteByteJournalRecords } from './byte-journal-records.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';

describe('byte journal records', () => {
  let directory: string;
  let db: NodeBrainDb;
  let brainId: string;
  let records: SqliteByteJournalRecords;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ok-byte-journal-records-'));
    db = openNodeSqliteDb(join(directory, 'project.sqlite'));
    await applyLocalBrainMigrations(db);
    brainId = randomUUID();
    await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'p']);
    records = new SqliteByteJournalRecords(db, brainId);
  });

  afterEach(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const insertRaw = async (columns: Record<string, string | number | null>) => {
    const row: Record<string, string | number | null> = {
      journal_id: randomUUID(),
      brain_id: brainId,
      asset_id: 'asset-1',
      deleted_at: null,
      origin_path: 'media/a.png',
      stage: 'moving',
      stored_leaf: 'a.png',
      moved_at: 10,
      ...columns,
    };
    const names = Object.keys(row);
    await db.query(
      `INSERT INTO local_byte_journal (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
      Object.values(row),
    );
    return String(row.journal_id);
  };

  const moving = (overrides: Partial<MovingJournalRecord> = {}): MovingJournalRecord =>
    ({
      journalId: randomUUID(),
      assetId: 'asset-1',
      deletedAt: null,
      originPath: 'media/a.png',
      stage: 'moving',
      storedLeaf: 'a.png',
      sourceIdentity: '1:2',
      restoreIdentity: null,
      byteLength: 3,
      movedAt: 10,
      ...overrides,
    }) as MovingJournalRecord;

  test.each([
    ['a stage outside moving and held', { stage: 'restored' }],
    ['a moving row that names a return', { restore_identity: '1:2' }],
    ['a held unbound row that still names its source', { stage: 'held', source_identity: '1:2' }],
    [
      'a held bound row that still names its source',
      { stage: 'held', deleted_at: 5, source_identity: '1:2' },
    ],
    ['a negative size', { byte_length: -1 }],
  ])('a row with %s is refused', async (_label, columns) => {
    await expect(insertRaw(columns)).rejects.toThrow(/CHECK constraint failed/);
  });

  test.each([
    ['a pending attachment', {}],
    ['a moving bound attachment that names its source', { deleted_at: 5, source_identity: '1:2' }],
    [
      'a held bound attachment that names its return',
      { stage: 'held', deleted_at: 5, restore_identity: '1:2' },
    ],
  ])('a row for %s is accepted', async (_label, columns) => {
    await expect(insertRaw(columns)).resolves.toEqual(expect.any(String));
  });

  test('one attachment has at most one pending row and one row per delete', async () => {
    await insertRaw({});
    await expect(insertRaw({})).rejects.toThrow(/UNIQUE constraint failed/);
    await insertRaw({ deleted_at: 5 });
    await expect(insertRaw({ deleted_at: 5 })).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(insertRaw({ deleted_at: 6 })).resolves.toEqual(expect.any(String));
  });

  test('a row reads back as it was inserted', async () => {
    const record = moving({ deletedAt: 5 });
    await records.insert(record);
    expect(await records.get(record.journalId)).toEqual(record);
    expect(await records.list()).toEqual([record]);
  });

  test('a row turns held only from moving, and forgets its source when it does', async () => {
    const record = moving();
    await records.insert(record);
    await records.markHeld(record.journalId);
    expect(await records.get(record.journalId)).toMatchObject({
      stage: 'held',
      sourceIdentity: null,
    });
    await expect(records.markHeld(record.journalId)).rejects.toThrow(
      `Byte journal row ${record.journalId} is held, not moving`,
    );
    const missing = randomUUID();
    await expect(records.markHeld(missing)).rejects.toThrow(
      `Byte journal row ${missing} is not recorded`,
    );
  });

  test('a row binds only once it is held, and only once', async () => {
    const record = moving();
    await records.insert(record);
    await expect(records.bind(record.journalId, 20)).rejects.toThrow(
      `Byte journal row ${record.journalId} is moving, not held`,
    );
    await records.markHeld(record.journalId);
    await records.bind(record.journalId, 20);
    expect(await records.entry('asset-1', 20)).toMatchObject({
      journalId: record.journalId,
      deletedAt: 20,
    });
    await expect(records.bind(record.journalId, 21)).rejects.toThrow(
      `Byte journal row ${record.journalId} is already bound`,
    );
  });

  test('a held row moves to a later delete only from the delete it is bound to', async () => {
    const record = moving({ deletedAt: 5 });
    await records.insert(record);
    await expect(records.rebind(record.journalId, 5, 9)).rejects.toThrow(
      `Byte journal row ${record.journalId} is moving, not held`,
    );
    await records.markHeld(record.journalId);
    await expect(records.rebind(record.journalId, 4, 9)).rejects.toThrow(
      `Byte journal row ${record.journalId} is not bound to 4`,
    );
    await records.rebind(record.journalId, 5, 9);
    expect(await records.entry('asset-1', 5)).toBe(undefined);
    expect(await records.entry('asset-1', 9)).toMatchObject({ journalId: record.journalId });
  });

  test('a return is recorded only on a held row', async () => {
    const record = moving({ deletedAt: 5 });
    await records.insert(record);
    await expect(records.expectRestoreIdentity(record.journalId, '3:4')).rejects.toThrow(
      `Byte journal row ${record.journalId} is moving, not held`,
    );
    await records.markHeld(record.journalId);
    await records.expectRestoreIdentity(record.journalId, '3:4');
    expect(await records.get(record.journalId)).toMatchObject({ restoreIdentity: '3:4' });
  });

  test('the catalog state of a bound row follows the attachment it names', async () => {
    const record = moving({ deletedAt: 5 });
    await records.insert(record);
    await records.markHeld(record.journalId);
    const bound = { ...record, stage: 'held' as const, deletedAt: 5 };
    expect(await records.catalogState(bound, 100)).toEqual({ kind: 'erased' });
    await db.query(`INSERT INTO folders (folder_id, brain_id, name) VALUES ('parent', ?, 'docs')`, [
      brainId,
    ]);
    await db.query(
      `INSERT INTO assets (asset_id, brain_id, parent_folder_id, name, name_fold, ext, sha256,
         byte_length, content_type, uploaded_by, deleted_at, restorable_until)
       VALUES ('asset-1', ?, 'parent', 'map.png', 'map.png', 'png', ?, 3, 'image/png', 'u', 5, 200)`,
      [brainId, 'a'.repeat(64)],
    );
    expect(await records.catalogState(bound, 100)).toEqual({ kind: 'restorable' });
    expect(await records.catalogState(bound, 200)).toEqual({ kind: 'due' });
    await db.query(`UPDATE assets SET deleted_at = 6 WHERE asset_id = 'asset-1'`);
    expect(await records.catalogState(bound, 100)).toEqual({ kind: 'redeleted', deletedAt: 6 });
    await db.query(
      `UPDATE assets SET deleted_at = NULL, restorable_until = NULL WHERE asset_id = 'asset-1'`,
    );
    expect(await records.catalogState(bound, 100)).toEqual({
      kind: 'live',
      path: 'docs/map.png',
    });
  });

  test('a removed attachment reads as live, deleted and restorable, deleted and due, or erased', async () => {
    expect(await records.removedState('asset-1', 100)).toEqual({ kind: 'erased' });
    await db.query(
      `INSERT INTO assets (asset_id, brain_id, name, name_fold, ext, sha256, byte_length,
         content_type, uploaded_by)
       VALUES ('asset-1', ?, 'map.png', 'map.png', 'png', ?, 3, 'image/png', 'u')`,
      [brainId, 'a'.repeat(64)],
    );
    expect(await records.removedState('asset-1', 100)).toEqual({ kind: 'live' });
    await db.query(
      `UPDATE assets SET deleted_at = 5, restorable_until = 200 WHERE asset_id = 'asset-1'`,
    );
    expect(await records.removedState('asset-1', 100)).toEqual({
      kind: 'deleted',
      deletedAt: 5,
      restorable: true,
    });
    expect(await records.removedState('asset-1', 200)).toEqual({
      kind: 'deleted',
      deletedAt: 5,
      restorable: false,
    });
  });

  test('an entry is the row of its attachment bound to its delete time', async () => {
    const first = moving({ assetId: 'asset-1', deletedAt: 5 });
    const second = moving({ assetId: 'asset-2', deletedAt: 5 });
    const other = moving({ assetId: 'asset-3', deletedAt: 6 });
    const pending = moving({ assetId: 'asset-4' });
    for (const record of [first, second, other, pending]) await records.insert(record);
    expect(await records.entry('asset-1', 5)).toMatchObject({ journalId: first.journalId });
    expect(await records.entry('asset-2', 5)).toMatchObject({ journalId: second.journalId });
    expect(await records.entry('asset-2', 6)).toBe(undefined);
  });

  test('a row of another brain is not read', async () => {
    const record = moving();
    await records.insert(record);
    expect(await new SqliteByteJournalRecords(db, randomUUID()).get(record.journalId)).toBe(
      undefined,
    );
  });
});
