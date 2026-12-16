import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { stageFileContentInto } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import {
  eraseDeletedPage,
  erasedPage,
  leftoversNaming,
} from '@inkeep/openknowledge-sqlite-storage/doclog/erase-leftovers.test-helper';
import { storedLogHeads } from '@inkeep/openknowledge-sqlite-storage/doclog/log-heads.test-helper';
import { runLinkTablesBackfill } from '@inkeep/openknowledge-sqlite-storage/link-tables/backfill';
import { linkTablesReadiness } from '@inkeep/openknowledge-sqlite-storage/link-tables/readiness';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { SqliteNamespaceRepository } from '@inkeep/openknowledge-sqlite-storage/namespace/repository';
import { replayDocState } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { DEFAULT_SEARCH_DEBOUNCE } from '@inkeep/openknowledge-sqlite-storage/search-projection';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ImportCheckError, LocalBrainImport, type LocalImportOptions } from './import.ts';

let folder: string;
let stateDir: string;
let db: NodeProjectDb;
let importer: LocalBrainImport;
let options: LocalImportOptions;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-local-import-'));
  stateDir = await mkdtemp(join(tmpdir(), 'ok-local-import-state-'));
  db = openNodeSqliteDb(join(stateDir, 'project.sqlite'));
  await applyLocalProjectMigrations(db);
  options = {
    db,
    folder,
    stateDir,
    projectId: randomUUID(),
    bindingId: randomUUID(),
    generation: randomUUID(),
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  };
  importer = await LocalBrainImport.open(options);
});
afterEach(async () => {
  importer.close();
  db.close();
  await rm(folder, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

test('verified import activates without rewriting source files or leaving blank publication work', async () => {
  const bytes = Buffer.from('\uFEFF# imported\r\n');
  await writeFile(join(folder, 'note.md'), bytes);
  expect(await importer.stage()).toBe(1);
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'preparing' },
  ]);
  let published = false;
  await importer.activate(async () => {
    published = true;
  });
  expect(published).toBe(true);
  expect(await readFile(join(folder, 'note.md'))).toEqual(bytes);
  expect(await LocalProjectionJournal.pending(db, options.bindingId)).toEqual([]);
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
  expect((await db.query('SELECT bytes FROM recovery_version')).rows).toHaveLength(1);
});

test.skipIf(process.platform === 'win32')(
  'opening an existing folder preserves legacy names and bytes',
  async () => {
    const original = 'CON.md';
    const bytes = Buffer.from('# Existing draft\n');
    await writeFile(join(folder, original), bytes);
    expect(await importer.stage()).toBe(1);
    await importer.verify();
    const namespace = new SqliteNamespaceRepository(db, options.projectId);
    const listed = await namespace.listFiles({ folder: null, recursive: false });
    expect(listed.rows.map((row) => row.path)).toEqual([original]);
    expect(await readFile(join(folder, original))).toEqual(bytes);
  },
);

test('each captured document queues its search job on the database clock', async () => {
  importer.close();
  db.close();
  const clock = 1_800_000_000_000;
  db = openNodeSqliteDb(join(stateDir, 'project.sqlite'), { now: () => clock });
  options = { ...options, db };
  importer = await LocalBrainImport.open(options);
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, 'plan.md'), '# Plan\n');

  expect(await importer.stage()).toBe(2);

  const docs = await db.query<{ doc_id: string }>('SELECT doc_id FROM docs ORDER BY doc_id');
  expect(docs.rows).toHaveLength(2);
  expect(
    (await db.query('SELECT doc_id, available_at FROM search_jobs ORDER BY doc_id')).rows,
  ).toEqual(
    docs.rows.map(({ doc_id }) => ({
      doc_id,
      available_at: clock + DEFAULT_SEARCH_DEBOUNCE.trailingMs,
    })),
  );
});

test('folder import keeps the folder listing and its revision current as files come and go', async () => {
  await mkdir(join(folder, 'notes'));
  await writeFile(join(folder, 'notes/file10.md'), '# ten\n');
  await writeFile(join(folder, 'notes/file2.mdx'), '# two\n');
  expect(await importer.stage()).toBe(2);
  await importer.verify();
  const namespace = new SqliteNamespaceRepository(db, options.projectId);
  const root = await namespace.listFiles({ folder: null, recursive: false });
  expect(root.rows).toEqual([
    expect.objectContaining({ kind: 'folder', path: 'notes', hasChildren: true }),
  ]);
  const folderId = root.rows[0]?.id;
  if (folderId === undefined) throw new Error('imported folder missing');
  const listedIn = async () => {
    const listed = await namespace.listFiles({ folder: { id: folderId }, recursive: false });
    return { paths: listed.rows.map((row) => row.path).sort(), revision: listed.folderRevision };
  };
  const both = await listedIn();
  expect(both.paths).toEqual(['notes/file10.md', 'notes/file2.mdx']);

  await unlink(join(folder, 'notes/file2.mdx'));
  expect(await importer.stage()).toBe(1);
  await importer.verify();
  const one = await listedIn();
  expect(one.paths).toEqual(['notes/file10.md']);
  expect(one.revision).not.toBe(both.revision);
  expect((await namespace.readRevisions([folderId])).revisions).toEqual([one.revision]);

  await writeFile(join(folder, 'notes/file2.mdx'), '# two again\n');
  expect(await importer.stage()).toBe(2);
  const again = await listedIn();
  expect(again.paths).toEqual(['notes/file10.md', 'notes/file2.mdx']);
  expect(again.revision).not.toBe(one.revision);
});

