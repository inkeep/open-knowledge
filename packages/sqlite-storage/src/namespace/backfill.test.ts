import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry } from '../registry/registry.ts';
import { ensureNamespaceSortKeys } from './backfill.ts';
import { NAMESPACE_SORT_KEY_VERSION } from './sort-key.ts';

const directories: string[] = [];
const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ok-namespace-backfill-'));
  directories.push(directory);
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  handles.push(db);
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  await createSqliteDocRegistry({ db, brainId });
  return { db, projectId: brainId };
}

describe('ensureNamespaceSortKeys', () => {
  test('fills missing keys in bounded batches and records the durable version', async () => {
    const { db, projectId: brainId } = await fixture();
    await db.query(`INSERT INTO folders(folder_id, brain_id, name) VALUES(?, ?, ?), (?, ?, ?)`, [
      'folder-10',
      brainId,
      'Folder10',
      'folder-2',
      brainId,
      'Folder2',
    ]);
    await ensureNamespaceSortKeys(db, brainId);
    const rows = await db.query<{
      name: string;
      sort_key: Uint8Array | null;
      sort_lower_rank: number | null;
      sort_upper_rank: number | null;
    }>('SELECT name, sort_key, sort_upper_rank, sort_lower_rank FROM folders ORDER BY sort_key');
    expect(rows.rows.map((row) => row.name)).toEqual(['Folder2', 'Folder10']);
    expect(rows.rows.every((row) => row.sort_key !== null)).toBe(true);
    expect(rows.rows.every((row) => row.sort_upper_rank === 0 && row.sort_lower_rank === 2)).toBe(
      true,
    );
    const brain = await db.query<{ namespace_sort_key_version: number }>(
      'SELECT namespace_sort_key_version FROM brains WHERE brain_id = ?',
      [brainId],
    );
    expect(brain.rows[0]?.namespace_sort_key_version).toBe(NAMESPACE_SORT_KEY_VERSION);
  });

  test('refuses a database written by a newer sort-key implementation', async () => {
    const { db, projectId: brainId } = await fixture();
    await db.query('UPDATE brains SET namespace_sort_key_version = ? WHERE brain_id = ?', [
      NAMESPACE_SORT_KEY_VERSION + 1,
      brainId,
    ]);
    await expect(ensureNamespaceSortKeys(db, brainId)).rejects.toThrow(/newer than supported/);
  });
});
