import { createHash } from 'node:crypto';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { TEXT_ASSET_CLASS } from '@inkeep/openknowledge-core/asset-type';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocId, DocTombstone } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { wipeBrainImport } from '../brain-import/apply.ts';
import { replayContiguous } from '../persistence/replay.ts';
import { assetEtagOf } from '../registry/asset-records.ts';
import { sqlRestoreDoc } from '../registry/catalog/statements.ts';
import {
  DOC_CLEANUP_RESTORE_ABORT,
  isDocCleanupRestoreViolation,
  RestoreArchivedError,
  restorableUntil,
} from './cleanup-restore.ts';
import {
  appendText,
  createSealDoc,
  openSealFixture,
  type SealFixture,
} from './seal.test-helper.ts';

const attribution = { actor: 'tester', session: 'cleanup-restore', summary: undefined };
const T0 = 1_800_000_000_000;

let now = T0;
let fixture: SealFixture;

async function open(options: { readonly deletedDocCleanup?: true } = {}): Promise<SealFixture> {
  now = T0;
  fixture = await openSealFixture({
    now: () => now,
    ...options,
    ...(options.deletedDocCleanup ? { trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS } : {}),
  });
  return fixture;
}

afterEach(() => {
  fixture.close();
});

function run<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return fixture.db.transaction((tx) => tx.query<T>(sql, [...params]).rows);
}

async function startJob(docId: string, parked: string | null = null): Promise<void> {
  await run('INSERT INTO doc_cleanup (doc_id, parked) VALUES ($1, $2)', [docId, parked]);
}

async function simulatePurge(docId: string): Promise<void> {
  await fixture.db.transaction((tx) => {
    for (const table of [
      'doc_update_chunks',
      'doc_updates',
      'doc_keyframe_chunks',
      'doc_keyframes',
    ])
      tx.query(`DELETE FROM ${table} WHERE doc_id = $1`, [docId]);
    tx.query(
      'UPDATE doc_log_state SET archived_through = head_seq, truncated_through = head_seq WHERE doc_id = $1',
      [docId],
    );
  });
}

async function deletedAtOf(docId: string): Promise<number | null> {
  const [row] = await run<{ deleted_at: number | null }>(
    'SELECT deleted_at FROM docs WHERE doc_id = $1',
    [docId],
  );
  return row?.deleted_at ?? null;
}

async function pageWithText(name: DocumentPath, text: string) {
  const doc = await createSealDoc(fixture, name);
  await appendText(fixture, doc, [text]);
  return doc;
}

type DeleteTarget =
  | { readonly scope: 'doc'; readonly path: DocumentPath }
  | { readonly scope: 'subtree'; readonly path: string };

const TRIP_TARGETS = {
  doc: { scope: 'doc', path: storedDocumentPath('trip/notes.md') },
  subtree: { scope: 'subtree', path: 'trip' },
} as const satisfies Record<DocTombstone['scope'], DeleteTarget>;

async function deleteAt(target: DeleteTarget, at: number): Promise<DocTombstone> {
  now = at;
  const deleted = await fixture.registry.delete({ ...target, attribution });
  if (!deleted.ok || deleted.tombstone === undefined)
    throw new Error(`delete ${target.path} failed`);
  return deleted.tombstone;
}

function restoreAt(tombstone: DocTombstone, at: number) {
  now = at;
  return fixture.registry.restoreDeleted({ tombstone, attribution });
}

async function readableText(name: DocumentPath): Promise<string | undefined> {
  const lineage = fixture.registry.lookupForLoad(name);
  if (lineage === undefined) return undefined;
  const doc = new Y.Doc();
  try {
    const replayed = await replayContiguous(fixture.db, doc, lineage.id, lineage.epoch);
    if (!replayed.ok) throw new Error(`${name} did not replay`);
    return doc.getText('source').toString();
  } finally {
    doc.destroy();
  }
}

