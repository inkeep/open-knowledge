import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { type NodeBrainDb, openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { readBinaryPayload } from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import { SOCKET_EDITOR_CONTEXT } from '@inkeep/openknowledge-sqlite-storage/persistence/socket-context.test-helper';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { insertUpdateFixture } from '../../sqlite-storage/src/doclog/append.test-helper.ts';
import { reconcileLocalFile } from './file-intake.ts';
import { LocalBrainImport } from './import.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

const PARAGRAPHS = 300;
const SMALL_EDIT_ROW_BYTES = 2048;

let folder: string;
let stateDir: string;
let runtime: LocalBrainRuntime | undefined;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-stored-file-updates-'));
  stateDir = await mkdtemp(join(tmpdir(), 'ok-stored-file-updates-state-'));
});
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

function paragraphs(label: string): string[] {
  return Array.from(
    { length: PARAGRAPHS },
    (_, index) =>
      `${label} paragraph ${index} carries enough prose to make the whole document large.`,
  );
}

function markdown(lines: readonly string[]): string {
  return `# Notes\n\n${lines.join('\n\n')}\n`;
}

interface StoredRow {
  readonly seq: number;
  readonly total_bytes: number;
  readonly session: string;
}

async function storedRows(db: NodeBrainDb, docId: string): Promise<StoredRow[]> {
  return (
    await db.query<StoredRow>(
      'SELECT seq, total_bytes, session FROM doc_updates WHERE doc_id = ? ORDER BY seq',
      [docId],
    )
  ).rows;
}

async function replayFromScratch(db: NodeBrainDb, docId: string, epoch: string): Promise<Y.Doc> {
  const doc = new Y.Doc();
  await db.transaction((tx) => {
    const rows = tx.query<{ seq: number }>(
      'SELECT seq FROM doc_updates WHERE doc_id = ? AND epoch = ? ORDER BY seq',
      [docId, epoch],
    ).rows;
    for (const row of rows)
      Y.applyUpdate(doc, readBinaryPayload(tx, 'update', { docId, epoch, seq: row.seq }));
  });
  expect(doc.store.pendingStructs).toBeNull();
  expect(doc.store.pendingDs).toBeNull();
  return doc;
}

async function custodyReplica(db: NodeBrainDb, workspaceId: string, docId: string): Promise<Y.Doc> {
  const row = (
    await db.query<{ update_bytes: Uint8Array }>(
      'SELECT update_bytes FROM replica WHERE workspace_id = ? AND doc_id = ?',
      [workspaceId, docId],
    )
  ).rows[0];
  if (!row) throw new Error('Missing custody replica');
  const doc = new Y.Doc();
  Y.applyUpdate(doc, row.update_bytes);
  return doc;
}

function expectSameContent(actual: Y.Doc, expected: Y.Doc): void {
  expect(actual.getText('source').toString()).toBe(expected.getText('source').toString());
  expect(actual.getXmlFragment('default').length).toBeGreaterThan(0);
  expect(actual.getXmlFragment('default').toString()).toBe(
    expected.getXmlFragment('default').toString(),
  );
}

function expectSameDocument(actual: Y.Doc, expected: Y.Doc): void {
  expectSameContent(actual, expected);
  expect(Y.equalSnapshots(Y.snapshot(actual), Y.snapshot(expected))).toBe(true);
}

function expectReplayMatchesLoadedDocument(replayed: Y.Doc, loaded: Y.Doc): void {
  expectSameContent(replayed, loaded);
  const stored = Y.snapshot(replayed);
  const resident = Y.snapshot(loaded);
  const loadOnly = [...resident.sv.keys()].filter((client) => !stored.sv.has(client));
  expect(loadOnly).toHaveLength(1);
  expect(loaded.getMap('lifecycle').size).toBeGreaterThan(0);
  expect(replayed.getMap('lifecycle').size).toBe(0);
  for (const client of loadOnly) resident.sv.delete(client);
  expect(Y.equalSnapshots(stored, resident)).toBe(true);
}

function captureEdit(doc: Y.Doc, change: (text: Y.Text) => void): Uint8Array {
  const updates: Uint8Array[] = [];
  const collect = (update: Uint8Array): void => {
    updates.push(update);
  };
  doc.on('update', collect);
  try {
    doc.transact(() => change(doc.getText('source')));
  } finally {
    doc.off('update', collect);
  }
  return Y.mergeUpdates(updates);
}