test('a failed locator publication leaves SQLite non-authoritative and resumes after restart', async () => {
  await writeFile(join(folder, 'note.md'), 'old');
  await importer.stage();
  await expect(
    importer.activate(async () => {
      throw new Error('locator unavailable');
    }),
  ).rejects.toThrow('locator unavailable');
  importer.close();
  db.close();
  db = openNodeSqliteDb(join(stateDir, 'project.sqlite'));
  options = { ...options, db };
  importer = await LocalBrainImport.open(options);
  await writeFile(join(folder, 'note.md'), 'new');
  await importer.stage();
  await importer.activate(async () => {});
  expect((await db.query('SELECT doc_id FROM docs')).rows).toHaveLength(1);
  expect((await db.query('SELECT seq FROM doc_updates ORDER BY seq')).rows).toEqual([
    { seq: 1 },
    { seq: 2 },
  ]);
  expect(
    (await db.query('SELECT bytes FROM recovery_version ORDER BY id')).rows.map((row) =>
      Buffer.from(row.bytes as Uint8Array).toString(),
    ),
  ).toEqual(['old', 'new']);
});

test('a changed re-import appends after the stored head and commits custody at the operation that projects it', async () => {
  await writeFile(join(folder, 'note.md'), 'old');
  await importer.stage();
  const imported = (
    await db.query<{ doc_id: string; epoch: string }>(
      'SELECT doc_id, epoch FROM local_import_files',
    )
  ).rows[0];
  if (!imported) throw new Error('Missing imported file');
  const docId = parseDocId(imported.doc_id);
  const between = new Y.Doc();
  await replayDocState(db, between, docId, imported.epoch);
  const bytes = stageFileContentInto(between, 'between');
  between.destroy();
  await db.transaction((tx) =>
    appendLogUpdate(tx, {
      docId,
      epoch: imported.epoch,
      bytes,
      principal: 'user',
      session: 'editor',
      brainId: options.projectId,
      actorTimestamp: Date.now(),
    }),
  );

  await writeFile(join(folder, 'note.md'), 'new');
  await importer.stage();
  await importer.stage();

  expect((await db.query('SELECT seq FROM doc_updates ORDER BY seq')).rows).toEqual([
    { seq: 1 },
    { seq: 2 },
    { seq: 3 },
  ]);
  expect(await storedLogHeads(db)).toEqual([
    { doc: imported.doc_id, epoch: imported.epoch, head: 3 },
  ]);
  expect((await db.query('SELECT seq FROM local_import_files')).rows).toEqual([{ seq: 3 }]);
  const staged = await importObligations();
  expect(staged.map((obligation) => [obligation.seq, obligation.settled_at])).toEqual([
    [1, null],
    [3, null],
  ]);
  const projecting = staged[1]?.operation_id;
  expect(await importCustodySeqs()).toEqual([
    { doc_id: imported.doc_id, replica: projecting, base: projecting, mapping: projecting },
  ]);
  await importer.activate(async () => {});
  expect((await importObligations()).map((obligation) => obligation.operation_id)).toEqual(
    staged.map((obligation) => obligation.operation_id),
  );
  expect(await importCustodySeqs()).toEqual([
    { doc_id: imported.doc_id, replica: projecting, base: projecting, mapping: projecting },
  ]);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('new');
});

test('a re-import of a file whose page row was erased takes it in as a new page and leaves no import row naming the erased one', async () => {
  await writeFile(join(folder, 'note.md'), 'old');
  await importer.stage();
  const [erased] = (await db.query<{ doc_id: string }>('SELECT doc_id FROM local_import_files'))
    .rows;
  if (!erased) throw new Error('Missing imported file');
  const page = await erasedPage(db, erased.doc_id);
  expect(await eraseDeletedPage(db, erased.doc_id, options.projectId)).toBe('erased');
  const before = await leftoversNaming(db, page);
  expect(before).toHaveProperty('local_import_files', 1);

  await writeFile(join(folder, 'note.md'), 'new');
  await importer.stage();

  const { local_import_files: _rebound, ...stillErasedByTheLocalStep } = before;
  expect(await leftoversNaming(db, page)).toEqual(stillErasedByTheLocalStep);
  const [reimported] = (
    await db.query<{ doc_id: string; epoch: string }>(
      'SELECT doc_id, epoch FROM local_import_files',
    )
  ).rows;
  expect(reimported?.doc_id).not.toBe(erased.doc_id);
  expect(
    (
      await db.query('SELECT current_epoch AS epoch FROM docs WHERE doc_id = ?', [
        reimported?.doc_id,
      ])
    ).rows,
  ).toEqual([{ epoch: reimported?.epoch }]);
});

test('each captured page commits custody at its projection operation, and activation records no other', async () => {
  await writeFile(join(folder, 'a.md'), '# a\n');
  await mkdir(join(folder, 'notes'));
  await writeFile(join(folder, 'notes/b.mdx'), '# b\n');
  await writeFile(join(folder, 'diagram.mmd'), 'graph TD;\n');
  expect(await importer.stage()).toBe(3);

  const staged = await importObligations();
  expect(staged.map((obligation) => [obligation.rel_path, obligation.settled_at]).sort()).toEqual([
    ['a.md', null],
    ['diagram.mmd', null],
    ['notes/b.mdx', null],
  ]);
  const heads = new Map((await storedLogHeads(db)).map((head) => [head.doc, head.head]));
  expect(staged.map((obligation) => obligation.seq)).toEqual(
    staged.map((obligation) => heads.get(obligation.doc_id)),
  );
  const atOperations = staged
    .map(({ doc_id, operation_id }) => ({
      doc_id,
      replica: operation_id,
      base: operation_id,
      mapping: operation_id,
    }))
    .sort((a, b) => (a.doc_id < b.doc_id ? -1 : 1));
  expect(await importCustodySeqs()).toEqual(atOperations);

  await importer.activate();
  const activated = await importObligations();
  expect(activated.map((obligation) => obligation.operation_id)).toEqual(
    staged.map((obligation) => obligation.operation_id),
  );
  expect(activated.every((obligation) => obligation.settled_at !== null)).toBe(true);
  expect(await importCustodySeqs()).toEqual(atOperations);
  expect(await LocalProjectionJournal.pending(db, options.bindingId)).toEqual([]);
});

