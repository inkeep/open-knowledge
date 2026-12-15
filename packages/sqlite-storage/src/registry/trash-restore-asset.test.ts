import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { assetStoredLeafOf } from './asset-records.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'restore-asset-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;
let clock: () => number;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-restore-deleted-asset-'));
  clock = Date.now;
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => clock() });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({
    db,
    brainId,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function upload(folder: string, filename: string, byte: string): Promise<string> {
  const created = await registry.createAsset({
    folder,
    filename,
    ext: '.png',
    sha256: byte.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'restore-asset-test',
    now: new Date(10),
  });
  if (!created.ok) throw new Error(`upload ${filename} failed: ${created.reason}`);
  return created.record.assetId;
}

async function remove(path: string, from: SqliteDocRegistry = registry): Promise<string> {
  const deleted = await from.deleteAssetRecord({ path, attribution });
  if (!deleted.ok || deleted.trashEntryId === undefined) throw new Error(`delete ${path} failed`);
  return deleted.trashEntryId;
}

function cloudRegistry(): Promise<SqliteDocRegistry> {
  return createSqliteDocRegistry({
    db,
    brainId,
    recordsAssetVersions: true,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
}

function liveAt(path: string): { readonly assetId: string; readonly sha256: string } | undefined {
  const record = registry.resolveAssetPath(path);
  return record === undefined ? undefined : { assetId: record.assetId, sha256: record.sha256 };
}

test('a deleted asset comes back at its path under the same id and bytes', async () => {
  const assetId = await upload('trip', 'map.png', 'ab');
  const entryId = await remove('trip/map.png');
  expect(entryId).toMatch(new RegExp(`^asset:${assetId}:\\d+$`));
  expect(liveAt('trip/map.png')).toBeUndefined();

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'trip/map.png',
  });
  expect(liveAt('trip/map.png')).toEqual({ assetId, sha256: 'ab'.repeat(32) });
  const events = await db.query<{ op: string; asset_id: string; to_name: string }>(
    "SELECT op, asset_id, to_name FROM catalog_events WHERE op = 'restore'",
  );
  expect(events.rows).toEqual([{ op: 'restore', asset_id: assetId, to_name: 'trip/map.png' }]);
});

test('a restored asset, executable bit and scan verdict included, reads as a fresh load of the catalog has it, and the restore announces the change', async () => {
  await upload('trip', 'map.png', 'ab');
  await db.query(
    "UPDATE assets SET executable = 1, scan_verdict = 'flagged' WHERE name = 'map.png'",
  );
  await registry.enumerate();
  const entryId = await remove('trip/map.png');
  let changes = 0;
  registry.onChange(() => {
    changes += 1;
  });

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    ok: true,
    state: 'restored',
  });
  expect(changes).toBeGreaterThan(0);
  const restored = {
    record: registry.resolveAssetPath('trip/map.png'),
    graph: registry.folderGraph(),
  };
  expect(restored.record).toMatchObject({ executable: true, scanVerdict: 'flagged' });
  await registry.enumerate();
  expect({
    record: registry.resolveAssetPath('trip/map.png'),
    graph: registry.folderGraph(),
  }).toStrictEqual(restored);
});

test('an asset whose name was taken comes back under the next free suffix and leaves the newcomer in place', async () => {
  const original = await upload('trip', 'map.png', 'ab');
  const entryId = await remove('trip/map.png');
  const newcomer = await upload('trip', 'map.png', 'cd');
  const sibling = await upload('trip', 'map-1.png', 'ef');

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'trip/map-2.png',
  });
  expect(liveAt('trip/map.png')).toEqual({ assetId: newcomer, sha256: 'cd'.repeat(32) });
  expect(liveAt('trip/map-1.png')?.assetId).toBe(sibling);
  expect(liveAt('trip/map-2.png')).toEqual({ assetId: original, sha256: 'ab'.repeat(32) });
});

test('a page or folder holding the name counts as taken', async () => {
  const original = await upload('', 'notes.png', 'ab');
  const entryId = await remove('notes.png');
  await registry.createFolder({ path: 'notes.png', attribution });

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    ok: true,
    restoredPath: 'notes-1.png',
  });
  expect(liveAt('notes-1.png')?.assetId).toBe(original);
});

test('an asset whose folder was renamed after the delete comes back inside the renamed folder', async () => {
  const assetId = await upload('trip', 'map.png', 'ab');
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  const entryId = await remove('trip/map.png');
  const renamed = await registry.rename({
    scope: 'subtree',
    from: 'trip',
    to: 'travel',
    attribution,
  });
  expect(renamed.ok).toBe(true);

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    ok: true,
    restoredPath: 'travel/map.png',
  });
  expect(liveAt('travel/map.png')?.assetId).toBe(assetId);
});

