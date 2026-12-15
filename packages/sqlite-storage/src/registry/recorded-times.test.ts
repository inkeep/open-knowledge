import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import type { ExecCatalogRequest } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'recorded-times-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let tick: number;

function clock(): number {
  tick += 1;
  return tick;
}

beforeEach(async () => {
  tick = Date.now();
  directory = mkdtempSync(join(tmpdir(), 'ok-recorded-times-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: clock });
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

function plainTimes() {
  const times = registry.recordedTimes();
  return {
    folders: Object.fromEntries(times.folders),
    documents: Object.fromEntries(times.documents),
    files: Object.fromEntries(times.files),
    links: Object.fromEntries(times.links),
  };
}

async function storedTimesAfterReload() {
  await registry.enumerate();
  return plainTimes();
}

async function createFile(folder: string, filename: string): Promise<void> {
  const created = await registry.createAsset({
    folder,
    filename,
    ext: '.png',
    sha256: randomUUID().replaceAll('-', '').repeat(2),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'recorded-times-test',
    now: new Date(10),
  });
  if (!created.ok) throw new Error(`file setup failed: ${created.reason}`);
}

async function reserveUpload(filename: string): Promise<void> {
  const now = clock();
  const reserved = await registry.reserveUpload({
    assertCurrent() {},
    uploadId: randomUUID(),
    now,
    expiresAt: now + 60_000,
    hardExpiresAt: now + 600_000,
    declaredSize: 3,
    declaredContentType: 'video/mp4',
    declaredExt: 'mp4',
    mode: 'single',
    partSize: 3,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: undefined,
    idempotencyKey: undefined,
    requestHash: randomUUID(),
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: { kind: 'create', assetId: randomUUID(), folder: '', filename, sha256Claim: undefined },
  });
  if (reserved.kind !== 'created') throw new Error(`upload setup failed: ${reserved.kind}`);
}

async function commit(request: Partial<ExecCatalogRequest>): Promise<void> {
  await registry.runExecCommit(
    async (plan) => {
      if (!plan.ok) throw new Error(`exec plan refused: ${plan.reason}`);
      await db.transaction((conn) => plan.sql(conn as never));
      plan.settle();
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

test('answers, for every folder, document, file and link, the creation time its row stores', async () => {
  const startedAt = tick;
  expect(await registry.createFolder({ path: 'guides', attribution })).toMatchObject({ ok: true });
  expect(await registry.create(storedDocumentPath('guides/start.md'), attribution)).toMatchObject({
    ok: true,
  });
  expect(
    await registry.create(storedDocumentPath('notes/deep/plan.md'), attribution),
  ).toMatchObject({ ok: true });
  await createFile('media/raw', 'logo.png');
  await reserveUpload('clip.mp4');
  expect(
    await registry.createSymlink({ path: 'start.md', target: 'guides/start.md', attribution }),
  ).toMatchObject({ ok: true });
  await commit({
    createdFolders: ['made'],
    createdDocs: [storedDocumentPath('made/by-exec.md')],
    createdAssets: [{ from: 'media/raw/logo.png', to: 'made/copy.png' }],
    createdSymlinks: [{ path: 'made/link.md', target: 'by-exec.md', targetKind: 'page', hops: 1 }],
  });
  const finishedAt = tick;

  const held = plainTimes();

  expect(Object.keys(held.folders).sort()).toEqual([
    'guides',
    'made',
    'media',
    'media/raw',
    'notes',
    'notes/deep',
  ]);
  expect(Object.keys(held.documents).sort()).toEqual([
    'guides/start.md',
    'made/by-exec.md',
    'notes/deep/plan.md',
  ]);
  expect(Object.keys(held.files).sort()).toEqual([
    'clip.mp4',
    'made/copy.png',
    'media/raw/logo.png',
  ]);
  expect(Object.keys(held.links).sort()).toEqual(['made/link.md', 'start.md']);
  for (const time of Object.values({
    ...held.folders,
    ...held.documents,
    ...held.files,
    ...held.links,
  })) {
    expect(time).toBeGreaterThanOrEqual(startedAt);
    expect(time).toBeLessThanOrEqual(finishedAt);
  }
  expect(await storedTimesAfterReload()).toEqual(held);
});

test('keeps an entry’s creation time when it is renamed, moved, or restored from the trash', async () => {
  expect(await registry.create(storedDocumentPath('draft.md'), attribution)).toMatchObject({
    ok: true,
  });
  expect(await registry.createFolder({ path: 'archive', attribution })).toMatchObject({ ok: true });
  await createFile('', 'diagram.png');
  expect(
    await registry.createSymlink({ path: 'shortcut.md', target: 'draft.md', attribution }),
  ).toMatchObject({ ok: true });
  await db.query('UPDATE docs SET created_at = ?', [1_700_000_000_001]);
  await db.query('UPDATE folders SET created_at = ?', [1_700_000_000_002]);
  await db.query('UPDATE assets SET created_at = ?', [1_700_000_000_003]);
  await db.query('UPDATE symlinks SET created_at = ?', [1_700_000_000_004]);
  await registry.enumerate();

  expect(
    await registry.rename({
      scope: 'doc',
      from: storedDocumentPath('draft.md'),
      to: storedDocumentPath('archive/final.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await registry.renameAssetRecord({
      fromPath: 'diagram.png',
      toPath: 'archive/diagram.png',
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await registry.renameSymlink({ from: 'shortcut.md', to: 'archive/shortcut.md', attribution }),
  ).toMatchObject({ ok: true });
  const deleted = await registry.deleteAssetRecord({ path: 'archive/diagram.png', attribution });
  if (!deleted.ok || deleted.trashEntryId === undefined) throw new Error('delete setup failed');
  expect(
    await registry.restoreTrashEntry({ entryId: deleted.trashEntryId, attribution }),
  ).toMatchObject({ ok: true });

  const expected = {
    folders: { archive: 1_700_000_000_002 },
    documents: { 'archive/final.md': 1_700_000_000_001 },
    files: { 'archive/diagram.png': 1_700_000_000_003 },
    links: { 'archive/shortcut.md': 1_700_000_000_004 },
  };
  expect(plainTimes()).toEqual(expected);
  expect(await storedTimesAfterReload()).toEqual(expected);
});