test('each obligation the import records is the row the projection view mints for that page', async () => {
  await mkdir(join(folder, 'notes'));
  await writeFile(join(folder, 'notes/a.md'), '# a\n');
  await writeFile(join(folder, 'b.mdx'), '# b\n');
  await writeFile(join(folder, 'diagram.mmd'), 'graph TD;\n');
  await writeFile(join(folder, 'moved.md'), '# moved\n');
  await writeFile(join(folder, 'removed.md'), '# removed\n');
  await importer.stage();
  const first = await obligationsTheViewMints();
  expect(first.view).toEqual(first.recorded);

  for (const [relPath, history] of [
    ['moved.md', { rel_path: 'elsewhere/moved.md', deleted: 0 }],
    ['removed.md', { rel_path: 'removed.md', deleted: 1 }],
  ] as const) {
    const latest = first.recorded.find((row) => row.rel_path === relPath);
    if (!latest) throw new Error(`Missing obligation for ${relPath}`);
    await db.query(
      `INSERT INTO local_projection_obligations
        (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted, settled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        options.bindingId,
        latest.generation,
        latest.binding_epoch,
        latest.doc_id,
        latest.epoch,
        latest.seq,
        latest.path_revision,
        history.rel_path,
        history.deleted,
        Date.now(),
      ],
    );
  }
  await db.query('UPDATE local_import_manifests SET verified_round = NULL');
  for (const relPath of ['notes/a.md', 'moved.md', 'removed.md'])
    await writeFile(join(folder, relPath), `# ${relPath} changed\n`);
  await importer.stage();

  const resumed = await obligationsTheViewMints();
  expect(resumed.recorded.map((row) => [row.rel_path, row.path_revision]).sort()).toEqual([
    ['b.mdx', 1],
    ['diagram.mmd', 1],
    ['moved.md', 2],
    ['notes/a.md', 1],
    ['removed.md', 2],
  ]);
  expect(resumed.view).toEqual(resumed.recorded);
});

test('a first import builds its links through the import window, so the backfill has nothing to do', async () => {
  await writeFile(join(folder, 'heron.md'), '# Heron\n\nSee [[egret]].\n');
  await writeFile(join(folder, 'egret.md'), '# Egret\n');
  await writeFile(join(folder, 'diagram.mmd'), 'graph TD;\n');
  expect(await importer.stage()).toBe(3);
  await importer.activate();

  const live = await db.query<{ doc_id: string }>(
    'SELECT doc_id FROM docs WHERE deleted_at IS NULL ORDER BY doc_id',
  );
  expect(
    (await db.query<{ doc_id: string }>('SELECT doc_id FROM lg_doc ORDER BY doc_id')).rows,
  ).toEqual(live.rows);
  expect(
    (
      await db.query<{ cause: string; pages: number }>(
        'SELECT cause, count(*) AS pages FROM lg_mirror_wait GROUP BY cause',
      )
    ).rows,
  ).toEqual([{ cause: 'import', pages: live.rows.length }]);
  expect(await db.transaction((tx) => linkTablesReadiness(tx, db.now()))).toEqual({
    kind: 'not-ready',
    condition: 'import-window',
  });
  expect(await runLinkTablesBackfill(db)).toEqual({ steps: [], settled: true });
});

test('a page tombstoned in a resumed round settles its removal and leaves the other pages at their operations', async () => {
  await writeFile(join(folder, 'kept.md'), '# kept\n');
  await writeFile(join(folder, 'board.excalidraw'), '{"type":"scene"}');
  expect(await importer.stage()).toBe(2);
  await db.query('UPDATE local_import_manifests SET verified_round = NULL');
  await rm(join(folder, 'board.excalidraw'));
  expect(await importer.stage()).toBe(0);
  await importer.activate();

  const obligations = await importObligations();
  expect(obligations.every((obligation) => obligation.settled_at !== null)).toBe(true);
  expect(
    obligations
      .filter((obligation) => obligation.rel_path === 'board.excalidraw')
      .map((obligation) => obligation.deleted),
  ).toEqual([0, 1]);
  const kept = obligations.filter((obligation) => obligation.rel_path === 'kept.md');
  expect(kept).toHaveLength(1);
  expect((await importCustodySeqs()).find((row) => row.doc_id === kept[0]?.doc_id)).toEqual({
    doc_id: kept[0]?.doc_id,
    replica: kept[0]?.operation_id,
    base: kept[0]?.operation_id,
    mapping: kept[0]?.operation_id,
  });
});

test('an import begun before custody followed projection operations still takes in a page changed on resume and hands its stored custody sequence to the first sync', async () => {
  for (const text of ['one', 'two', 'three']) {
    await writeFile(join(folder, 'note.md'), text);
    await importer.stage();
  }
  expect(await importCustodySeqs()).toEqual([
    expect.objectContaining({ replica: 3, base: 3, mapping: 3 }),
  ]);
  await db.query('DELETE FROM local_projection_obligations');
  await db.query("DELETE FROM sqlite_sequence WHERE name = 'local_projection_obligations'");

  await writeFile(join(folder, 'note.md'), 'four');
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  expect(await importer.stage()).toBe(1);
  await importer.activate();

  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
  const base = (await db.query<{ base_bytes: Uint8Array }>('SELECT base_bytes FROM base_content'))
    .rows[0]?.base_bytes;
  expect(Buffer.from(base ?? []).toString('utf8')).toBe('four');
  const custody = await importCustodySeqs();
  expect(custody).toEqual([expect.objectContaining({ base: 4 })]);
  expect(importer.takeVerifiedFiles().map(({ docId, baseSeq }) => ({ docId, baseSeq }))).toEqual([
    { docId: custody[0]?.doc_id, baseSeq: 4 },
  ]);
});

test('a racing edit during locator publication activates the captured text and leaves the edit to the first sync', async () => {
  await writeFile(join(folder, 'note.md'), 'old');
  await importer.stage();
  await importer.activate(async () => {
    await writeFile(join(folder, 'note.md'), 'racing');
  });
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
  const base = (await db.query<{ base_bytes: Uint8Array }>('SELECT base_bytes FROM base_content'))
    .rows[0]?.base_bytes;
  expect(Buffer.from(base ?? []).toString('utf8')).toBe('old');
  expect(importer.takeVerifiedFiles()).toEqual([]);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('racing');
});

test('a page changed on disk after its capture still has its stored copy checked, so a corrupt copy fails the import', async () => {
  await writeFile(join(folder, 'note.md'), 'captured');
  await writeFile(join(folder, 'other.md'), 'other');
  await importer.stage();
  await writeFile(join(folder, 'note.md'), 'edited after capture');
  await db.query(
    "UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB) WHERE doc_id = (SELECT doc_id FROM local_import_files WHERE rel_path = 'note.md')",
  );
  await expect(importer.activate(async () => {})).rejects.toMatchObject({
    failures: [{ file: 'note.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  });
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'preparing' },
  ]);
});

test('a captured page removed from disk before verify still has its stored copy checked, so a corrupt copy fails the import', async () => {
  await writeFile(join(folder, 'note.md'), 'captured');
  await writeFile(join(folder, 'other.md'), 'other');
  await importer.stage();
  await unlink(join(folder, 'note.md'));
  await db.query(
    "UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB) WHERE doc_id = (SELECT doc_id FROM local_import_files WHERE rel_path = 'note.md')",
  );
  await expect(importer.activate(async () => {})).rejects.toMatchObject({
    failures: [{ file: 'note.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  });
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'preparing' },
  ]);
});

test('a page changed after its capture is not handed to the first sync as verified even when verify reads it settled, while an unchanged page is', async () => {
  await writeFile(join(folder, 'note.md'), 'captured');
  await writeFile(join(folder, 'other.md'), 'other');
  await importer.stage();
  await writeFile(join(folder, 'note.md'), 'edited after capture');
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  await importer.activate(async () => {});

  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
  const paths = new Map(
    (
      await db.query<{ doc_id: string; rel_path: string }>(
        'SELECT doc_id, rel_path FROM local_import_files',
      )
    ).rows.map((row) => [row.doc_id, row.rel_path]),
  );
  expect(importer.takeVerifiedFiles().map(({ docId }) => paths.get(docId))).toEqual(['other.md']);
});

test('canonical and custody failures roll back the imported file together', async () => {
  await writeFile(join(folder, 'note.md'), 'retained on disk');
  await db.query(`CREATE TRIGGER refuse_import BEFORE INSERT ON base_content
    BEGIN SELECT RAISE(ABORT, 'custody unavailable'); END`);
  await expect(importer.stage()).rejects.toThrow('custody unavailable');
  expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([]);
  expect((await db.query('SELECT doc_id FROM doc_updates')).rows).toEqual([]);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('retained on disk');
});

test('canonical corruption is detected before the locator is published', async () => {
  await writeFile(join(folder, 'note.md'), 'original');
  await importer.stage();
  await db.query('DELETE FROM doc_updates');
  let published = false;
  await expect(
    importer.activate(async () => {
      published = true;
    }),
  ).rejects.toMatchObject({ failures: [{ file: 'note.md', mismatch: 'history' }] });
  expect(published).toBe(false);
});

const docOf = (relPath: string) =>
  `(SELECT doc_id FROM local_import_files WHERE rel_path = '${relPath}')`;

async function checkFailure(): Promise<ImportCheckError> {
  const outcome = await importer.verify().then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(outcome instanceof ImportCheckError))
    throw new Error(`Expected a failed check, got ${outcome}`);
  return outcome;
}

async function verifiedRound(): Promise<string | null | undefined> {
  return (
    await db.query<{ verified_round: string | null }>(
      'SELECT verified_round FROM local_import_manifests WHERE binding_id = ?',
      [options.bindingId],
    )
  ).rows[0]?.verified_round;
}

test('a check that finds damaged pages goes on through every page and fails naming each one with what does not match', async () => {
  for (const name of ['a', 'b', 'c', 'd'])
    await writeFile(join(folder, `${name}.md`), `# ${name}\n`);
  await importer.stage();
  await db.query(
    `UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB) WHERE doc_id IN (${docOf('a.md')}, ${docOf('c.md')})`,
  );
  await db.query(`DELETE FROM doc_updates WHERE doc_id = ${docOf('d.md')}`);

  const failed = await checkFailure();

  expect([...failed.failures].sort((x, y) => x.file.localeCompare(y.file))).toEqual([
    { file: 'a.md', mismatch: 'stored-copy' },
    { file: 'c.md', mismatch: 'stored-copy' },
    { file: 'd.md', mismatch: 'history' },
  ]);
  expect(failed.failureCount).toBe(3);
  expect(failed.message).toContain("OpenKnowledge's copies of 3 files don't match the files");
  for (const named of ['a.md (stored copy)', 'c.md (stored copy)', 'd.md (edit history)'])
    expect(failed.message).toContain(named);
  expect(failed.message).not.toContain('b.md');
  expect(await verifiedRound()).toBeNull();
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'preparing' },
  ]);
});

