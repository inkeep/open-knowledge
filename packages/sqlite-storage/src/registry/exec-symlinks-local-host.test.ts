import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'exec-links', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let brainId: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-exec-links-local-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function openRegistry(
  bound: boolean,
  localDiskNameRules?: 'posix' | 'windows',
): Promise<SqliteDocRegistry> {
  if (bound)
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
      tx.query(
        `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
        VALUES (?, ?, 'g', 1, 'active', '/fixture')`,
        [randomUUID(), brainId],
      );
    });
  return createSqliteDocRegistry({
    db,
    brainId,
    ...(localDiskNameRules === undefined ? {} : { localDiskNameRules }),
  });
}

function planLink(registry: SqliteDocRegistry, path = 'notes') {
  return registry.planExecCatalog({
    origin: 'exec',
    deletedDocs: [],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [],
    createdAssets: [],
    createdSymlinks: [{ path, target: 'missing', targetKind: 'unknown', hops: 1 }],
    attribution,
  });
}

test('an exec link create plans on a brain kept in a local folder', async () => {
  expect(planLink(await openRegistry(true))).toMatchObject({ ok: true });
});

test('the same exec link create plans on a brain with no local folder', async () => {
  expect(planLink(await openRegistry(false))).toMatchObject({ ok: true });
});

test('an exec link create whose name the local disk cannot hold is refused as an invalid name', async () => {
  const registry = await openRegistry(true, 'windows');
  expect(planLink(registry, 'aux')).toEqual({ ok: false, reason: 'invalid-name', subject: 'aux' });
  expect(planLink(registry, 'notes')).toMatchObject({ ok: true });
});