async function importedBrain(content: string) {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  await writeFile(join(folder, 'note.md'), content);
  const importer = await LocalBrainImport.open({
    db,
    folder,
    stateDir,
    projectId: brainId,
    bindingId,
    generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  await importer.stage();
  await importer.activate(async () => {});
  const row = (
    await db.query<{ doc_id: string; epoch: string }>(
      'SELECT doc_id, epoch FROM local_import_files',
    )
  ).rows[0];
  if (!row) throw new Error('Missing imported document');
  const workspaceId = `${bindingId}:${generation}:1`;
  const ingest = async (bytes: string) => {
    await writeFile(join(folder, 'note.md'), bytes);
    const head = (await storedRows(db, row.doc_id)).at(-1)?.seq ?? 0;
    return db.transaction((tx) =>
      reconcileLocalFile(
        tx,
        {
          bindingId,
          generation,
          bindingEpoch: 1,
          docId: parseDocId(row.doc_id),
          relPath: 'note.md',
          bytes: Buffer.from(bytes),
          expectedHead: { epoch: row.epoch, seq: head },
        },
        undefined,
      ),
    );
  };
  const close = () => {
    importer.close();
    db.close();
  };
  return {
    db,
    projectId: brainId,
    docId: row.doc_id,
    epoch: row.epoch,
    workspaceId,
    ingest,
    close,
  };
}

test('a rescan stores a new oversized page as raw Markdown and keeps formatting on later edits', async () => {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: stateDir,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  const { db, bindingId, generation } = runtime.project;
  const header = '---\ntitle: Notes\n---\n\n';
  const heading = '# Café\n\n';
  const paragraph = 'x'.repeat(DOCUMENT_OPEN_BYTE_LIMIT - Buffer.byteLength(header + heading));
  const atLimit = header + heading + paragraph;
  const oversized = `${atLimit}!`;
  for (const [content, expected] of [
    [oversized, [['rawMdxFallback', `${heading}${paragraph}!`]]],
    [
      atLimit,
      [
        ['heading', 'Café'],
        ['paragraph', paragraph],
      ],
    ],
    [
      oversized,
      [
        ['heading', 'Café'],
        ['paragraph', `${paragraph}!`],
      ],
    ],
  ] as const) {
    await writeFile(join(folder, 'note.md'), content);
    await runtime.files.reconcile();
    const page = runtime.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
    if (!page) throw new Error('Missing page after rescan');
    const replayed = await replayFromScratch(db, page.id, page.epoch);
    const replica = await custodyReplica(db, `${bindingId}:${generation}:1`, page.id);
    try {
      expectSameDocument(replayed, replica);
      expect(replayed.getText('source').toString()).toBe(content);
      const blocks = replayed
        .getXmlFragment('default')
        .toArray()
        .map((block) => {
          if (!(block instanceof Y.XmlElement)) throw new Error('Expected a page block');
          return [block.nodeName, block.toArray().join('')];
        });
      expect(blocks).toEqual(expected);
    } finally {
      replayed.destroy();
      replica.destroy();
    }
  }
});

test('each external file edit stores only its own change and the log replays to the accepted document', async () => {
  const lines = paragraphs('Imported');
  const brain = await importedBrain(markdown(lines));
  try {
    const [imported] = await storedRows(brain.db, brain.docId);
    if (!imported) throw new Error('Missing import row');
    expect(imported.total_bytes).toBeGreaterThan(20 * SMALL_EDIT_ROW_BYTES);
    const edits: ((current: string[]) => void)[] = [
      (current) => {
        current[7] = `${current[7]} Appended by an editor save.`;
      },
      (current) => {
        current.splice(120, 1);
      },
      (current) => {
        current.splice(42, 0, 'A brand new paragraph written by a git checkout.');
      },
      (current) => {
        current[current.length - 1] = 'The last paragraph was rewritten by an agent.';
      },
      (current) => {
        current[0] = current[0]?.replace('Imported', '**Bold**') ?? '';
      },
    ];
    for (const edit of edits) {
      edit(lines);
      const content = markdown(lines);
      expect((await brain.ingest(content)).kind).toBe('accepted');
      const latest = (await storedRows(brain.db, brain.docId)).at(-1);
      expect(latest?.total_bytes).toBeLessThan(SMALL_EDIT_ROW_BYTES);
      const replayed = await replayFromScratch(brain.db, brain.docId, brain.epoch);
      const replica = await custodyReplica(brain.db, brain.workspaceId, brain.docId);
      try {
        expect(replayed.getText('source').toString()).toBe(content);
        expectSameDocument(replayed, replica);
      } finally {
        replayed.destroy();
        replica.destroy();
      }
    }
    expect(await storedRows(brain.db, brain.docId)).toHaveLength(edits.length + 1);
  } finally {
    brain.close();
  }
});

test('a file edit merged with a concurrent canonical edit stores only the merge result', async () => {
  const lines = paragraphs('Merged');
  const original = markdown(lines);
  const brain = await importedBrain(original);
  try {
    const live = await replayFromScratch(brain.db, brain.docId, brain.epoch);
    const tabEdit = captureEdit(live, (text) => {
      const at = text.toString().indexOf('Merged paragraph 3 ');
      text.insert(at, 'Typed in a tab. ');
    });
    await brain.db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId: brain.docId,
        epoch: brain.epoch,
        seq: 2,
        bytes: tabEdit,
        principal: 'user',
        session: 'tab',
        brainId: brain.projectId,
        actorTimestamp: Date.now(),
      }),
    );
    const external = original.replace(
      'Merged paragraph 250 carries enough',
      'Merged paragraph 250 was edited on disk with',
    );
    expect((await brain.ingest(external)).kind).toBe('accepted');
    const rows = await storedRows(brain.db, brain.docId);
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3]);
    expect(rows[2]?.total_bytes).toBeLessThan(SMALL_EDIT_ROW_BYTES);
    const replayed = await replayFromScratch(brain.db, brain.docId, brain.epoch);
    const replica = await custodyReplica(brain.db, brain.workspaceId, brain.docId);
    try {
      const text = replayed.getText('source').toString();
      expect(text).toContain('Typed in a tab. Merged paragraph 3 ');
      expect(text).toContain('Merged paragraph 250 was edited on disk with prose');
      expectSameDocument(replayed, replica);
      const peer = new Y.Doc();
      try {
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(live));
        await brain.db.transaction((tx) => {
          Y.applyUpdate(
            peer,
            readBinaryPayload(tx, 'update', {
              docId: brain.docId,
              epoch: brain.epoch,
              seq: 3,
            }),
          );
        });
        expect(peer.store.pendingStructs).toBeNull();
        expectSameDocument(peer, replayed);
      } finally {
        peer.destroy();
      }
    } finally {
      live.destroy();
      replayed.destroy();
      replica.destroy();
    }
  } finally {
    brain.close();
  }
});

