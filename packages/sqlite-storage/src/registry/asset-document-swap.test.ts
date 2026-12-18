import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEXT_ASSET_CLASS } from '@inkeep/openknowledge-core/asset-type';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import { boundFolderIdentityForTest } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { appendLogUpdate } from '../doclog/append.ts';
import { linkCatalogObserver } from '../link-tables/observer.ts';
import { refreshHeadPageMeta, writeHeadMirrorRow } from '../persistence/head-mirror.ts';
import {
  createTestRebuildGuard,
  withTestRebuildGuard,
} from '../persistence/rebuild-guard.test-helper.ts';
import { replayDocState } from '../persistence/replay.ts';
import { assetEtagOf } from './asset-records.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const seeding = { actor: 'cloud-user', session: 'seed-session', summary: undefined };
const swapping = { actor: 'openknowledge-service', session: 'swap-session', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-asset-document-swap-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  const links = linkCatalogObserver(() => db.now());
  registry = await createSqliteDocRegistry({
    db,
    brainId,
    observer: {
      ...links,
      docKindChanged: (tx, docId) => {
        refreshHeadPageMeta(tx, docId);
        links.docKindChanged(tx, docId);
      },
    },
  });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function storeFile(path: string, text: string): Promise<{ assetId: string; etag: string }> {
  const slash = path.lastIndexOf('/');
  const created = await registry.createAsset({
    folder: slash < 0 ? '' : path.slice(0, slash),
    filename: path.slice(slash + 1),
    ext: TEXT_ASSET_CLASS,
    sha256: sha256Of(text),
    byteLength: new TextEncoder().encode(text).byteLength,
    contentType: 'text/plain; charset=utf-8',
    uploadedBy: 'cloud-user',
    uploadedVia: seeding.session,
    now: new Date(),
  });
  if (!created.ok) throw new Error(`${path} was not stored: ${created.reason}`);
  const record = registry.resolveAssetPath(created.record.path);
  if (record === undefined) throw new Error(`${path} is not a live stored file`);
  return { assetId: record.assetId, etag: assetEtagOf(record) };
}

function sourceUpdate(previous: Uint8Array | undefined, text: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    if (previous) Y.applyUpdate(doc, previous);
    const before = Y.encodeStateVector(doc);
    const source = doc.getText('source');
    doc.transact(() => {
      source.delete(0, source.length);
      source.insert(0, text);
    });
    return Y.encodeStateAsUpdate(doc, before);
  } finally {
    doc.destroy();
  }
}

