import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostNameRules } from '@inkeep/openknowledge-core/asset-naming';
import type {
  ExecCatalogPlan,
  ExecCatalogRequest,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'local-disk-names', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let marker = 0;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-local-disk-asset-names-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function projectedRegistry(localDiskNameRules: HostNameRules): Promise<SqliteDocRegistry> {
  const brainId = randomUUID();
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
    tx.query(
      `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, 'g', 1, 'active', '/fixture')`,
      [randomUUID(), brainId],
    );
  });
  const registry = await createSqliteDocRegistry({ db, brainId, localDiskNameRules });
  for (const filename of ['logo.png', 'chart.png']) {
    expect(
      await registry.createAsset({
        folder: 'img',
        filename,
        ext: 'png',
        sha256: (marker++).toString(16).padStart(64, '0'),
        byteLength: 1,
        contentType: 'image/png',
        uploadedBy: 'tester',
        uploadedVia: 'local-disk-names',
        now: new Date(10),
      }),
    ).toMatchObject({ ok: true });
  }
  return registry;
}

function exec(
  registry: SqliteDocRegistry,
  request: Partial<ExecCatalogRequest>,
): Promise<Omit<Extract<ExecCatalogPlan, { ok: false }>, 'ok'> | 'committed'> {
  return registry.runExecCommit(
    async (plan) => {
      if (!plan.ok) {
        const { ok: _refused, ...refusal } = plan;
        return refusal;
      }
      await db.transaction((conn) => plan.sql(conn as never));
      plan.settle();
      return 'committed' as const;
    },
    {
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      createdFolders: [],
      createdDocs: [],
      createdAssets: [],
      attribution,
      ...request,
    },
  );
}

function storedFiles(registry: SqliteDocRegistry): string[] {
  return registry
    .folderGraph()
    .flatMap((node) => node.assets ?? [])
    .map((asset) => asset.path)
    .sort();
}

test('on a Mac or Linux folder a file renamed or copied to a name only Windows refuses keeps that name', async () => {
  const registry = await projectedRegistry('posix');

  expect(
    await exec(registry, { renamedAssets: [{ from: 'img/logo.png', to: 'img/prn.png' }] }),
  ).toBe('committed');
  expect(
    await exec(registry, { createdAssets: [{ from: 'img/chart.png', to: 'img/trail .png' }] }),
  ).toBe('committed');
  expect(
    await exec(registry, { renamedAssets: [{ from: 'img/chart.png', to: 'img/a\\b.png' }] }),
  ).toMatchObject({ reason: 'invalid-name', subject: 'img/a\\b.png' });
  expect(storedFiles(registry)).toEqual(['img/chart.png', 'img/prn.png', 'img/trail .png']);
});

test('on a Windows folder a file renamed or copied to a name Windows refuses is refused with its reason', async () => {
  const registry = await projectedRegistry('windows');

  for (const to of ['img/prn.png', 'img/What?.png', 'img/a:b.png', 'img/dot.png.']) {
    expect(await exec(registry, { renamedAssets: [{ from: 'img/logo.png', to }] })).toMatchObject({
      reason: 'invalid-name',
      subject: to,
    });
    expect(await exec(registry, { createdAssets: [{ from: 'img/chart.png', to }] })).toMatchObject({
      reason: 'invalid-name',
      subject: to,
    });
  }
  expect(storedFiles(registry)).toEqual(['img/chart.png', 'img/logo.png']);
});