test('re-staged imports store diffs that replay across a database reload and later file intake', async () => {
  const dbPath = join(stateDir, 'project.sqlite');
  let db = openNodeSqliteDb(dbPath);
  await applyLocalBrainMigrations(db);
  const options = {
    folder,
    stateDir,
    projectId: randomUUID(),
    bindingId: randomUUID(),
    generation: randomUUID(),
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2 as const,
    locatorFormatVersion: 1 as const,
  };
  const workspaceId = `${options.bindingId}:${options.generation}:1`;
  const lines = paragraphs('Staged');
  await writeFile(join(folder, 'note.md'), markdown(lines));
  let importer = await LocalBrainImport.open({ ...options, db });
  try {
    expect(await importer.stage()).toBe(1);
    await importer.verify();
    const row = (
      await db.query<{ doc_id: string; epoch: string }>(
        "SELECT doc_id, epoch FROM local_import_files WHERE rel_path = 'note.md'",
      )
    ).rows[0];
    if (!row) throw new Error('Missing imported document');
    const fresh = await replayFromScratch(db, row.doc_id, row.epoch);
    expect(fresh.getText('source').toString()).toBe(markdown(lines));
    fresh.destroy();

    lines[10] = 'Rewritten before the project was activated.';
    await writeFile(join(folder, 'note.md'), markdown(lines));
    await writeFile(join(folder, 'added.md'), '# Added\n\nA file first imported on restage.\n');
    expect(await importer.stage()).toBe(2);
    await importer.verify();
    expect((await storedRows(db, row.doc_id)).at(-1)?.total_bytes).toBeLessThan(
      SMALL_EDIT_ROW_BYTES,
    );

    importer.close();
    db.close();
    db = openNodeSqliteDb(dbPath);
    importer = await LocalBrainImport.open({ ...options, db });

    lines.splice(200, 2, 'Two paragraphs collapsed into one after the reload.');
    await writeFile(join(folder, 'note.md'), markdown(lines));
    expect(await importer.stage()).toBe(2);
    await importer.activate(async () => {});
    const staged = await storedRows(db, row.doc_id);
    expect(staged.map((stored) => stored.seq)).toEqual([1, 2, 3]);
    expect(staged[2]?.total_bytes).toBeLessThan(SMALL_EDIT_ROW_BYTES);

    lines[150] = 'Edited on disk after activation.';
    const content = markdown(lines);
    await writeFile(join(folder, 'note.md'), content);
    const decision = await db.transaction((tx) =>
      reconcileLocalFile(
        tx,
        {
          bindingId: options.bindingId,
          generation: options.generation,
          bindingEpoch: 1,
          docId: parseDocId(row.doc_id),
          relPath: 'note.md',
          bytes: Buffer.from(content),
          expectedHead: { epoch: row.epoch, seq: 3 },
        },
        undefined,
      ),
    );
    expect(decision.kind).toBe('accepted');
    expect((await storedRows(db, row.doc_id)).at(-1)?.total_bytes).toBeLessThan(
      SMALL_EDIT_ROW_BYTES,
    );

    const replayed = await replayFromScratch(db, row.doc_id, row.epoch);
    const replica = await custodyReplica(db, workspaceId, row.doc_id);
    try {
      expect(replayed.getText('source').toString()).toBe(content);
      expectSameDocument(replayed, replica);
    } finally {
      replayed.destroy();
      replica.destroy();
    }
    const added = (
      await db.query<{ doc_id: string; epoch: string }>(
        "SELECT doc_id, epoch FROM local_import_files WHERE rel_path = 'added.md'",
      )
    ).rows[0];
    if (!added) throw new Error('Missing restaged document');
    const addedDoc = await replayFromScratch(db, added.doc_id, added.epoch);
    expect(addedDoc.getText('source').toString()).toBe(
      '# Added\n\nA file first imported on restage.\n',
    );
    addedDoc.destroy();
  } finally {
    importer.close();
    db.close();
  }
});

