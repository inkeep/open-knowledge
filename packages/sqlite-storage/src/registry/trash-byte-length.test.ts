import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import { beforeEach, describe, expect, test } from 'vitest';
import { stageFileContent } from '../../../server/src/staged-file-content.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { sweepHeadMirror } from '../persistence/head-mirror-sweep.ts';
import { DEFAULT_SEARCH_DEBOUNCE, HeadMirrorProjection } from '../search-projection.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'trash-byte-length', summary: undefined };
const source = '# Imported page\n\nRetained source with café and 日本語.\n';
const edited = `${source}More retained text.\n`;
const seed = stageFileContent(undefined, source);

let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let now: number;

beforeEach(async ({ onTestFinished }) => {
  now = 1_800_000_000_000;
  db = openNodeSqliteDb(':memory:', { now: () => now });
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({
    db,
    brainId: randomUUID(),
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
});

async function projectHeads(): Promise<void> {
  now += DEFAULT_SEARCH_DEBOUNCE.maxWaitMs + 1;
  await new HeadMirrorProjection(db).alarm();
}

async function createPage(name: DocumentPath, content: string = source): Promise<DocId> {
  const created = await registry.createSeeded(
    name,
    attribution,
    content === source ? seed : stageFileContent(undefined, content),
  );
  assert(created.ok);
  return created.id;
}

async function editPage(
  onTestFinished: (fn: () => void) => void,
  name: DocumentPath,
  id: DocId,
): Promise<void> {
  const epoch = registry.currentEpochForPath(name);
  assert(epoch);
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  onTestFinished(() => appender.destroy());
  await appender.append(
    {
      epoch,
      bytes: stageFileContent(seed, edited),
      metadata: {
        actor: attribution.actor,
        session: attribution.session,
        summary: attribution.summary,
        workspace: registry.brainId,
        doc: id,
        timestamp: now,
      },
    },
    'fail-fast',
  );
}

async function upload(folder: string, filename: string, byteLength: number): Promise<void> {
  const created = await registry.createAsset({
    folder,
    filename,
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: attribution.session,
    now: new Date(now),
  });
  assert(created.ok);
}

async function sweepHeads(): Promise<void> {
  await sweepHeadMirror({
    db,
    brainId: registry.brainId,
    projector: { project: () => Promise.reject(new Error('no live page is stale')) },
  });
}

const sourceBytes = Buffer.byteLength(source, 'utf8');

describe.each(['document', 'folder'])('the trash size of a %s', (kind) => {
  const names =
    kind === 'document'
      ? [storedDocumentPath('imported.md')]
      : [storedDocumentPath('imported/first.md'), storedDocumentPath('imported/nested/second.md')];

  async function createPages(content: string = source): Promise<DocId[]> {
    const ids = [];
    for (const name of names) ids.push(await createPage(name, content));
    return ids;
  }

  async function remove() {
    now += 1;
    const removed = await registry.delete(
      kind === 'document'
        ? { scope: 'doc', path: storedDocumentPath('imported.md'), attribution }
        : { scope: 'subtree', path: 'imported', attribution },
    );
    assert(removed.ok);
    const entries = await registry.listTrash();
    expect(entries.map(({ path }) => path)).toEqual([
      kind === 'document' ? 'imported.md' : 'imported',
    ]);
    const [entry] = entries;
    assert(entry);
    return entry;
  }

  test('is the bytes of its pages when their projection is current', async () => {
    await createPages();
    await projectHeads();

    expect((await remove()).bytes).toBe(sourceBytes * names.length);
  });

  test('is not known when its pages were deleted before their projection', async () => {
    await createPages();

    expect((await remove()).bytes).toBeNull();
  });

  test('stays unknown after projection runs, since it skips deleted pages', async () => {
    await createPages();
    const entry = await remove();
    await projectHeads();

    expect(await registry.listTrash()).toEqual([{ ...entry, bytes: null }]);
  });

  test('is not known once the head sweep removes the projection of its deleted pages', async () => {
    await createPages();
    await projectHeads();
    const entry = await remove();
    expect(entry.bytes).toBe(sourceBytes * names.length);
    await sweepHeads();

    expect(await registry.listTrash()).toEqual([{ ...entry, bytes: null }]);
  });

  test('is not known when its pages were edited after their projection', async ({
    onTestFinished,
  }) => {
    const ids = await createPages();
    await projectHeads();
    for (const [index, name] of names.entries()) {
      const id = ids[index];
      assert(id);
      await editPage(onTestFinished, name, id);
    }

    expect((await remove()).bytes).toBeNull();
  });

  test('is zero for empty pages whose projection is current', async () => {
    await createPages('');
    await projectHeads();

    expect((await remove()).bytes).toBe(0);
  });

  test('is answered by a restore and a delete for good as the listing answers it', async ({
    onTestFinished,
  }) => {
    const ids = await createPages();
    const unprojected = await remove();
    expect(
      await registry.restoreTrashEntry({ entryId: unprojected.id, attribution }),
    ).toMatchObject({ ok: true, state: 'restored', entry: { bytes: null } });
    await projectHeads();
    for (const [index, name] of names.entries()) {
      const id = ids[index];
      assert(id);
      await editPage(onTestFinished, name, id);
    }
    const stale = await remove();
    expect(await registry.restoreTrashEntry({ entryId: stale.id, attribution })).toMatchObject({
      ok: true,
      state: 'restored',
      entry: { bytes: null },
    });
    await projectHeads();
    const projected = await remove();

    expect(await registry.deleteTrashEntryForGood({ entryId: projected.id })).toMatchObject({
      ok: true,
      state: 'deleted',
      entry: { bytes: Buffer.byteLength(edited, 'utf8') * names.length },
    });
  });

  test('is answered by a restore of an already-live entry from its current projection', async ({
    onTestFinished,
  }) => {
    const ids = await createPages();
    const entry = await remove();
    expect(await registry.restoreTrashEntry({ entryId: entry.id, attribution })).toMatchObject({
      ok: true,
      state: 'restored',
    });
    expect(await registry.restoreTrashEntry({ entryId: entry.id, attribution })).toMatchObject({
      ok: true,
      state: 'already-live',
      entry: { bytes: null },
    });
    await projectHeads();
    expect(await registry.restoreTrashEntry({ entryId: entry.id, attribution })).toMatchObject({
      ok: true,
      state: 'already-live',
      entry: { bytes: sourceBytes * names.length },
    });
    for (const [index, name] of names.entries()) {
      const id = ids[index];
      assert(id);
      await editPage(onTestFinished, name, id);
    }
    expect(await registry.restoreTrashEntry({ entryId: entry.id, attribution })).toMatchObject({
      ok: true,
      state: 'already-live',
      entry: { bytes: null },
    });
    await projectHeads();

    expect(await registry.restoreTrashEntry({ entryId: entry.id, attribution })).toMatchObject({
      ok: true,
      state: 'already-live',
      entry: { bytes: Buffer.byteLength(edited, 'utf8') * names.length },
    });
  });
});

describe('the trash size of a folder', () => {
  test('a requested delete receipt preserves the folder contents at deletion time', async () => {
    await createPage(storedDocumentPath('trip/notes.md'));
    await upload('trip', 'map.png', 300);
    await projectHeads();
    const result = await registry.delete({
      scope: 'subtree',
      path: 'trip',
      attribution,
      includeTrashEntry: true,
    });
    assert(result.ok);
    await sweepHeads();
    expect(result.trashEntry).toMatchObject({
      id: result.trashEntryId,
      kind: 'folder',
      path: 'trip',
      expiresAt: result.trashEntryExpiresAt,
      bytes: sourceBytes + 300,
      fileCount: 2,
    });
    expect(await registry.listTrash()).toMatchObject([{ id: result.trashEntryId, bytes: null }]);
  });

  async function removeFolder() {
    now += 1;
    const removed = await registry.delete({ scope: 'subtree', path: 'trip', attribution });
    assert(removed.ok);
    const [entry] = await registry.listTrash();
    assert(entry);
    expect(entry).toMatchObject({ kind: 'folder', path: 'trip' });
    return entry;
  }

  test('is the bytes of its pages and attachments when every page projection is current', async () => {
    await createPage(storedDocumentPath('trip/notes.md'));
    await createPage(storedDocumentPath('trip/days/monday.md'), '');
    await upload('trip', 'map.png', 300);
    await projectHeads();

    expect(await removeFolder()).toMatchObject({
      bytes: sourceBytes + 300,
      fileCount: 3,
    });
  });

  test('is not known when one of its pages has no current projection', async () => {
    await createPage(storedDocumentPath('trip/notes.md'));
    await upload('trip', 'map.png', 300);
    await projectHeads();
    await createPage(storedDocumentPath('trip/days/monday.md'));

    expect(await removeFolder()).toMatchObject({ bytes: null, fileCount: 3 });
  });

  test('is the bytes of its attachments when it holds no pages', async () => {
    await upload('trip', 'map.png', 300);
    await upload('trip/days', 'route.png', 45);

    expect((await removeFolder()).bytes).toBe(345);
  });
});

test('an attachment deleted on its own keeps its stored size', async () => {
  await upload('notes', 'map.png', 300);
  const deleted = await registry.deleteAssetRecord({ path: 'notes/map.png', attribution });
  assert(deleted.ok);

  expect(await registry.listTrash()).toMatchObject([
    { kind: 'asset', path: 'notes/map.png', bytes: 300 },
  ]);
});
