import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ExecCatalogRequest } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'trash-batch-test', summary: undefined };
const T0 = 1_800_000_000_000;

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let now = T0;

beforeEach(async () => {
  now = T0;
  directory = mkdtempSync(join(tmpdir(), 'ok-trash-batch-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => now });
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({
    db,
    brainId: randomUUID(),
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function page(name: DocumentPath): Promise<void> {
  const created = await registry.create(name, attribution);
  if (!created.ok) throw new Error(`create ${name} failed`);
}

async function upload(folder: string, filename: string): Promise<void> {
  const created = await registry.createAsset({
    folder,
    filename,
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: attribution.session,
    now: new Date(now),
  });
  if (!created.ok) throw new Error(`upload ${filename} failed: ${created.reason}`);
}

function commit(request: Partial<ExecCatalogRequest>): Promise<'committed' | string> {
  return registry.runExecCommit(
    async (plan) => {
      if (!plan.ok) return plan.reason;
      await db.transaction((conn) => plan.sql(conn as never));
      plan.settle();
      return 'committed' as const;
    },
    {
      origin: 'exec',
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

test('a batch that removes a folder and everything in it makes one folder entry', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/days/monday.md'));
  await upload('trip', 'map.png');

  expect(
    await commit({
      deletedDocs: [storedDocumentPath('trip/notes.md'), storedDocumentPath('trip/days/monday.md')],
      deletedAssets: ['trip/map.png'],
      deletedFolders: ['trip'],
    }),
  ).toBe('committed');

  const entries = await registry.listTrash();
  expect(entries.map(({ kind, path, fileCount }) => ({ kind, path, fileCount }))).toEqual([
    { kind: 'folder', path: 'trip', fileCount: 3 },
  ]);
  const [entry] = entries;
  if (entry === undefined) throw new Error('no entry');
  expect(await registry.restoreTrashEntry({ entryId: entry.id, attribution })).toMatchObject({
    ok: true,
    restoredPath: 'trip',
  });
  expect([...registry.list()].sort()).toEqual(['trip/days/monday.md', 'trip/notes.md']);
  expect(registry.resolveAssetPath('trip/map.png')).toBeDefined();
});

test('a batch that removes files on their own puts each in the trash', async () => {
  await page(storedDocumentPath('notes.md'));
  await upload('', 'map.png');

  expect(
    await commit({ deletedDocs: [storedDocumentPath('notes.md')], deletedAssets: ['map.png'] }),
  ).toBe('committed');

  expect(
    (await registry.listTrash()).map(({ kind, path, expiresAt, deletedAt }) => ({
      kind,
      path,
      lifetime: expiresAt - deletedAt,
    })),
  ).toEqual([
    { kind: 'asset', path: 'map.png', lifetime: CLOUD_TRASH_LIFETIME_MS },
    { kind: 'file', path: 'notes.md', lifetime: CLOUD_TRASH_LIFETIME_MS },
  ]);
});

test('a batch that asks for no trash deletes outside it', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('loose.md'));

  expect(
    await commit({
      deletes: 'none',
      deletedDocs: [storedDocumentPath('trip/notes.md'), storedDocumentPath('loose.md')],
      deletedFolders: ['trip'],
    }),
  ).toBe('committed');

  expect(await registry.listTrash()).toEqual([]);
});

test('a page that a staged file replaces is converted, not trashed', async () => {
  await page(storedDocumentPath('notes.md'));
  await registry.create(storedDocumentPath('config.json'), attribution);

  expect(
    await commit({
      deletedDocs: [storedDocumentPath('config.json'), storedDocumentPath('notes.md')],
      importedAssets: [
        {
          path: 'config.json',
          sha256: 'ab'.repeat(32),
          ext: '',
          byteLength: 3,
          contentType: 'text/plain',
          replacesDocument: storedDocumentPath('config.json'),
        },
      ],
    }),
  ).toBe('committed');

  expect((await registry.listTrash()).map((entry) => entry.path)).toEqual(['notes.md']);
});