test('an asset whose 255-byte name was taken stays deleted, since every suffixed name is too long to store', async () => {
  const longName = `${'a'.repeat(251)}.png`;
  await upload('trip', longName, 'ab');
  const entryId = await remove(`trip/${longName}`);
  const newcomer = await upload('trip', longName, 'cd');

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toEqual({
    ok: false,
    reason: 'name-taken',
  });
  expect(liveAt(`trip/${longName}`)?.assetId).toBe(newcomer);
  expect(registry.folderGraph().flatMap((node) => node.assets ?? [])).toHaveLength(1);
});

test('an asset whose folder was renamed so it would land at a credentials path stays deleted', async () => {
  await upload('cfg/gh', 'hosts.yml', 'ab');
  await registry.create(storedDocumentPath('cfg/notes.md'), attribution);
  const entryId = await remove('cfg/gh/hosts.yml');
  expect(
    await registry.rename({ scope: 'subtree', from: 'cfg', to: '.config', attribution }),
  ).toMatchObject({ ok: true });

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toEqual({
    ok: false,
    reason: 'secret-path',
  });
  expect(liveAt('.config/gh/hosts.yml')).toBeUndefined();
  expect(liveAt('.config/gh/hosts-1.yml')).toBeUndefined();
});

test('a .key file, stored only as a zip container such as a Keynote deck, comes back', async () => {
  const assetId = await upload('talks', 'deck.key', 'ab');
  const entryId = await remove('talks/deck.key');

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'talks/deck.key',
  });
  expect(liveAt('talks/deck.key')?.assetId).toBe(assetId);
});

test('restoring again answers already-live with the current path and records one event', async () => {
  await upload('trip', 'map.png', 'ab');
  const entryId = await remove('trip/map.png');
  await upload('trip', 'map.png', 'cd');

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    state: 'restored',
    restoredPath: 'trip/map-1.png',
  });
  expect(await registry.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    ok: true,
    state: 'already-live',
    restoredPath: 'trip/map-1.png',
  });
  const events = await db.query<{ op: string }>(
    "SELECT op FROM catalog_events WHERE op = 'restore'",
  );
  expect(events.rows).toHaveLength(1);
});

test('an entry a later delete replaced is stale', async () => {
  clock = () => 1_800_000_000_000;
  await upload('trip', 'map.png', 'ab');
  const entryId = await remove('trip/map.png');
  await registry.restoreTrashEntry({ entryId, attribution });
  clock = () => 1_800_000_000_001;
  await remove('trip/map.png');

  expect(await registry.restoreTrashEntry({ entryId, attribution })).toEqual({
    ok: false,
    reason: 'stale',
  });
  expect(liveAt('trip/map.png')).toBeUndefined();
});

test('an unknown asset is not found', async () => {
  expect(
    await registry.restoreTrashEntry({ entryId: `asset:${randomUUID()}:1`, attribution }),
  ).toEqual({ ok: false, reason: 'not-found' });
});

test('a restore whose action authority is no longer current is refused and restores nothing', async () => {
  await upload('trip', 'map.png', 'ab');
  const entryId = await remove('trip/map.png');
  const revoked = {
    assertCurrent() {
      throw new Error('project access revoked');
    },
  };

  await expect(
    registry.restoreTrashEntry({ entryId, attribution, authority: revoked }),
  ).rejects.toThrow('project access revoked');
  expect(liveAt('trip/map.png')).toBeUndefined();
});

test('on a Cloud host, a file deleted before file history began comes back listing its current bytes as its one version', async () => {
  clock = () => 1_000;
  const assetId = await upload('trip', 'map.png', 'ab');
  clock = () => 2_000;
  const entryId = await remove('trip/map.png');
  const cloud = await cloudRegistry();
  expect((await cloud.listAssetVersionHistory({ assetId, limit: 10 })).items).toEqual([]);

  clock = () => 3_000;
  expect(
    await cloud.restoreTrashEntry({
      entryId,
      attribution: { ...attribution, actor: 'undoer' },
    }),
  ).toMatchObject({ ok: true, state: 'restored' });

  const record = cloud.resolveAssetPath('trip/map.png');
  if (record === undefined) throw new Error('the restored file is not live');
  const { items, nextBeforeSeq } = await cloud.listAssetVersionHistory({ assetId, limit: 10 });
  expect(nextBeforeSeq).toBeNull();
  expect(items).toEqual([
    expect.objectContaining({
      assetId,
      seq: 1,
      source: 'existing',
      restoredFromSeq: null,
      sha256: record.sha256,
      digestKind: record.digestKind,
      partSize: record.partSize,
      storedKey: assetStoredLeafOf(record),
      ext: record.ext,
      contentType: record.contentType,
      byteLength: record.byteLength,
      name: record.name,
      executable: record.executable,
      scanVerdict: record.scanVerdict,
      session: 'restore-asset-test',
      createdAt: 1_000,
    }),
  ]);
});