describe('the undo window', () => {
  test('a deleted page restores one millisecond before its window ends and is refused at the end', async () => {
    await open({ deletedDocCleanup: true });
    const page = await pageWithText(storedDocumentPath('notes.md'), 'kept text');
    const first = await deleteAt({ scope: 'doc', path: storedDocumentPath('notes.md') }, T0 + 10);
    expect(first).toEqual({ scope: 'doc', id: page.docId, deletedAt: T0 + 10 });
    expect(restorableUntil({ deletedAt: T0 + 10, restorableUntil: null })).toBe(T0 + 10);
    expect(
      restorableUntil({ deletedAt: T0 + 10, restorableUntil: T0 + 10 + CLOUD_TRASH_LIFETIME_MS }),
    ).toBe(T0 + 10 + CLOUD_TRASH_LIFETIME_MS);

    expect(await restoreAt(first, T0 + 10 + CLOUD_TRASH_LIFETIME_MS - 1)).toEqual({
      ok: true,
      restored: [{ id: page.docId, path: 'notes.md' }],
      state: 'restored',
    });
    expect(await readableText(storedDocumentPath('notes.md'))).toBe('kept text');

    const second = await deleteAt(
      { scope: 'doc', path: storedDocumentPath('notes.md') },
      T0 + 20_000,
    );
    expect(await restoreAt(second, T0 + 20_000 + CLOUD_TRASH_LIFETIME_MS)).toEqual({
      ok: false,
      reason: 'archived',
    });
    expect(fixture.registry.lookupForLoad(storedDocumentPath('notes.md'))).toBeUndefined();
    expect(await deletedAtOf(page.docId)).toBe(T0 + 20_000);
  });

  test('a deleted folder restores whole one millisecond before its window ends and stays wholly deleted at the end', async () => {
    await open({ deletedDocCleanup: true });
    const monday = await pageWithText(storedDocumentPath('trip/monday.md'), 'monday text');
    const tuesday = await pageWithText(storedDocumentPath('trip/tuesday.md'), 'tuesday text');
    const first = await deleteAt({ scope: 'subtree', path: 'trip' }, T0 + 10);

    expect(await restoreAt(first, T0 + 10 + CLOUD_TRASH_LIFETIME_MS - 1)).toEqual({
      ok: true,
      restored: [
        { id: monday.docId, path: 'trip/monday.md' },
        { id: tuesday.docId, path: 'trip/tuesday.md' },
      ],
      state: 'restored',
    });
    expect([
      await readableText(storedDocumentPath('trip/monday.md')),
      await readableText(storedDocumentPath('trip/tuesday.md')),
    ]).toEqual(['monday text', 'tuesday text']);

    const second = await deleteAt({ scope: 'subtree', path: 'trip' }, T0 + 20_000);
    expect(await restoreAt(second, T0 + 20_000 + CLOUD_TRASH_LIFETIME_MS)).toEqual({
      ok: false,
      reason: 'archived',
    });
    expect(fixture.registry.list()).toEqual([]);
    expect([await deletedAtOf(monday.docId), await deletedAtOf(tuesday.docId)]).toEqual([
      T0 + 20_000,
      T0 + 20_000,
    ]);
  });

  const JOB_STATES = [
    { state: 'not started', prepare: async (_docId: string) => {} },
    { state: 'in progress', prepare: (docId: string) => startJob(docId) },
    { state: 'parked', prepare: (docId: string) => startJob(docId, 'object-missing') },
    {
      state: 'purged',
      prepare: async (docId: string) => {
        await startJob(docId);
        await simulatePurge(docId);
      },
    },
  ] as const;

  for (const scope of ['doc', 'subtree'] as const) {
    test.each(JOB_STATES)(
      `a ${scope} restore at the window end is refused when the cleanup job is $state`,
      async ({ prepare }) => {
        await open({ deletedDocCleanup: true });
        const page = await pageWithText(storedDocumentPath('trip/notes.md'), 'kept text');
        const tombstone = await deleteAt(TRIP_TARGETS[scope], T0 + 10);
        now = T0 + 10 + CLOUD_TRASH_LIFETIME_MS;
        await prepare(page.docId);

        expect(await restoreAt(tombstone, T0 + 10 + CLOUD_TRASH_LIFETIME_MS)).toEqual({
          ok: false,
          reason: 'archived',
        });
        expect(await deletedAtOf(page.docId)).toBe(T0 + 10);
      },
    );
  }

  for (const scope of ['doc', 'subtree'] as const) {
    test(`a started cleanup job refuses a ${scope} restore inside the window without the backstop`, async () => {
      await open({ deletedDocCleanup: true });
      await run('DROP TRIGGER docs_restore_refused_after_cleanup');
      const page = await pageWithText(storedDocumentPath('trip/notes.md'), 'kept text');
      const tombstone = await deleteAt(TRIP_TARGETS[scope], T0 + 10);
      await startJob(page.docId);

      expect(await restoreAt(tombstone, T0 + 11)).toEqual({ ok: false, reason: 'archived' });
      expect(await deletedAtOf(page.docId)).toBe(T0 + 10);
    });
  }

  test('a page deleted long before any cleanup pass ran is refused after its window and stays deleted', async () => {
    await open({ deletedDocCleanup: true });
    const page = await pageWithText(storedDocumentPath('notes.md'), 'kept text');
    const tombstone = await deleteAt(
      { scope: 'doc', path: storedDocumentPath('notes.md') },
      T0 + 10,
    );

    expect(await restoreAt(tombstone, T0 + 10 + 10 * CLOUD_TRASH_LIFETIME_MS)).toEqual({
      ok: false,
      reason: 'archived',
    });
    expect(await deletedAtOf(page.docId)).toBe(T0 + 10);
  });
});

