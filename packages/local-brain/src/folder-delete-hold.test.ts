import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isContentTrashPutError } from '@inkeep/openknowledge-server';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { folderDeleteHold } from './folder-delete-hold.ts';

let directory: string;
let db: NodeProjectDb;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ok-folder-delete-hold-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalProjectMigrations(db);
});

afterEach(async () => {
  db.close();
  await rm(directory, { recursive: true, force: true });
});

function holdWith(unsettled: 'file-conflict' | undefined, held: string[], released: string[] = []) {
  return folderDeleteHold({
    db,
    projectId: randomUUID(),
    bindingId: randomUUID(),
    files: { unsettledReason: async () => unsettled },
    assets: {
      hold: async (path) => {
        held.push(path);
        return () => {
          released.push(path);
        };
      },
    },
  });
}

test('a folder delete is refused while the brain’s files are still settling, names why, and holds nothing', async () => {
  const held: string[] = [];

  const refusal = await holdWith('file-conflict', held)('media').catch((error: unknown) => error);

  expect(isContentTrashPutError(refusal)).toBe(true);
  expect(refusal).toMatchObject({
    cause: { name: 'ContentTrashUnsettledError', reason: 'file-conflict' },
  });
  expect(held).toEqual([]);
});

test('a folder delete in a settled brain with nothing moving out holds the folder in the asset lane and hands back that hold’s release', async () => {
  const held: string[] = [];
  const released: string[] = [];

  const release = await holdWith(undefined, held, released)('media');

  expect(held).toEqual(['media']);
  expect(released).toEqual([]);
  release();
  expect(released).toEqual(['media']);
});