test('on a Cloud host, a revived file’s first version keeps the writer its latest content event recorded, or is unattributed when no event is left', async () => {
  clock = () => 1_000;
  const created = await registry.createAsset({
    folder: 'trip',
    filename: 'map.png',
    ext: 'png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'member-creator',
    uploadedVia: 'web',
    now: new Date(1_000),
  });
  if (!created.ok) throw new Error(`upload map.png failed: ${created.reason}`);
  clock = () => 1_500;
  const replaced = await registry.replaceAsset({
    assetId: created.record.assetId,
    expectedSha256: 'ab'.repeat(32),
    sha256: 'cd'.repeat(32),
    ext: 'png',
    byteLength: 3,
    contentType: 'image/png',
    replacedBy: 'agent-writer',
    replacedVia: 'mcp-run',
    writer: {
      principalId: 'member-writer',
      clientId: 'client-claude-code',
      connectionType: 'cloud_mcp',
      sessionId: 'chat-1',
      sessionName: 'Claude Code',
    },
  });
  expect(replaced.kind).toBe('replaced');
  await db.query(
    "UPDATE assets SET uploaded_by = 'member-creator', uploaded_via = 'web' WHERE asset_id = ?",
    [created.record.assetId],
  );
  const legacy = await registry.createAsset({
    folder: 'trip',
    filename: 'old.png',
    ext: 'png',
    sha256: 'ef'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'member-uploader',
    uploadedVia: undefined,
    now: new Date(1_500),
  });
  if (!legacy.ok) throw new Error(`upload old.png failed: ${legacy.reason}`);
  await db.query("DELETE FROM catalog_events WHERE asset_id = ? AND op IN ('create', 'replace')", [
    legacy.record.assetId,
  ]);
  clock = () => 2_000;
  const entryIds = [await remove('trip/map.png'), await remove('trip/old.png')];
  const cloud = await cloudRegistry();
  for (const assetId of [created.record.assetId, legacy.record.assetId])
    expect((await cloud.listAssetVersionHistory({ assetId, limit: 10 })).items).toEqual([]);

  clock = () => 3_000;
  for (const entryId of entryIds)
    expect(
      await cloud.restoreTrashEntry({
        entryId,
        attribution: { actor: 'member-undoer', session: 'undo-session', summary: undefined },
      }),
    ).toMatchObject({ ok: true, state: 'restored' });

  const credits = async (assetId: string) =>
    (await cloud.listAssetVersionHistory({ assetId, limit: 10 })).items.map(
      ({
        seq,
        source,
        principalId,
        actorClientId,
        actorConnectionType,
        actorSessionName,
        session,
      }) => ({
        seq,
        source,
        principalId,
        actorClientId,
        actorConnectionType,
        actorSessionName,
        session,
      }),
    );
  expect(await credits(created.record.assetId)).toEqual([
    {
      seq: 1,
      source: 'existing',
      principalId: 'member-writer',
      actorClientId: 'client-claude-code',
      actorConnectionType: 'cloud_mcp',
      actorSessionName: 'Claude Code',
      session: 'mcp-run',
    },
  ]);
  expect(await credits(legacy.record.assetId)).toEqual([
    {
      seq: 1,
      source: 'existing',
      principalId: null,
      actorClientId: null,
      actorConnectionType: null,
      actorSessionName: null,
      session: 'upload',
    },
  ]);
});

test('on a Cloud host, bringing back a file that already has versions records none', async () => {
  const cloud = await cloudRegistry();
  const created = await cloud.createAsset({
    folder: 'trip',
    filename: 'map.png',
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'restore-asset-test',
    now: new Date(10),
  });
  if (!created.ok) throw new Error(`upload failed: ${created.reason}`);
  const versionRows = async () =>
    (
      await db.query<{ seq: number; version_id: string }>(
        'SELECT seq, version_id FROM asset_versions WHERE asset_id = ? ORDER BY seq',
        [created.record.assetId],
      )
    ).rows;
  const before = await versionRows();
  expect(before).toHaveLength(1);
  const entryId = await remove('trip/map.png', cloud);

  expect(await cloud.restoreTrashEntry({ entryId, attribution })).toMatchObject({
    ok: true,
    state: 'restored',
  });
  expect(await versionRows()).toEqual(before);
});