test('a tab edit concurrent with an external file edit converges with the replayed log and the file', async () => {
  const lines = paragraphs('Shared');
  await writeFile(join(folder, 'note.md'), markdown(lines));
  const residents = new Map<DocumentPath, Y.Doc>();
  const errors: unknown[] = [];
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: stateDir,
    resident: async (name) => residents.get(name),
    invalidateResident: async (name) => {
      residents.get(name)?.destroy();
      residents.delete(name);
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  const active = runtime;
  const persistence = active.storage.collaborationPersistence;
  const lineage = active.storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
  if (!lineage) throw new Error('Missing imported document');
  const resident = new Y.Doc();
  const tab = new Y.Doc();
  type LoadPayload = Parameters<NonNullable<typeof persistence.extension.onLoadDocument>>[0];
  type SyncPayload = Parameters<NonNullable<typeof persistence.extension.beforeSync>>[0];
  try {
    await persistence.extension.onLoadDocument?.({
      document: resident,
      documentName: storedDocumentPath('note.md'),
    } as unknown as LoadPayload);
    residents.set(storedDocumentPath('note.md'), resident);
    const fromTab = { source: 'connection' };
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(resident));
    resident.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== fromTab) Y.applyUpdate(tab, update);
    });
    const send = async (update: Uint8Array): Promise<void> => {
      await persistence.extension.beforeSync?.({
        type: 2,
        payload: update,
        documentName: storedDocumentPath('note.md'),
        context: SOCKET_EDITOR_CONTEXT,
        document: resident,
      } as unknown as SyncPayload);
      Y.applyUpdate(resident, update, fromTab);
    };
    const insertBefore = (needle: string, insertion: string) => (text: Y.Text) => {
      text.insert(text.toString().indexOf(needle), insertion);
    };

    await send(captureEdit(tab, insertBefore('Shared paragraph 5 ', 'First tab edit. ')));
    await expect
      .poll(() => readFile(join(folder, 'note.md'), 'utf8'), { timeout: 10_000 })
      .toContain('First tab edit. ');
    await expect
      .poll(() => LocalProjectionJournal.pending(active.project.db, active.project.bindingId))
      .toEqual([]);
    const unsent = captureEdit(tab, insertBefore('Shared paragraph 100 ', 'Unsent tab edit. '));
    const onDisk = await readFile(join(folder, 'note.md'), 'utf8');
    await writeFile(
      join(folder, 'note.md'),
      onDisk.replace(
        'Shared paragraph 250 carries enough',
        'Shared paragraph 250 was changed by git with',
      ),
    );
    await active.files.reconcile();
    await send(unsent);
    await persistence.drain?.(5000);

    const intake = (await storedRows(active.project.db, lineage.id)).filter((row) =>
      row.session.startsWith('filesync:'),
    );
    expect(intake).toHaveLength(1);
    expect(intake[0]?.total_bytes).toBeLessThan(SMALL_EDIT_ROW_BYTES);

    const text = tab.getText('source').toString();
    expect(text).toContain('First tab edit. Shared paragraph 5 ');
    expect(text).toContain('Unsent tab edit. Shared paragraph 100 ');
    expect(text).toContain('Shared paragraph 250 was changed by git with prose');
    expect(resident.getText('source').toString()).toBe(text);
    const replayed = await replayFromScratch(active.project.db, lineage.id, lineage.epoch);
    try {
      expectReplayMatchesLoadedDocument(replayed, resident);
      expectSameDocument(tab, resident);
    } finally {
      replayed.destroy();
    }
    await active.files.reconcile();
    await expect
      .poll(() => readFile(join(folder, 'note.md'), 'utf8'), { timeout: 10_000 })
      .toBe(text);
    expect(errors).toEqual([]);
  } finally {
    await active.close();
    runtime = undefined;
    resident.destroy();
    tab.destroy();
  }
});
