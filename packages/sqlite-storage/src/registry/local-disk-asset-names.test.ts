import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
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

async function projectedRegistry(): Promise<SqliteDocRegistry> {
  const brainId = randomUUID();
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
    tx.query(
      `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, 'g', 1, 'active', '/fixture')`,
      [randomUUID(), brainId],
    );
  });
  const registry = await createSqliteDocRegistry({ db, brainId });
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

test('a space before an extension is preserved and backslashes are refused', async () => {
  const registry = await projectedRegistry();

  expect(
    await exec(registry, { createdAssets: [{ from: 'img/chart.png', to: 'img/trail .png' }] }),
  ).toBe('committed');
  expect(
    await exec(registry, { renamedAssets: [{ from: 'img/chart.png', to: 'img/a\\b.png' }] }),
  ).toMatchObject({ reason: 'invalid-name', subject: 'img/a\\b.png' });
  expect(storedFiles(registry)).toEqual(['img/chart.png', 'img/logo.png', 'img/trail .png']);
});

test('all hosts refuse new copies and renames that Windows cannot store', async () => {
  const registry = await projectedRegistry();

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

test('catalog renames refuse an invalid destination even within a reserved folder', async () => {
  const registry = await projectedRegistry();
  const from = storedDocumentPath('notes/page.md');
  expect(await registry.create(from, attribution)).toMatchObject({ ok: true });
  for (const to of ['aux/name.md', '.openknowledge/CON.md']) {
    expect(
      await exec(registry, { renamedDocs: [{ from, to: storedDocumentPath(to) }] }),
    ).toMatchObject({ reason: 'invalid-name', subject: to });
  }
  for (const to of ['aux', '.openknowledge/CON']) {
    expect(await exec(registry, { renamedFolders: [{ from: 'notes', to }] })).toMatchObject({
      reason: 'invalid-name',
      subject: to,
    });
  }
  expect(registry.resolvePath(from)).toBeDefined();
});

test('direct SQLite writes preserve names and reject collisions and nonportable destinations', async () => {
  const registry = await projectedRegistry();
  const path = storedDocumentPath('a/b.md');
  const first = await registry.create(path, attribution);
  expect(first).toMatchObject({ ok: true, path });
  expect(await registry.create(path, attribution)).toMatchObject({
    ok: false,
    reason: 'duplicate',
  });
  expect(await registry.create(storedDocumentPath('meeting:notes.md'), attribution)).toMatchObject({
    ok: false,
    reason: 'invalid-name',
  });
  expect(await registry.createFolder({ path: 'aux', attribution })).toMatchObject({
    ok: false,
    reason: 'invalid-name',
  });
  expect(
    await registry.rename({
      scope: 'doc',
      from: path,
      to: storedDocumentPath('aux/b.md'),
      attribution,
    }),
  ).toMatchObject({ ok: false, reason: 'invalid-name' });
  expect(registry.resolvePath(path)).toMatchObject(first);
});

test('new stored files and their parent folders use portable names', async () => {
  const registry = await projectedRegistry();
  for (const [folder, filename] of [
    ['img', 'what?.pdf'],
    ['aux', 'x.png'],
  ] as const) {
    expect(
      await registry.createAsset({
        folder,
        filename,
        ext: 'png',
        sha256: 'b'.repeat(64),
        byteLength: 1,
        contentType: 'image/png',
        uploadedBy: 'tester',
        uploadedVia: 'local-disk-names',
        now: new Date(10),
      }),
    ).toMatchObject({ ok: false, reason: 'invalid-name' });
  }
  expect(storedFiles(registry)).toEqual(['img/chart.png', 'img/logo.png']);
});