test('a check that finds more damaged pages than it keeps counts every one and names the first ten', async () => {
  for (let index = 0; index < 103; index++)
    await writeFile(join(folder, `page-${String(index).padStart(3, '0')}.md`), `page ${index}`);
  await importer.stage();
  await db.query("UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB)");

  const failed = await checkFailure();

  expect(failed.failureCount).toBe(103);
  expect(failed.failures).toHaveLength(100);
  expect(new Set(failed.failures.map(({ file }) => file)).size).toBe(100);
  expect(failed.message.match(/\(stored copy\)/g)).toHaveLength(10);
  expect(failed.message).toMatch(/ and 93 more\. Your files on disk are unchanged\.$/);
});

test('a stored update that does not apply counts as an edit history failure, and the check goes on to the other pages', async () => {
  for (const name of ['a', 'b']) await writeFile(join(folder, `${name}.md`), `# ${name}\n`);
  await importer.stage();
  await db.query(
    `UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB) WHERE doc_id = ${docOf('b.md')}`,
  );
  const updates = (
    await db.query<{ seq: number; bytes0: Uint8Array }>(
      `SELECT seq, bytes0 FROM doc_updates WHERE doc_id = ${docOf('a.md')}`,
    )
  ).rows;
  expect(updates.length).toBeGreaterThan(0);
  for (const update of updates)
    await db.query(
      `UPDATE doc_updates SET bytes0 = ? WHERE doc_id = ${docOf('a.md')} AND seq = ?`,
      [Buffer.alloc(update.bytes0.byteLength, 0xff), update.seq],
    );

  const failed = await checkFailure();

  expect([...failed.failures].sort((x, y) => x.file.localeCompare(y.file))).toEqual([
    { file: 'a.md', mismatch: 'history' },
    { file: 'b.md', mismatch: 'stored-copy' },
  ]);
});