async function deletedDocumentWithHistory(
  name: DocumentPath,
  edits: readonly string[],
  options: { readonly executable?: boolean } = {},
): Promise<{ id: DocId; historyRows: number }> {
  const [first, ...rest] = edits;
  if (first === undefined) throw new Error('a document needs at least one edit');
  let state = sourceUpdate(undefined, first);
  const created = await registry.createSeeded(name, seeding, state);
  if (!created.ok) throw new Error(`${name} was not created: ${created.reason}`);
  const lineage = registry.lookupForLoad(name);
  if (lineage === undefined) throw new Error(`${name} has no lineage`);
  for (const text of rest) {
    const update = sourceUpdate(state, text);
    state = Y.mergeUpdates([state, update]);
    await db.transaction((tx) =>
      appendLogUpdate(tx, {
        docId: lineage.id,
        epoch: lineage.epoch,
        bytes: update,
        principal: seeding.actor,
        session: seeding.session,
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
  }
  if (options.executable)
    await registry.setExecutable({
      name,
      executable: true,
      boundFolder: boundFolderIdentityForTest(),
    });
  const deleted = await registry.delete({ scope: 'doc', path: name, attribution: seeding });
  if (!deleted.ok) throw new Error(`${name} was not deleted: ${deleted.reason}`);
  return { id: created.id, historyRows: await historyRows(created.id) };
}

async function historyRows(id: DocId): Promise<number> {
  return (
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_updates WHERE doc_id = ?', [id]))
      .rows[0]?.n ?? 0
  );
}

async function storedExecutable(id: DocId): Promise<number | undefined> {
  return (
    await db.query<{ executable: number }>('SELECT executable FROM docs WHERE doc_id = ?', [id])
  ).rows[0]?.executable;
}

async function headText(name: DocumentPath): Promise<string> {
  const lineage = registry.lookupForLoad(name);
  if (lineage === undefined) throw new Error(`${name} is not a live document`);
  const doc = new Y.Doc();
  try {
    await replayDocState(db, doc, lineage.id, lineage.epoch);
    return doc.getText('source').toString();
  } finally {
    doc.destroy();
  }
}

function entriesIn(of: SqliteDocRegistry, path: string): string[] {
  const documents = of
    .catalogSnapshot()
    .filter((entry) => entry.path === path)
    .map(() => 'document');
  const files = of.resolveAssetPath(path) === undefined ? [] : (['stored file'] as const);
  return [...documents, ...files];
}

async function liveEntriesAt(path: string): Promise<string[]> {
  const stored = entriesIn(await createSqliteDocRegistry({ db, brainId }), path);
  expect(entriesIn(registry, path), `the live registry agrees on ${path}`).toEqual(stored);
  return stored;
}

async function eventsOf(session: string) {
  return (
    await db.query<{
      op: string;
      doc_id: string | null;
      asset_id: string | null;
      from_name: string | null;
      to_name: string | null;
    }>(
      'SELECT op, doc_id, asset_id, from_name, to_name FROM catalog_events WHERE session = ? ORDER BY op',
      [session],
    )
  ).rows;
}

describe('swapping a stored file for a document at its path', () => {
  test('a stored file with no deleted document at its path becomes a new document holding its bytes', async () => {
    const text = '{\r\n  "debug": true\r\n}\r\n';
    const file = await storeFile('config.json', text);

    const swapped = await registry.swapAssetForDocument({
      path: 'config.json',
      expectedEtag: file.etag,
      text,
      attribution: swapping,
    });

    expect(swapped).toMatchObject({
      ok: true,
      path: 'config.json',
      state: 'created',
    });
    expect(await liveEntriesAt('config.json')).toEqual(['document']);
    expect(await headText(storedDocumentPath('config.json'))).toBe(text);
    const id = swapped.ok ? swapped.id : (undefined as unknown as DocId);
    expect(await eventsOf(swapping.session)).toEqual([
      {
        op: 'create',
        doc_id: id,
        asset_id: null,
        from_name: null,
        to_name: 'config.json',
      },
      {
        op: 'delete',
        doc_id: null,
        asset_id: file.assetId,
        from_name: 'config.json',
        to_name: null,
      },
    ]);
  });

  test('a stored file at a path where an unrelated document was deleted becomes a new document, and the deleted document stays deleted with its history', async () => {
    const deleted = await deletedDocumentWithHistory(storedDocumentPath('config.json'), [
      '{"owner":"someone else"}\n',
      '{"owner":"someone else","v":2}\n',
    ]);
    const text = '{"v":1}\n';
    const file = await storeFile('config.json', text);

    const swapped = await registry.swapAssetForDocument({
      path: 'config.json',
      expectedEtag: file.etag,
      text,
      attribution: swapping,
    });

    expect(swapped).toMatchObject({ ok: true, path: 'config.json', state: 'created' });
    if (!swapped.ok) throw new Error('the stored file should swap');
    expect(swapped.id).not.toBe(deleted.id);
    const reopened = await createSqliteDocRegistry({ db, brainId });
    expect(reopened.catalogSnapshot().filter((entry) => entry.path === 'config.json')).toEqual([
      expect.objectContaining({ id: swapped.id }),
    ]);
    expect(reopened.catalogSnapshot().some((entry) => entry.id === deleted.id)).toBe(false);
    expect(await liveEntriesAt('config.json')).toEqual(['document']);
    expect(await headText(storedDocumentPath('config.json'))).toBe(text);
    expect(await historyRows(swapped.id)).toBe(1);
    expect(
      (
        await db.query<{ deleted_at: number | null }>(
          'SELECT deleted_at FROM docs WHERE doc_id = ?',
          [deleted.id],
        )
      ).rows[0]?.deleted_at,
    ).not.toBeNull();
    expect(await historyRows(deleted.id)).toBe(deleted.historyRows);
  });

  test('a deleted document at the path comes back as the same document with its history, holding the file bytes and no executable bit', async () => {
    const deleted = await deletedDocumentWithHistory(
      storedDocumentPath('config.json'),
      ['{\n  "debug": false\n}\n', '{\n  "debug": true\n}\n'],
      { executable: true },
    );
    const text = '\uFEFF{\r\n  "debug": true,\r\n  "mood": "😁"\r\n}';
    const file = await storeFile('config.json', text);

    const swapped = await registry.swapAssetForDocument({
      path: 'config.json',
      expectedEtag: file.etag,
      text,
      restores: deleted.id,
      attribution: swapping,
    });

    expect(swapped).toEqual({
      ok: true,
      id: deleted.id,
      path: 'config.json',
      state: 'restored',
    });
    expect(await liveEntriesAt('config.json')).toEqual(['document']);
    expect(await headText(storedDocumentPath('config.json'))).toBe(text);
    expect(await historyRows(deleted.id)).toBe(deleted.historyRows + 1);
    expect(registry.catalogSnapshot().find((entry) => entry.id === deleted.id)).not.toHaveProperty(
      'executable',
    );
    expect(await storedExecutable(deleted.id)).toBe(0);
    expect(await eventsOf(swapping.session)).toEqual([
      {
        op: 'delete',
        doc_id: null,
        asset_id: file.assetId,
        from_name: 'config.json',
        to_name: null,
      },
      {
        op: 'restore',
        doc_id: deleted.id,
        asset_id: null,
        from_name: null,
        to_name: 'config.json',
      },
    ]);
  });

  test('a named deleted document comes back at the stored file path when the file moved since', async () => {
    const deleted = await deletedDocumentWithHistory(storedDocumentPath('config.json'), [
      '{"a":1}\n',
    ]);
    const text = '{"a":2}\n';
    const file = await storeFile('settings/config.json', text);

    const swapped = await registry.swapAssetForDocument({
      path: 'settings/config.json',
      expectedEtag: file.etag,
      text,
      restores: deleted.id,
      attribution: swapping,
    });

    expect(swapped).toEqual({
      ok: true,
      id: deleted.id,
      path: 'settings/config.json',
      state: 'restored',
    });
    expect(await liveEntriesAt('settings/config.json')).toEqual(['document']);
    expect(await liveEntriesAt('config.json')).toEqual([]);
    expect(await headText(storedDocumentPath('settings/config.json'))).toBe(text);
    expect(await historyRows(deleted.id)).toBe(deleted.historyRows + 1);
  });

  test('a page revived at a code file path keeps no links from the head mirror it held as a page, while a page revived as a page keeps them', async () => {
    const text = 'see [[target]] and [x](target.md)\n';
    const mirroredThenDeleted = async (name: DocumentPath) => {
      const created = await registry.createSeeded(name, seeding, sourceUpdate(undefined, text));
      if (!created.ok) throw new Error(`${name} was not created: ${created.reason}`);
      const lineage = registry.lookupForLoad(name);
      if (lineage === undefined) throw new Error(`${name} has no lineage`);
      expect(
        await writeHeadMirrorRow(db, {
          docId: created.id,
          epoch: lineage.epoch,
          seq: 1,
          mdText: text,
        }),
      ).toBe(true);
      const deleted = await registry.delete({ scope: 'doc', path: name, attribution: seeding });
      if (!deleted.ok) throw new Error(`${name} was not deleted: ${deleted.reason}`);
      return created.id;
    };
    const mirror = async (id: DocId) => ({
      heads: (
        await db.query<{ heads: number }>(
          'SELECT count(*) AS heads FROM doc_md_heads WHERE doc_id = ?',
          [id],
        )
      ).rows[0]?.heads,
      links: (
        await db.query<{ links: string }>('SELECT links FROM lg_doc WHERE doc_id = ?', [id])
      ).rows.map((row) => row.links),
    });
    const asCode = await mirroredThenDeleted(storedDocumentPath('notes.md'));
    const asPage = await mirroredThenDeleted(storedDocumentPath('kept.md'));
    const swapAt = async (path: string, restores: DocId) => {
      const file = await storeFile(path, text);
      return registry.swapAssetForDocument({
        path,
        expectedEtag: file.etag,
        text,
        restores,
        attribution: swapping,
      });
    };

    expect(await swapAt('notes.ts', asCode)).toMatchObject({ ok: true, state: 'restored' });
    expect(await swapAt('kept.md', asPage)).toMatchObject({ ok: true, state: 'restored' });

    expect(await mirror(asCode)).toEqual({ heads: 1, links: ['[]'] });
    expect(await mirror(asPage)).toEqual({
      heads: 1,
      links: ['[[0,"target",null],[2,"target.md"]]'],
    });
  });

  test('a deleted text document that was once bridged as Markdown comes back with no fragment', async () => {
    const bridged = new Y.Doc();
    bridged.getText('source').insert(0, 'all:\n\techo hi\n');
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('all: echo hi')]);
    bridged.getXmlFragment('default').insert(0, [paragraph]);
    const created = await registry.createSeeded(
      storedDocumentPath('Makefile'),
      seeding,
      Y.encodeStateAsUpdate(bridged),
    );
    bridged.destroy();
    if (!created.ok) throw new Error('the bridged Makefile was not created');
    expect(
      await registry.delete({
        scope: 'doc',
        path: storedDocumentPath('Makefile'),
        attribution: seeding,
      }),
    ).toMatchObject({
      ok: true,
    });
    const text = 'all:\n\techo hello\n';
    const file = await storeFile('Makefile', text);

    expect(
      await registry.swapAssetForDocument({
        path: 'Makefile',
        expectedEtag: file.etag,
        text,
        restores: created.id,
        attribution: swapping,
      }),
    ).toMatchObject({ ok: true, id: created.id, state: 'restored' });

    const lineage = registry.lookupForLoad(storedDocumentPath('Makefile'));
    if (lineage === undefined) throw new Error('Makefile is not live');
    const head = new Y.Doc();
    await replayDocState(db, head, lineage.id, lineage.epoch);
    expect(head.getText('source').toString()).toBe(text);
    expect(head.getXmlFragment('default').length).toBe(0);
    head.destroy();
  });

  test('a deleted page comes back as the page at its stored file path', async () => {
    const deleted = await deletedDocumentWithHistory(storedDocumentPath('notes.md'), [
      '# Notes\n',
      '# Notes\n\nOne.\n',
    ]);
    const text = '# Notes\n\nOne.\nTwo.\n';
    const file = await storeFile('notes.md', text);

    const swapped = await registry.swapAssetForDocument({
      path: 'notes.md',
      expectedEtag: file.etag,
      text,
      restores: deleted.id,
      attribution: swapping,
    });

    expect(swapped).toEqual({
      ok: true,
      id: deleted.id,
      path: 'notes.md',
      state: 'restored',
    });
    expect(await liveEntriesAt('notes.md')).toEqual(['document']);
    expect(await headText(storedDocumentPath('notes.md'))).toBe(text);
  });
});

describe('a swap that cannot run leaves the stored file in place', () => {
  async function expectUnchanged(path: string, assetId: string, generation: number) {
    expect(await liveEntriesAt(path)).toContain('stored file');
    expect(registry.resolveAssetPath(path)?.assetId).toBe(assetId);
    expect(await eventsOf(swapping.session)).toEqual([]);
    expect(registry.getGeneration()).toBe(generation);
  }

  test('a stored text file can swap to a document even when a same-stem Markdown page exists', async () => {
    for (const [page, file] of [
      [storedDocumentPath('README.md'), 'README'],
      [storedDocumentPath('test.py.md'), 'test.py'],
    ] as const) {
      const created = await registry.createSeeded(
        page,
        seeding,
        sourceUpdate(undefined, '# Page\n'),
      );
      expect(created.ok, page).toBe(true);
      const stored = await storeFile(file, 'text file bytes\n');

      const swapped = await registry.swapAssetForDocument({
        path: file,
        expectedEtag: stored.etag,
        text: 'text file bytes\n',
        attribution: swapping,
      });
      expect(swapped, file).toMatchObject({ ok: true, path: file, state: 'created' });
      expect(await headText(page)).toBe('# Page\n');
      expect(await headText(storedDocumentPath(file))).toBe('text file bytes\n');
    }
  });

  test('a stored file whose bytes changed since they were read is not swapped', async () => {
    const before = await storeFile('config.json', '{"a":1}\n');
    const replaced = await registry.replaceAsset({
      assetId: before.assetId,
      expectedSha256: sha256Of('{"a":1}\n'),
      sha256: sha256Of('{"a":2}\n'),
      ext: TEXT_ASSET_CLASS,
      byteLength: 8,
      contentType: 'text/plain; charset=utf-8',
      replacedBy: 'cloud-user',
      replacedVia: seeding.session,
    });
    expect(replaced.kind).toBe('replaced');
    const generation = registry.getGeneration();

    expect(
      await registry.swapAssetForDocument({
        path: 'config.json',
        expectedEtag: before.etag,
        text: '{"a":1}\n',
        attribution: swapping,
      }),
    ).toEqual({ ok: false, reason: 'changed' });
    await expectUnchanged('config.json', before.assetId, generation);
  });

  test('a document already holding the exact folded name keeps the stored file stored', async () => {
    const stored = await storeFile('notes.md', '# Notes\n');
    await db.query(
      `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
       VALUES ('doc_existing_notes', ?, NULL, 'notes.md', 'notes.md', 'epoch-1')`,
      [brainId],
    );
    registry = await createSqliteDocRegistry({ db, brainId });
    const generation = registry.getGeneration();

    expect(
      await registry.swapAssetForDocument({
        path: 'notes.md',
        expectedEtag: stored.etag,
        text: '# Notes\n',
        attribution: swapping,
      }),
    ).toEqual({ ok: false, reason: 'occupied' });
    await expectUnchanged('notes.md', stored.assetId, generation);
  });

  test('naming a document that is not deleted is refused', async () => {
    const live = await registry.createSeeded(
      storedDocumentPath('other.json'),
      seeding,
      sourceUpdate(undefined, '{}\n'),
    );
    if (!live.ok) throw new Error('the live document was not created');
    const stored = await storeFile('config.json', '{"a":1}\n');
    const generation = registry.getGeneration();

    expect(
      await registry.swapAssetForDocument({
        path: 'config.json',
        expectedEtag: stored.etag,
        text: '{"a":1}\n',
        restores: live.id,
        attribution: swapping,
      }),
    ).toEqual({ ok: false, reason: 'not-restorable' });
    await expectUnchanged('config.json', stored.assetId, generation);
  });

  test('a quarantined deleted document is not restorable and is not replayed, so the migration falls back to a fresh page', async () => {
    const deleted = await deletedDocumentWithHistory(storedDocumentPath('config.json'), [
      '{"a":1}\n',
    ]);
    const stored = await storeFile('config.json', '{"a":2}\n');
    const [{ epoch } = { epoch: '' }] = (
      await db.query<{ epoch: string }>(
        'SELECT current_epoch AS epoch FROM docs WHERE doc_id = ?',
        [deleted.id],
      )
    ).rows;
    const rebuild = createTestRebuildGuard();
    rebuild.quarantine(deleted.id, epoch);
    const guarded = await createSqliteDocRegistry({
      db: withTestRebuildGuard(db, rebuild.guard),
      brainId,
    });
    const generation = guarded.getGeneration();

    expect(
      await guarded.swapAssetForDocument({
        path: 'config.json',
        expectedEtag: stored.etag,
        text: '{"a":2}\n',
        restores: deleted.id,
        attribution: swapping,
      }),
    ).toEqual({ ok: false, reason: 'not-restorable' });
    expect(guarded.getGeneration()).toBe(generation);
    expect(rebuild.refusals).toEqual([
      expect.objectContaining({ docId: deleted.id, caller: 'migration-restore' }),
    ]);
    expect(await liveEntriesAt('config.json')).toEqual(['stored file']);
  });

  test('a fault while the document text is written rolls the whole swap back', async () => {
    const deleted = await deletedDocumentWithHistory(storedDocumentPath('config.json'), [
      '{"a":1}\n',
    ]);
    const stored = await storeFile('config.json', '{"a":2}\n');
    await db.query(
      `CREATE TRIGGER swap_fault BEFORE INSERT ON doc_updates WHEN NEW.session = '${swapping.session}'
         BEGIN SELECT RAISE(ABORT, 'injected swap fault'); END`,
    );
    const generation = registry.getGeneration();

    await expect(
      registry.swapAssetForDocument({
        path: 'config.json',
        expectedEtag: stored.etag,
        text: '{"a":2}\n',
        restores: deleted.id,
        attribution: swapping,
      }),
    ).rejects.toThrow('injected swap fault');

    await expectUnchanged('config.json', stored.assetId, generation);
    expect(registry.catalogSnapshot()).toEqual([]);
    expect(
      (
        await db.query<{ deleted_at: number | null }>(
          'SELECT deleted_at FROM docs WHERE doc_id = ?',
          [deleted.id],
        )
      ).rows[0]?.deleted_at,
    ).not.toBeNull();
    expect(
      (await db.query<{ n: number }>('SELECT count(*) AS n FROM assets WHERE deleted_at IS NULL'))
        .rows[0]?.n,
    ).toBe(1);
    expect(await historyRows(deleted.id)).toBe(deleted.historyRows);

    await db.query('DROP TRIGGER swap_fault');
    expect(
      await registry.swapAssetForDocument({
        path: 'config.json',
        expectedEtag: stored.etag,
        text: '{"a":2}\n',
        restores: deleted.id,
        attribution: swapping,
      }),
    ).toMatchObject({ ok: true, id: deleted.id, state: 'restored' });
  });
});

describe("reading one session's catalog events", () => {
  test('lists the events the session wrote in the order it wrote them, without other sessions', async () => {
    const config = await storeFile('config.json', '{"a":1}\n');
    const data = await storeFile('data/rows.json', '[1]\n');
    const first = await registry.swapAssetForDocument({
      path: 'config.json',
      expectedEtag: config.etag,
      text: '{"a":1}\n',
      attribution: swapping,
    });
    const second = await registry.swapAssetForDocument({
      path: 'data/rows.json',
      expectedEtag: data.etag,
      text: '[1]\n',
      attribution: swapping,
    });
    if (!first.ok || !second.ok) throw new Error('both stored files should swap');

    expect(await registry.catalogEventsOfSession(swapping.session)).toEqual([
      { op: 'delete', docId: null, assetId: config.assetId, fromName: 'config.json', toName: null },
      { op: 'create', docId: first.id, assetId: null, fromName: null, toName: 'config.json' },
      {
        op: 'delete',
        docId: null,
        assetId: data.assetId,
        fromName: 'data/rows.json',
        toName: null,
      },
      { op: 'create', docId: second.id, assetId: null, fromName: null, toName: 'data/rows.json' },
    ]);
    expect(await registry.catalogEventsOfSession('no-such-session')).toEqual([]);
  });
});