describe('with the host option off', () => {
  test('a restore after the window succeeds', async () => {
    await open();
    const page = await pageWithText(storedDocumentPath('notes.md'), 'kept text');
    const tombstone = await deleteAt(
      { scope: 'doc', path: storedDocumentPath('notes.md') },
      T0 + 10,
    );

    expect(await restoreAt(tombstone, T0 + 10 + 10 * CLOUD_TRASH_LIFETIME_MS)).toEqual({
      ok: true,
      restored: [{ id: page.docId, path: 'notes.md' }],
      state: 'restored',
    });
    expect(await readableText(storedDocumentPath('notes.md'))).toBe('kept text');
  });

  for (const scope of ['doc', 'subtree'] as const) {
    test(`a ${scope} restore of a page with a cleanup job is refused as archived by the backstop`, async () => {
      await open();
      const page = await pageWithText(storedDocumentPath('trip/notes.md'), 'kept text');
      const tombstone = await deleteAt(TRIP_TARGETS[scope], T0 + 10);
      await startJob(page.docId);

      expect(await restoreAt(tombstone, T0 + 11)).toEqual({ ok: false, reason: 'archived' });
      expect(fixture.registry.lookupForLoad(storedDocumentPath('trip/notes.md'))).toBeUndefined();
      expect(await deletedAtOf(page.docId)).toBe(T0 + 10);
    });
  }
});

describe('sqlRestoreDoc', () => {
  function restoreDirectly(docId: DocId, at: number): Promise<void> {
    return fixture.db.transaction((tx) =>
      sqlRestoreDoc(
        { brainId: fixture.brainId, deletedDocCleanup: true, now: () => at },
        tx,
        docId,
      ),
    );
  }

  test('throws RestoreArchivedError for a page past its window and leaves it deleted', async () => {
    await open({ deletedDocCleanup: true });
    const page = await pageWithText(storedDocumentPath('notes.md'), 'kept text');
    await deleteAt({ scope: 'doc', path: storedDocumentPath('notes.md') }, T0 + 10);

    const refused = restoreDirectly(page.docId, T0 + 10 + CLOUD_TRASH_LIFETIME_MS);
    await expect(refused).rejects.toBeInstanceOf(RestoreArchivedError);
    await expect(refused).rejects.toMatchObject({ id: page.docId });
    expect(await deletedAtOf(page.docId)).toBe(T0 + 10);
  });

  test('throws RestoreArchivedError for a page with a cleanup job inside its window', async () => {
    await open({ deletedDocCleanup: true });
    const page = await pageWithText(storedDocumentPath('notes.md'), 'kept text');
    await deleteAt({ scope: 'doc', path: storedDocumentPath('notes.md') }, T0 + 10);
    await startJob(page.docId);

    await expect(restoreDirectly(page.docId, T0 + 11)).rejects.toBeInstanceOf(RestoreArchivedError);
  });

  test('restores a page inside its window', async () => {
    await open({ deletedDocCleanup: true });
    const page = await pageWithText(storedDocumentPath('notes.md'), 'kept text');
    await deleteAt({ scope: 'doc', path: storedDocumentPath('notes.md') }, T0 + 10);

    await restoreDirectly(page.docId, T0 + 10 + CLOUD_TRASH_LIFETIME_MS - 1);
    expect(await deletedAtOf(page.docId)).toBeNull();
  });
});