test('a page whose stored edit history replays to other text than its stored copy counts as an edit history failure', async () => {
  await writeFile(join(folder, 'note.md'), 'first');
  await importer.stage();
  await writeFile(join(folder, 'note.md'), 'second');
  await importer.stage();
  expect(
    (await db.query("SELECT seq FROM local_import_files WHERE rel_path = 'note.md'")).rows,
  ).toEqual([{ seq: 2 }]);
  await db.query("UPDATE local_import_files SET seq = 1 WHERE rel_path = 'note.md'");

  const failed = await checkFailure();

  expect(failed.failures).toEqual([{ file: 'note.md', mismatch: 'history' }]);
});

test('a check that fails after one that passed leaves the import unverified, so activation checks again and fails', async () => {
  await writeFile(join(folder, 'note.md'), 'original');
  await importer.stage();
  await importer.verify();
  expect(await verifiedRound()).not.toBeNull();
  await db.query(
    `UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB) WHERE doc_id = ${docOf('note.md')}`,
  );

  await checkFailure();

  expect(await verifiedRound()).toBeNull();
  await expect(importer.activate()).rejects.toBeInstanceOf(ImportCheckError);
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'preparing' },
  ]);
});

test('a failed check names each file with its unsafe characters spelled out and keeps the raw path in its failures', () => {
  const file = 'notes/a‮b\nc.md';

  const failed = new ImportCheckError([{ file, mismatch: 'stored-copy' }], 1);

  expect(failed.message).toContain('notes/a\\u202eb\\u000ac.md (stored copy)');
  expect(failed.message).not.toContain('‮');
  expect(failed.message).not.toContain('\n');
  expect(failed.failures).toEqual([{ file, mismatch: 'stored-copy' }]);
  expect(failed.code).toBe('import-check-failed');
});

test('a check stopped part-way stops before the next page and leaves the import unverified, so the next open checks it again and activates', async () => {
  for (let index = 0; index < 20; index++)
    await writeFile(join(folder, `page-${index}.md`), `page ${index}`);
  await importer.stage();
  const stop = new AbortController();
  const checkedPages: number[] = [];

  const checking = importer.verify((progress) => {
    if (progress.done === 0) return;
    checkedPages.push(progress.done);
    if (progress.done === 5) stop.abort(new Error('closing'));
  }, stop.signal);

  await expect(checking).rejects.toThrow('closing');
  expect(checkedPages).toEqual([1, 2, 3, 4, 5]);
  expect(await verifiedRound()).toBeNull();
  importer.close();
  importer = await LocalBrainImport.open(options);
  expect(await importer.stage()).toBe(0);
  await importer.verify();
  await importer.activate();
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
});

test('a second importer cannot acquire the same folder', async () => {
  await expect(LocalBrainImport.open(options)).rejects.toThrow('already held');
});

test('a published locator recovers activation without importing later disk changes as a new baseline', async () => {
  await writeFile(join(folder, 'note.md'), 'verified import');
  await importer.stage();
  await db.query(`CREATE TRIGGER refuse_activation BEFORE UPDATE OF state ON local_projection_bindings
    WHEN NEW.state = 'active' BEGIN SELECT RAISE(ABORT, 'activation interrupted'); END`);
  await expect(importer.activate()).rejects.toThrow('activation interrupted');
  expect(JSON.parse(await readFile(join(brainLockDir(folder), 'brain.json'), 'utf8'))).toEqual({
    formatVersion: 1,
    projectId: options.projectId,
    generation: options.generation,
  });
  await writeFile(join(folder, 'note.md'), 'edited after publication');
  importer.close();
  await db.query('DROP TRIGGER refuse_activation');
  db.close();
  db = openNodeSqliteDb(join(stateDir, 'project.sqlite'));
  options = { ...options, db };
  importer = await LocalBrainImport.open(options);
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
  expect((await db.query('SELECT seq FROM doc_updates')).rows).toHaveLength(1);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('edited after publication');
  await expect(importer.stage()).rejects.toThrow('file intake');
});

test('activation keeps one custody copy per document beside the raw import snapshot', async () => {
  await writeFile(join(folder, 'a.md'), '# a\n');
  await writeFile(join(folder, 'b.md'), '# b\n');
  expect(await importer.stage()).toBe(2);
  await importer.activate();
  const live = `${options.bindingId}:${options.generation}:1`;
  for (const table of ['replica', 'base_content', 'doc_mapping']) {
    expect(
      (await db.query<{ workspace_id: string }>(`SELECT workspace_id FROM ${table}`)).rows,
    ).toEqual([{ workspace_id: live }, { workspace_id: live }]);
  }
  expect(
    (await db.query('SELECT workspace_id, reason FROM recovery_version ORDER BY rel_path')).rows,
  ).toEqual([
    { workspace_id: `import:${options.bindingId}`, reason: 'initial-import' },
    { workspace_id: `import:${options.bindingId}`, reason: 'initial-import' },
  ]);
});

test('staging reports scanning and per-document progress, the check its own progress, and activation after a check only that it activates', async () => {
  await writeFile(join(folder, 'a.md'), '# a\n');
  await writeFile(join(folder, 'b.md'), '# b\n');
  await writeFile(join(folder, 'c.md'), '# c\n');
  const staged: { phase: string; done: number; total: number }[] = [];
  const checked: typeof staged = [];
  const activated: typeof staged = [];
  await importer.stage((progress) => staged.push({ ...progress }));
  await importer.verify((progress) => checked.push({ ...progress }));
  await importer.activate(undefined, (progress) => activated.push({ ...progress }));
  expect(staged).toEqual([
    { phase: 'scanning', done: 0, total: 0 },
    { phase: 'importing', done: 1, total: 3 },
    { phase: 'importing', done: 2, total: 3 },
    { phase: 'importing', done: 3, total: 3 },
  ]);
  expect(checked).toEqual([
    { phase: 'verifying', done: 0, total: 3 },
    { phase: 'verifying', done: 1, total: 3 },
    { phase: 'verifying', done: 2, total: 3 },
    { phase: 'verifying', done: 3, total: 3 },
  ]);
  expect(activated).toEqual([{ phase: 'activating', done: 0, total: 0 }]);
});

test('a directory re-spelled between staging passes is taken in under its new spelling, so the import completes', async () => {
  const nfc = 'Café'.normalize('NFC');
  const nfd = nfc.normalize('NFD');
  await mkdir(join(folder, nfc));
  await writeFile(join(folder, nfc, 'a.md'), '# a\n');
  await importer.stage();
  expect(
    (await db.query('SELECT name, name_fold FROM folders WHERE deleted_at IS NULL')).rows,
  ).toEqual([{ name: nfc, name_fold: nfc }]);
  expect(
    (await db.query('SELECT name, name_fold FROM docs WHERE deleted_at IS NULL')).rows,
  ).toEqual([{ name: 'a.md', name_fold: 'a.md' }]);

  const [first] = (
    await db.query<{ doc_id: string }>("SELECT doc_id FROM docs WHERE name = 'a.md'")
  ).rows;
  await rename(join(folder, nfc), join(folder, nfd));
  await writeFile(join(folder, nfd, 'b.md'), '# b\n');
  await writeFile(join(folder, nfd, 'A.mdx'), '# A\n');

  await importer.stage();
  expect((await db.query('SELECT name FROM folders WHERE deleted_at IS NULL')).rows).toEqual([
    { name: nfd },
  ]);
  expect(
    (await db.query('SELECT doc_id, name FROM docs WHERE deleted_at IS NULL ORDER BY name')).rows,
  ).toEqual([
    { doc_id: first?.doc_id, name: 'a.md' },
    { doc_id: expect.any(String), name: 'b.md' },
  ]);
  await importer.activate();
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a stored folder that is now excluded and unreadable does not stop a resumed import',
  async () => {
    let hidden = false;
    options = {
      ...options,
      filter: {
        isExcluded: (relPath) => hidden && relPath.startsWith('secret/'),
        isDirExcluded: (relPath) =>
          hidden && (relPath === 'secret' || relPath.startsWith('secret/')),
      },
    };
    importer.close();
    importer = await LocalBrainImport.open(options);
    await mkdir(join(folder, 'secret', 'inner'), { recursive: true });
    await writeFile(join(folder, 'secret', 'inner', 'b.md'), '# b\n');
    await writeFile(join(folder, 'a.md'), '# a\n');
    await importer.stage();

    hidden = true;
    await chmod(join(folder, 'secret'), 0o000);
    try {
      await importer.stage();
      await importer.activate();
    } finally {
      await chmod(join(folder, 'secret'), 0o755);
    }
    expect(
      (await db.query("SELECT name FROM docs WHERE deleted_at IS NULL AND name = 'a.md'")).rows,
    ).toEqual([{ name: 'a.md' }]);
  },
);

test('an opener that asks for format 3 activates the folder with a format 3 locator', async () => {
  importer.close();
  importer = await LocalBrainImport.open({
    ...options,
    versionCeiling: 3,
    locatorFormatVersion: 3,
  });
  await writeFile(join(folder, 'note.md'), '# converged\n');
  await importer.stage();
  await importer.activate();
  expect(JSON.parse(await readFile(join(brainLockDir(folder), 'brain.json'), 'utf8'))).toEqual({
    formatVersion: 3,
    projectId: options.projectId,
    generation: options.generation,
  });
});

test('format 3 without the raised ceiling is refused before anything is opened', async () => {
  importer.close();
  await expect(
    LocalBrainImport.open({ ...options, versionCeiling: 2, locatorFormatVersion: 3 }),
  ).rejects.toThrow('version ceiling');
  importer = await LocalBrainImport.open(options);
});

test('text-only classes stage, verify and activate with their extension in the document name', async () => {
  await writeFile(join(folder, 'diagram.mmd'), 'graph TD;\n  a-->b;\n');
  await writeFile(join(folder, 'board.excalidraw'), '{"type":"scene"}');
  await mkdir(join(folder, 'data'));
  await writeFile(join(folder, 'data/run.log'), 'line one\n');
  expect(await importer.stage()).toBe(3);
  await importer.activate();
  expect(
    (
      await db.query<{ name: string }>(
        'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
      )
    ).rows,
  ).toEqual([{ name: 'board.excalidraw' }, { name: 'diagram.mmd' }, { name: 'run.log' }]);
  expect(
    (
      await db.query<{ rel_path: string }>(
        'SELECT DISTINCT rel_path FROM local_projection_obligations WHERE binding_id = ? ORDER BY rel_path',
        [options.bindingId],
      )
    ).rows.map((row) => row.rel_path),
  ).toEqual(['board.excalidraw', 'data/run.log', 'diagram.mmd']);
});

test('a text-only import replays to the file bytes without a markdown parse', async () => {
  await writeFile(join(folder, 'query.sql'), 'SELECT 1 -- not markdown\n');
  await importer.stage();
  const docId = (
    await db.query<{ doc_id: string }>(
      "SELECT doc_id FROM docs WHERE name = 'query.sql' AND deleted_at IS NULL",
    )
  ).rows[0]?.doc_id;
  const head = (await storedLogHeads(db)).find((entry) => entry.doc === docId);
  if (!head) throw new Error('text-only import has no log head');
  const doc = new Y.Doc();
  try {
    await replayDocState(db, doc, parseDocId(docId), head.epoch, head.head);
    expect(doc.getText('source').toString()).toBe('SELECT 1 -- not markdown\n');
    expect(doc.getXmlFragment('default').length).toBe(0);
  } finally {
    doc.destroy();
  }
});

test('staging a large folder commits its documents in batches rather than one write per file', async () => {
  importer.close();
  db.close();
  let wrote = false;
  let durableCommits = 0;
  db = openNodeSqliteDb(join(stateDir, 'project.sqlite'), {
    interceptor: (text) => {
      if (text.startsWith('BEGIN')) wrote = false;
      else if (text === 'COMMIT') {
        if (wrote) durableCommits++;
        wrote = false;
      } else if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text)) wrote = true;
    },
  });
  options = { ...options, db };
  importer = await LocalBrainImport.open(options);
  await mkdir(join(folder, 'notes'));
  for (let index = 0; index < 100; index++)
    await writeFile(join(folder, 'notes', `note-${index}.md`), `# Note ${index}\n`);
  durableCommits = 0;

  expect(await importer.stage()).toBe(100);

  expect(durableCommits).toBeLessThanOrEqual(10);
  expect(
    (await db.query<{ count: number }>('SELECT count(*) AS count FROM local_import_files')).rows[0]
      ?.count,
  ).toBe(100);
  await importer.activate(async () => {});
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
});