describe('swapping a stored file back into a deleted page', () => {
  async function storeFile(path: string, text: string): Promise<string> {
    const created = await fixture.registry.createAsset({
      folder: '',
      filename: path,
      ext: TEXT_ASSET_CLASS,
      sha256: createHash('sha256').update(text).digest('hex'),
      byteLength: new TextEncoder().encode(text).byteLength,
      contentType: 'text/plain; charset=utf-8',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(now),
    });
    if (!created.ok) throw new Error(`${path} was not stored: ${created.reason}`);
    const record = fixture.registry.resolveAssetPath(created.record.path);
    if (record === undefined) throw new Error(`${path} is not a live stored file`);
    return assetEtagOf(record);
  }

  async function swapAt(
    at: number,
    options: { readonly deletedDocCleanup?: true; readonly job?: true } = {
      deletedDocCleanup: true,
    },
  ) {
    await open(options.deletedDocCleanup === undefined ? {} : { deletedDocCleanup: true });
    const created = await fixture.registry.create(storedDocumentPath('config.json'), attribution);
    if (!created.ok) throw new Error(`config.json was not created: ${created.reason}`);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('config.json') }, T0 + 10);
    if (options.job === true) await startJob(created.id);
    now = at;
    const etag = await storeFile('config.json', '{}');
    return {
      docId: created.id,
      result: await fixture.registry.swapAssetForDocument({
        path: 'config.json',
        expectedEtag: etag,
        text: '{}',
        restores: created.id,
        attribution,
      }),
    };
  }

  test('refuses at once a page that was deleted outside the trash', async () => {
    await open({ deletedDocCleanup: true });
    const created = await fixture.registry.create(storedDocumentPath('config.json'), attribution);
    if (!created.ok) throw new Error(`config.json was not created: ${created.reason}`);
    now = T0 + 10;
    const deleted = await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('config.json'),
      attribution,
      permanent: true,
    });
    expect(deleted.ok).toBe(true);
    const etag = await storeFile('config.json', '{}');

    expect(
      await fixture.registry.swapAssetForDocument({
        path: 'config.json',
        expectedEtag: etag,
        text: '{}',
        restores: created.id,
        attribution,
      }),
    ).toEqual({ ok: false, reason: 'not-restorable' });
  });

  test('refuses as not restorable once the page is past its window', async () => {
    const { docId, result } = await swapAt(T0 + 10 + CLOUD_TRASH_LIFETIME_MS);

    expect(result).toEqual({ ok: false, reason: 'not-restorable' });
    expect(await deletedAtOf(docId)).toBe(T0 + 10);
  });

  test('refuses as not restorable through the backstop when the host option is off and a job exists', async () => {
    const { docId, result } = await swapAt(T0 + 11, { job: true });

    expect(result).toEqual({ ok: false, reason: 'not-restorable' });
    expect(await deletedAtOf(docId)).toBe(T0 + 10);
  });

  test('restores the page inside its window', async () => {
    const { docId, result } = await swapAt(T0 + 10 + CLOUD_TRASH_LIFETIME_MS - 1);

    expect(result).toEqual({
      ok: true,
      id: docId,
      path: 'config.json',
      state: 'restored',
    });
    expect(await deletedAtOf(docId)).toBeNull();
  });
});

describe('restore backstop trigger', () => {
  async function clearTombstone(docId: string): Promise<void> {
    await run('UPDATE docs SET deleted_at = NULL WHERE doc_id = $1', [docId]);
  }

  test('clearing the tombstone of a page with a cleanup job aborts with the shared message', async () => {
    await open();
    const page = await pageWithText(storedDocumentPath('archived.md'), 'kept text');
    await deleteAt({ scope: 'doc', path: storedDocumentPath('archived.md') }, T0 + 10);
    await startJob(page.docId);

    const caught = await clearTombstone(page.docId).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('doc_cleanup_restore_refused');
    expect(DOC_CLEANUP_RESTORE_ABORT).toBe('doc_cleanup_restore_refused');
    expect(isDocCleanupRestoreViolation(caught)).toBe(true);
    expect(isDocCleanupRestoreViolation(new Error('wrapped', { cause: caught }))).toBe(true);
    expect(isDocCleanupRestoreViolation(new Error('UNIQUE constraint failed'))).toBe(false);
    expect(await deletedAtOf(page.docId)).toBe(T0 + 10);
  });

  test('clearing the tombstone of a page with no cleanup job succeeds', async () => {
    await open();
    const page = await pageWithText(storedDocumentPath('restorable.md'), 'kept text');
    await deleteAt({ scope: 'doc', path: storedDocumentPath('restorable.md') }, T0 + 10);

    await clearTombstone(page.docId);
    expect(await deletedAtOf(page.docId)).toBeNull();
  });
});

test('the import wipe clears cleanup jobs', async () => {
  await open();
  const page = await pageWithText(storedDocumentPath('wiped.md'), 'kept text');
  await deleteAt({ scope: 'doc', path: storedDocumentPath('wiped.md') }, T0 + 10);
  await startJob(page.docId);
  const jobs = async () =>
    (await run<{ n: number }>('SELECT COUNT(*) AS n FROM doc_cleanup'))[0]?.n;
  expect(await jobs()).toBe(1);

  await fixture.db.transaction((tx) => wipeBrainImport(tx, { brainId: fixture.brainId }));

  expect(await jobs()).toBe(0);
});