test('a failure partway through a batch commits none of that batch, and the next stage captures every file', async () => {
  await mkdir(join(folder, 'notes'));
  for (let index = 0; index < 100; index++)
    await writeFile(join(folder, 'notes', `note-${index}.md`), `# Note ${index}\n`);
  await db.query(`CREATE TRIGGER interrupt_import BEFORE INSERT ON local_import_files
    WHEN NEW.rel_path = 'notes/note-50.md'
    BEGIN SELECT RAISE(ABORT, 'interrupted mid-batch'); END`);

  await expect(importer.stage()).rejects.toThrow('interrupted mid-batch');

  const captured = (
    await db.query<{ count: number }>('SELECT count(*) AS count FROM local_import_files')
  ).rows[0]?.count;
  expect(captured).toBeLessThan(100);
  expect((captured ?? 0) % 32).toBe(0);
  expect(
    (await db.query<{ count: number }>('SELECT count(*) AS count FROM docs')).rows[0]?.count,
  ).toBe(captured);
  await db.query('DROP TRIGGER interrupt_import');

  expect(await importer.stage()).toBe(100 - (captured ?? 0));
  expect(
    (await db.query<{ count: number }>('SELECT count(*) AS count FROM local_import_files')).rows[0]
      ?.count,
  ).toBe(100);
  await importer.activate(async () => {});
  expect((await db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
});

test('a mid-import crash resumes in the same round and skips files already captured', async () => {
  await writeFile(join(folder, 'note.md'), '# done first\n');
  await writeFile(join(folder, 'diagram.mmd'), 'graph TD;\n  a-->b;\n');
  expect(await importer.stage()).toBe(2);
  const round = (
    await db.query<{ inventory_round: string }>(
      'SELECT inventory_round FROM local_import_manifests WHERE binding_id = ?',
      [options.bindingId],
    )
  ).rows[0]?.inventory_round;

  importer.close();
  db.close();
  db = openNodeSqliteDb(join(stateDir, 'project.sqlite'));
  options = { ...options, db };
  importer = await LocalBrainImport.open(options);
  await db.query('UPDATE local_import_manifests SET verified_round = NULL');
  await db.query(
    "UPDATE local_import_files SET seen_round = 'crashed-before-capture', content_hash = 'stale' WHERE rel_path = 'diagram.mmd'",
  );
  await writeFile(join(folder, 'diagram.mmd'), 'graph TD;\n  a-->c;\n');

  expect(await importer.stage()).toBe(1);
  await importer.verify();
  expect(
    (
      await db.query<{ inventory_round: string; verified_round: string }>(
        'SELECT inventory_round, verified_round FROM local_import_manifests WHERE binding_id = ?',
        [options.bindingId],
      )
    ).rows[0],
  ).toEqual({ inventory_round: round, verified_round: round });
  expect(
    (
      await db.query<{ name: string; seq: number }>(
        'SELECT d.name AS name, f.seq AS seq FROM local_import_files f JOIN docs d ON d.doc_id = f.doc_id ORDER BY d.name',
      )
    ).rows,
  ).toEqual([
    { name: 'diagram.mmd', seq: 2 },
    { name: 'note.md', seq: 1 },
  ]);
  expect(
    (await db.query<{ count: number }>('SELECT count(*) AS count FROM doc_updates')).rows[0]?.count,
  ).toBe(3);
});

test('a text-only file deleted between a crash and the resume is tombstoned', async () => {
  await writeFile(join(folder, 'board.excalidraw'), '{"type":"scene"}');
  expect(await importer.stage()).toBe(1);
  const round = (
    await db.query<{ inventory_round: string }>(
      'SELECT inventory_round FROM local_import_manifests WHERE binding_id = ?',
      [options.bindingId],
    )
  ).rows[0]?.inventory_round;
  await db.query('UPDATE local_import_manifests SET verified_round = NULL');
  await rm(join(folder, 'board.excalidraw'));
  expect(await importer.stage()).toBe(0);
  expect(
    (await db.query<{ deleted_at: number | null }>('SELECT deleted_at FROM docs')).rows[0]
      ?.deleted_at,
  ).not.toBeNull();
  expect(
    (
      await db.query<{ inventory_round: string }>(
        'SELECT inventory_round FROM local_import_manifests WHERE binding_id = ?',
        [options.bindingId],
      )
    ).rows[0]?.inventory_round,
  ).toBe(round);
});

test('a file that reappears within a resumed round is imported again and verifies', async () => {
  await writeFile(join(folder, 'board.excalidraw'), '{"type":"scene"}');
  expect(await importer.stage()).toBe(1);
  await db.query('UPDATE local_import_manifests SET verified_round = NULL');
  await rm(join(folder, 'board.excalidraw'));
  expect(await importer.stage()).toBe(0);
  await db.query('UPDATE local_import_manifests SET verified_round = NULL');
  await writeFile(join(folder, 'board.excalidraw'), '{"type":"scene"}');
  expect(await importer.stage()).toBe(1);
  expect(
    (
      await db.query<{ name: string }>(
        'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
      )
    ).rows.map((row) => row.name),
  ).toContain('board.excalidraw');
  await importer.activate();
});

test('a csv that is not UTF-8 stays a file and does not block the import', async () => {
  await writeFile(join(folder, 'note.md'), '# note\n');
  await writeFile(join(folder, 'export.csv'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  expect(await importer.stage()).toBe(1);
  await importer.activate();
  expect(
    (await db.query<{ name: string }>('SELECT name FROM docs WHERE deleted_at IS NULL')).rows.map(
      (row) => row.name,
    ),
  ).not.toContain('export.csv');
});

test('a markdown file that is not UTF-8 stays a file and does not block the import', async () => {
  await writeFile(join(folder, 'note.md'), '# note\n');
  await writeFile(join(folder, 'broken.md'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  expect(await importer.stage()).toBe(1);
  await importer.activate();
  expect(
    (await db.query<{ name: string }>('SELECT name FROM docs WHERE deleted_at IS NULL')).rows.map(
      (row) => row.name,
    ),
  ).toEqual(['note.md']);
});

test('an owned text document whose file is emptied stays a document on the next import', async () => {
  await writeFile(join(folder, 'scratch.txt'), 'draft\n');
  expect(await importer.stage()).toBe(1);
  await db.query('UPDATE local_import_manifests SET verified_round = NULL');
  await writeFile(join(folder, 'scratch.txt'), '');
  expect(await importer.stage()).toBe(1);
  expect(
    (
      await db.query<{ count: number }>(
        "SELECT count(*) AS count FROM docs WHERE name = 'scratch.txt' AND deleted_at IS NULL",
      )
    ).rows[0]?.count,
  ).toBe(1);
  await importer.activate();
});

test('an empty text file that no document owns is left to the asset lane', async () => {
  await writeFile(join(folder, 'scratch.txt'), '');
  expect(await importer.stage()).toBe(0);
  await importer.activate();
});

async function importObligations() {
  return (
    await db.query<{
      operation_id: number;
      doc_id: string;
      rel_path: string;
      seq: number;
      deleted: number;
      settled_at: number | null;
    }>(
      'SELECT operation_id, doc_id, rel_path, seq, deleted, settled_at FROM local_projection_obligations WHERE binding_id = ? ORDER BY operation_id',
      [options.bindingId],
    )
  ).rows;
}

interface ObligationRow {
  doc_id: string;
  generation: string;
  binding_epoch: number;
  epoch: string;
  seq: number;
  path_revision: number;
  rel_path: string;
  deleted: number;
}

class RolledBack extends Error {}

async function obligationsTheViewMints(): Promise<{
  recorded: ObligationRow[];
  view: ObligationRow[];
}> {
  const columns = 'doc_id, generation, binding_epoch, epoch, seq, path_revision, rel_path, deleted';
  const latestUnsettled = `SELECT o.operation_id FROM local_projection_obligations o
    WHERE o.binding_id = ? AND o.settled_at IS NULL AND o.operation_id = (
      SELECT MAX(l.operation_id) FROM local_projection_obligations l
      WHERE l.binding_id = o.binding_id AND l.doc_id = o.doc_id)`;
  let recorded: ObligationRow[] = [];
  let view: ObligationRow[] = [];
  await db
    .transaction((tx) => {
      recorded = tx.query<ObligationRow>(
        `SELECT ${columns} FROM local_projection_obligations WHERE operation_id IN (${latestUnsettled}) ORDER BY doc_id`,
        [options.bindingId],
      ).rows;
      const before =
        tx.query<{ last: number | null }>(
          'SELECT MAX(operation_id) AS last FROM local_projection_obligations',
        ).rows[0]?.last ?? 0;
      tx.query(
        `DELETE FROM local_projection_obligations WHERE operation_id IN (${latestUnsettled})`,
        [options.bindingId],
      );
      tx.query("UPDATE local_projection_bindings SET state = 'active' WHERE binding_id = ?", [
        options.bindingId,
      ]);
      view = tx.query<ObligationRow>(
        `SELECT ${columns} FROM local_projection_obligations
         WHERE binding_id = ? AND operation_id > ? AND deleted = 0 ORDER BY doc_id`,
        [options.bindingId, before],
      ).rows;
      throw new RolledBack();
    })
    .catch((error: unknown) => {
      if (!(error instanceof RolledBack)) throw error;
    });
  return { recorded, view };
}

async function importCustodySeqs() {
  return (
    await db.query<{ doc_id: string; replica: number; base: number; mapping: number }>(
      `SELECT r.doc_id, r.seq AS replica, b.seq AS base, m.seq AS mapping FROM replica r
       JOIN base_content b ON b.workspace_id = r.workspace_id AND b.doc_id = r.doc_id
       JOIN doc_mapping m ON m.workspace_id = r.workspace_id AND m.doc_id = r.doc_id
       WHERE r.workspace_id = ? ORDER BY r.doc_id`,
      [`${options.bindingId}:${options.generation}:1`],
    )
  ).rows;
}
