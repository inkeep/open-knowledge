import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CustodyStore,
  daemonFsAdapter,
  type PublicationFsAdapter,
  publicationArtifactPath,
} from '@inkeep/openknowledge-daemon';
import { publishFile } from '@inkeep/openknowledge-native-config';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import {
  eraseDeletedPage,
  erasedPage,
  leftoversNaming,
} from '@inkeep/openknowledge-sqlite-storage/doclog/erase-leftovers.test-helper';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { UpdateAppender } from '@inkeep/openknowledge-sqlite-storage/persistence/append';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  isPublicationArtifactOf,
  publicationArtifactPrefix,
} from '../../daemon/src/publication-artifact.test-helper.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { LocalProjector, localCustodyKey } from './projector.ts';

const publication = vi.hoisted(() => ({
  beforeRename: undefined as ((to: string) => void) | undefined,
  beforeLink: undefined as ((to: string) => void) | undefined,
  removing: undefined as
    | { readonly relPath: string; readonly before?: () => void; readonly after?: () => void }
    | undefined,
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedRename: async (...args: Parameters<typeof server.tracedRename>) => {
      const hook = publication.beforeRename;
      if (hook !== undefined && args[1] === join(folder, 'note.md')) {
        publication.beforeRename = undefined;
        hook(args[1]);
      }
      const removed = removingPath();
      if (args[0] === removed && isAsideOf(args[1], removed))
        return removingFile(() => server.tracedRename(...args));
      return server.tracedRename(...args);
    },
    tracedRm: async (...args: Parameters<typeof server.tracedRm>) =>
      args[0] === removingPath()
        ? removingFile(() => server.tracedRm(...args))
        : server.tracedRm(...args),
    tracedLink: async (...args: Parameters<typeof server.tracedLink>) => {
      const hook = publication.beforeLink;
      if (hook !== undefined && args[1] === join(folder, 'note.md')) {
        publication.beforeLink = undefined;
        hook(args[1]);
      }
      return server.tracedLink(...args);
    },
  };
});

function removingPath(): string | undefined {
  const hooks = publication.removing;
  return hooks === undefined ? undefined : join(folder, hooks.relPath);
}

function isAsideOf(path: string, of: string): boolean {
  return (
    path.startsWith(publicationArtifactPrefix(of, 'capture')) ||
    path.startsWith(publicationArtifactPrefix(of, 'aside'))
  );
}

async function removingFile(remove: () => Promise<void>): Promise<void> {
  const hooks = publication.removing;
  publication.removing = undefined;
  hooks?.before?.();
  await remove();
  hooks?.after?.();
}

let folder: string;
let db: NodeProjectDb;
let source: Y.Doc;
let appender: UpdateAppender;
let projector: LocalProjector;
const brain = randomUUID();
const binding = randomUUID();
const generation = randomUUID();
const doc = parseDocId(randomUUID());
const epoch = randomUUID();

beforeEach(async () => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-local-projector-')));
  db = openNodeSqliteDb(':memory:');
  await applyLocalProjectMigrations(db);
  source = new Y.Doc();
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query(
      `INSERT INTO local_projection_bindings
      (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, ?, 1, 'active', ?)`,
      [binding, brain, generation, folder],
    );
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      doc,
      brain,
      'note.md',
      epoch,
    ]);
  });
  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
});

afterEach(() => {
  publication.beforeRename = undefined;
  publication.beforeLink = undefined;
  publication.removing = undefined;
  appender.destroy();
  source.destroy();
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

async function append(content: string): Promise<void> {
  const vector = Y.encodeStateVector(source);
  source.getText('source').insert(source.getText('source').length, content);
  await appendUpdate(epoch, Y.encodeStateAsUpdate(source, vector));
}

async function appendUpdate(into: string, bytes: Uint8Array): Promise<void> {
  await appender.append(
    {
      epoch: into,
      bytes,
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brain,
        doc,
        timestamp: Date.now(),
        summary: 'Edit',
      },
    },
    'fail-fast',
  );
}

test('a publication hold keeps durable edits off disk until released without blocking a drain', async () => {
  await append('base\n');
  await projector.drain();
  let held = true;
  let witnesses = 0;
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    holdPublication: (relPath) => {
      if (relPath !== 'note.md') return false;
      witnesses++;
      return held;
    },
  });
  await append('unflushed\n');
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('base\n');
  expect(witnesses).toBeGreaterThan(0);
  expect((await LocalProjectionJournal.pending(db, binding)).length).toBeGreaterThan(0);
  held = false;
  expect(await projector.drain({ skip: () => true })).toEqual({ settled: 0, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('base\n');
  await projector.drain();
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('base\nunflushed\n');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
});

test('a publication hold leaves an interrupted publication pending until released', async () => {
  await append('base\n');
  await projector.drain();
  await append('unflushed\n');
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket) throw new Error('missing update ticket');
  const interrupted = new Error('interrupted after writing the publication draft');
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, bytes, options) => {
        await daemonFsAdapter.writeFile(path, bytes, options);
        throw interrupted;
      },
    },
  });
  await expect(projector.drain()).rejects.toBe(interrupted);
  const publication = () =>
    db.transaction((tx) =>
      CustodyStore.fromTransaction(tx).readPublication(localCustodyKey(ticket)),
    );
  expect(await publication()).toMatchObject({ phase: 'prepared' });
  let held = true;
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    holdPublication: (path) => path === 'note.md' && held,
  });
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
  expect(await publication()).not.toBeNull();
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('base\n');
  held = false;
  await projector.recoverOwnedPublications();
  expect(await publication()).toBeNull();
  await projector.drain();
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('base\nunflushed\n');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
});

test('canonical edits reach real files and exact settlement shares the custody transaction', async () => {
  await append('\uFEFF# exact\r\n');
  const last = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (!last) throw new Error('missing ticket');
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('\uFEFF# exact\r\n');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
  expect(await LocalProjectionJournal.isSettled(db, last)).toBe(true);
  await db.transaction((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    expect(custody.readMapping(localCustodyKey(last))?.relPath).toBe('note.md');
    expect(custody.readBase(localCustodyKey(last))?.seq).toBe(last.operationId);
  });
});

test('folder publication preserves assets and resumes a rename interrupted before bookkeeping', async () => {
  const folderId = randomUUID();
  const childId = randomUUID();
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    folderId,
    brain,
    'original',
  ]);
  await db.query(
    'INSERT INTO folders(folder_id, brain_id, parent_folder_id, name) VALUES (?, ?, ?, ?)',
    [childId, brain, folderId, 'child'],
  );
  await projector.drain();
  writeFileSync(join(folder, 'original/child/attachment.pdf'), 'asset bytes');
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['renamed', folderId]);
  await rename(join(folder, 'original'), join(folder, 'renamed'));
  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  await projector.drain();
  expect(readFileSync(join(folder, 'renamed/child/attachment.pdf'), 'utf8')).toBe('asset bytes');
  expect(
    (
      await db.query<{ rel_path: string }>(
        'SELECT rel_path FROM local_projected_folders ORDER BY rel_path',
      )
    ).rows.map((row) => row.rel_path),
  ).toEqual(['renamed', 'renamed/child']);
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['finished', folderId]);
  await projector.drain();
  expect(readFileSync(join(folder, 'finished/child/attachment.pdf'), 'utf8')).toBe('asset bytes');
  expect(existsSync(join(folder, 'renamed'))).toBe(false);
});

test.each([false, true])(
  'a folder rename skips intermediate names while preserving a pending content update: %s',
  async (pendingEdit) => {
    const folderId = randomUUID();
    await db.transaction((tx) => {
      tx.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
        folderId,
        brain,
        'original',
      ]);
      tx.query('UPDATE docs SET parent_folder_id = ?, name = ? WHERE doc_id = ?', [
        folderId,
        'page.md',
        doc,
      ]);
    });
    await append('retained');
    expect((await projector.drain()).conflicts).toEqual([]);
    expect(readFileSync(join(folder, 'original/page.md'), 'utf8')).toBe('retained');
    if (pendingEdit) await append(' and updated');
    await db.transaction((tx) => {
      tx.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['intermediate', folderId]);
      tx.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['final', folderId]);
    });
    const pending = await LocalProjectionJournal.pending(db, binding);
    expect(pending.map((ticket) => ticket.relPath)).toEqual(
      pendingEdit
        ? ['original/page.md', 'intermediate/page.md', 'final/page.md']
        : ['intermediate/page.md', 'final/page.md'],
    );

    expect((await projector.drain()).conflicts).toEqual([]);
    expect(readFileSync(join(folder, 'final/page.md'), 'utf8')).toBe(
      pendingEdit ? 'retained and updated' : 'retained',
    );
    expect(readdirSync(folder)).toEqual(['final']);
    expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
    expect(await conflictReasons()).toEqual([]);
  },
);

test('a folder rename holds a conflicting outside edit at its current mapped path', async () => {
  const folderId = randomUUID();
  await db.transaction((tx) => {
    tx.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
      folderId,
      brain,
      'original',
    ]);
    tx.query('UPDATE docs SET parent_folder_id = ?, name = ? WHERE doc_id = ?', [
      folderId,
      'page.md',
      doc,
    ]);
  });
  await append('retained');
  expect((await projector.drain()).conflicts).toEqual([]);
  await append(' and updated');
  await db.transaction((tx) => {
    tx.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['intermediate', folderId]);
    tx.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['final', folderId]);
  });
  const [contentTicket] = await LocalProjectionJournal.pending(db, binding);
  if (!contentTicket) throw new Error('Missing pending content update');
  writeFileSync(join(folder, 'original/page.md'), 'outside edit');

  expect((await projector.drain()).conflicts).toEqual([doc]);
  expect(readdirSync(folder)).toEqual(['original']);
  expect(readFileSync(join(folder, 'original/page.md'), 'utf8')).toBe('outside edit');
  expect(await baseText(contentTicket)).toBe('retained');
  expect(await conflictReasons()).toEqual(['external-edit']);
  expect(await recoveredTexts()).toContain('outside edit');
});

test('folder deletion refuses to erase untracked files or a replacement directory', async () => {
  const folderId = randomUUID();
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    folderId,
    brain,
    'retained',
  ]);
  await projector.drain();
  writeFileSync(join(folder, 'retained/external.bin'), 'retained bytes');
  await db.query('UPDATE folders SET deleted_at = 1 WHERE folder_id = ?', [folderId]);
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(readFileSync(join(folder, 'retained/external.bin'), 'utf8')).toBe('retained bytes');
  expect(
    (await db.query<{ rel_path: string }>('SELECT rel_path FROM local_projected_folders')).rows,
  ).toEqual([{ rel_path: 'retained' }]);
  await rename(join(folder, 'retained'), join(folder, 'moved-by-user'));
  mkdirSync(join(folder, 'retained'));
  await expect(projector.drain()).rejects.toThrow('replaced externally');
  expect(existsSync(join(folder, 'retained'))).toBe(true);
  expect(readFileSync(join(folder, 'moved-by-user/external.bin'), 'utf8')).toBe('retained bytes');
});

test('a deleted folder whose path a new folder already reclaimed keeps its directory', async () => {
  const deletedId = randomUUID();
  const reclaimingId = randomUUID();
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    deletedId,
    brain,
    'reused',
  ]);
  await projector.drain();
  await db.query('UPDATE folders SET deleted_at = 1 WHERE folder_id = ?', [deletedId]);
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    reclaimingId,
    brain,
    'reused',
  ]);
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(existsSync(join(folder, 'reused'))).toBe(true);
  expect(
    (await db.query<{ folder_id: string }>('SELECT folder_id FROM local_projected_folders')).rows,
  ).toEqual([{ folder_id: reclaimingId }]);
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(existsSync(join(folder, 'reused'))).toBe(true);
});

test('a deleted folder whose path a new folder reclaimed after its directory was replaced is forgotten and the new directory kept', async () => {
  const deletedId = randomUUID();
  const reclaimingId = randomUUID();
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    deletedId,
    brain,
    'replaced',
  ]);
  await projector.drain();
  await db.query('UPDATE folders SET deleted_at = 1 WHERE folder_id = ?', [deletedId]);
  await rename(join(folder, 'replaced'), join(folder, 'moved-by-user'));
  mkdirSync(join(folder, 'replaced'));
  writeFileSync(join(folder, 'replaced/kept.bin'), 'kept bytes');
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    reclaimingId,
    brain,
    'replaced',
  ]);
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(readFileSync(join(folder, 'replaced/kept.bin'), 'utf8')).toBe('kept bytes');
  expect(existsSync(join(folder, 'moved-by-user'))).toBe(true);
  expect(
    (await db.query<{ folder_id: string }>('SELECT folder_id FROM local_projected_folders')).rows,
  ).toEqual([{ folder_id: reclaimingId }]);
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
});

test('a folder the move leaves local is neither checked, recreated nor forgotten after a rename on disk', async () => {
  const folderId = randomUUID();
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    folderId,
    brain,
    '.ok',
  ]);
  await projector.drain();
  await rename(join(folder, '.ok'), join(folder, '.openknowledge'));
  await expect(projector.drain()).rejects.toThrow('removed or replaced externally');

  const leftLocal = (relPath: string) => relPath.split('/')[0] === '.ok';
  expect(await projector.drain({ skip: leftLocal })).toEqual({ settled: 0, conflicts: [] });
  expect(existsSync(join(folder, '.ok'))).toBe(false);
  expect(
    (await db.query<{ rel_path: string }>('SELECT rel_path FROM local_projected_folders')).rows.map(
      (row) => row.rel_path,
    ),
  ).toEqual(['.ok']);
});

test('a document and folder with the same basename publish to distinct paths', async () => {
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    randomUUID(),
    brain,
    'note',
  ]);
  await append('document bytes');
  await projector.drain();
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('document bytes');
  expect(existsSync(join(folder, 'note'))).toBe(true);
});

test('an external change is retained and never overwritten by queued canonical work', async () => {
  await append('base');
  await projector.drain();
  writeFileSync(join(folder, 'note.md'), 'external');
  await append(' canonical');
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [doc] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('external');
  expect(
    (
      await db.query<{ bytes: Buffer }>(
        "SELECT bytes FROM recovery_version WHERE reason = 'external-edit'",
      )
    ).rows[0]?.bytes.toString(),
  ).toBe('external');
  expect(await LocalProjectionJournal.pending(db, binding)).toHaveLength(1);
});

async function baseText(ticket: Parameters<typeof localCustodyKey>[0]): Promise<string | null> {
  return db.transaction((tx) => {
    const base = CustodyStore.fromTransaction(tx).readBase(localCustodyKey(ticket));
    return base === null ? null : Buffer.from(base.baseBytes).toString();
  });
}

async function conflictReasons(): Promise<string[]> {
  return (
    await db.query<{ reason: string }>('SELECT reason FROM conflict_record ORDER BY id')
  ).rows.map((row) => row.reason);
}

test('a file deleted while an update is being written is recreated with the update on the next pass', async () => {
  await append('seen by the user');
  await projector.drain();
  await append(' and an update');
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket) throw new Error('missing update ticket');
  let deleted = false;
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, content, opts) => {
        await daemonFsAdapter.writeFile(path, content, opts);
        if (deleted) return;
        deleted = true;
        rmSync(join(folder, 'note.md'));
      },
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(readdirSync(folder)).toEqual([]);
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([ticket]);
  expect(await baseText(ticket)).toBe('seen by the user');
  expect(await conflictReasons()).toEqual([]);
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readdirSync(folder)).toEqual(['note.md']);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('seen by the user and an update');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
  expect(await baseText(ticket)).toBe('seen by the user and an update');
  expect(await conflictReasons()).toEqual([]);
});

test('a file deleted under a revision that only restores its published text stays deleted for file sync', async () => {
  await append('seen by the user');
  await projector.drain();
  await append(' and an update');
  const vector = Y.encodeStateVector(source);
  const text = source.getText('source');
  text.delete('seen by the user'.length, ' and an update'.length);
  await appender.append(
    {
      epoch,
      bytes: Y.encodeStateAsUpdate(source, vector),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brain,
        doc,
        timestamp: Date.now(),
        summary: 'Undo',
      },
    },
    'fail-fast',
  );
  rmSync(join(folder, 'note.md'));
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(readdirSync(folder)).toEqual([]);
  expect(await conflictReasons()).toEqual([]);
  const pending = await LocalProjectionJournal.pending(db, binding);
  expect(pending.length).toBeGreaterThan(0);
  const [latest] = pending.slice(-1);
  if (!latest) throw new Error('missing restoring ticket');
  expect(await baseText(latest)).toBe('seen by the user');
});

test('a file deleted under a revision that renders as its baseline stays deleted for file sync', async () => {
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    rendersAsBaseline: (relPath, baseline, revision) =>
      relPath === 'note.md' &&
      baseline === '1. first\n1. second\n' &&
      revision === '1. first\n2. second\n',
  });
  await append('1. first\n1. second\n');
  await projector.drain();
  const vector = Y.encodeStateVector(source);
  const text = source.getText('source');
  text.delete(0, text.length);
  text.insert(0, '1. first\n2. second\n');
  await appendUpdate(epoch, Y.encodeStateAsUpdate(source, vector));
  rmSync(join(folder, 'note.md'));
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(readdirSync(folder)).toEqual([]);
  expect(await conflictReasons()).toEqual([]);
});

test('a file already holding an update that is deleted while it is checked is recreated on the next pass', async () => {
  await append('seen by the user');
  await projector.drain();
  await append(' and an update');
  writeFileSync(join(folder, 'note.md'), 'seen by the user and an update');
  let armed = true;
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    transactCanonical: (body) =>
      db.transaction((tx) =>
        body(
          new Proxy(tx, {
            get(target, property, receiver) {
              if (property !== 'query') return Reflect.get(target, property, receiver);
              return (sql: string, params?: readonly unknown[]) => {
                const result = target.query(sql, params as never);
                if (armed && params?.includes('before-publication')) {
                  armed = false;
                  rmSync(join(folder, 'note.md'));
                }
                return result;
              };
            },
          }),
        ),
      ),
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
  expect(armed).toBe(false);
  expect(readdirSync(folder)).toEqual([]);
  expect(await conflictReasons()).toEqual([]);
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('seen by the user and an update');
  expect(await conflictReasons()).toEqual([]);
});

test('a file edited while an update is being written keeps the edit and the update stays pending', async () => {
  await append('seen by the user');
  await projector.drain();
  await append(' and an update');
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket) throw new Error('missing update ticket');
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, content, opts) => {
        await daemonFsAdapter.writeFile(path, content, opts);
        writeFileSync(join(folder, 'note.md'), 'edited outside the app');
      },
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [doc] });
  expect(readdirSync(folder)).toEqual(['note.md']);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('edited outside the app');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([ticket]);
  expect(await baseText(ticket)).toBe('seen by the user');
  expect(await conflictReasons()).toEqual(['external-edit']);
  expect(
    (
      await db.query<{ bytes: Buffer }>(
        "SELECT bytes FROM recovery_version WHERE reason = 'external-edit'",
      )
    ).rows.map((row) => row.bytes.toString()),
  ).toEqual(['edited outside the app']);
});

test('a file deleted right after its update lands stays deleted, the update settles and later documents still publish', async () => {
  await append('seen by the user');
  await projector.drain();
  await append(' and an update');
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket) throw new Error('missing update ticket');
  await db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
    randomUUID(),
    brain,
    'later.md',
    randomUUID(),
  ]);
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to === join(folder, 'note.md')) rmSync(to);
      },
    },
  });
  expect(await projector.drain()).toEqual({ settled: 2, conflicts: [] });
  expect(readdirSync(folder)).toEqual(['later.md']);
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
  expect(await baseText(ticket)).toBe('seen by the user and an update');
  await db.transaction((tx) => {
    expect(CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(ticket))?.relPath).toBe(
      'note.md',
    );
  });
  expect(await conflictReasons()).toEqual([]);
});

test('a file created at a new document path just before its first revision lands keeps its bytes and the revision stays pending', async () => {
  await append('written by the app');
  const tickets = await LocalProjectionJournal.pending(db, binding);
  publication.beforeRename = (to) => writeFileSync(to, 'created by the user');
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [doc] });
  expect(readdirSync(folder)).toEqual(['note.md']);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('created by the user');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual(tickets.slice(-1));
  expect(await conflictReasons()).toEqual(['external-edit']);
});

test('a file edited at its old path while a rename is being written keeps the edit and the rename stays pending', async () => {
  await append('retained');
  await projector.drain();
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket) throw new Error('missing rename ticket');
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, content, opts) => {
        await daemonFsAdapter.writeFile(path, content, opts);
        writeFileSync(join(folder, 'note.md'), 'edited outside the app');
      },
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [doc] });
  expect(readdirSync(folder)).toEqual(['note.md']);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('edited outside the app');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([ticket]);
  await db.transaction((tx) => {
    expect(CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(ticket))?.relPath).toBe(
      'note.md',
    );
  });
  expect(await conflictReasons()).toEqual(['rename-versus-external-edit']);
});

test('a file edited at its old path right after a rename lands keeps the edit, the rename settles and later documents still publish', async () => {
  await append('retained');
  await projector.drain();
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket) throw new Error('missing rename ticket');
  await db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
    randomUUID(),
    brain,
    'later.md',
    randomUUID(),
  ]);
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to === join(folder, 'renamed.md'))
          writeFileSync(join(folder, 'note.md'), 'edited outside the app');
      },
    },
  });
  expect(await projector.drain()).toEqual({ settled: 2, conflicts: [] });
  expect(readdirSync(folder).sort()).toEqual(['later.md', 'note.md', 'renamed.md']);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('edited outside the app');
  expect(readFileSync(join(folder, 'renamed.md'), 'utf8')).toBe('retained');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
  await db.transaction((tx) => {
    expect(CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(ticket))?.relPath).toBe(
      'renamed.md',
    );
  });
  expect(await conflictReasons()).toEqual([]);
  expect(
    (
      await db.query<{ bytes: Buffer }>(
        "SELECT bytes FROM recovery_version WHERE reason = 'before-rename-removal'",
      )
    ).rows.map((row) => row.bytes.toString()),
  ).toEqual(['edited outside the app']);
});

test('rename and delete preserve canonical identity and recovery bytes', async () => {
  await append('retained');
  await projector.drain();
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  expect((await projector.drain()).settled).toBe(1);
  expect(existsSync(join(folder, 'note.md'))).toBe(false);
  expect(readFileSync(join(folder, 'renamed.md'), 'utf8')).toBe('retained');
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), doc]);
  expect((await projector.drain()).settled).toBe(1);
  expect(existsSync(join(folder, 'renamed.md'))).toBe(false);
  expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([{ doc_id: doc }]);
  expect((await db.query('SELECT bytes FROM recovery_version')).rows.length).toBeGreaterThan(0);
});

test('renames that land before a pass end at the newest path, and a rename then delete still removes the file', async () => {
  await append('retained');
  await projector.drain();
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['parked.md', doc]);
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['final.md', doc]);
  const moved = await projector.drain();
  expect(moved.conflicts).toEqual([]);
  expect(existsSync(join(folder, 'note.md'))).toBe(false);
  expect(existsSync(join(folder, 'parked.md'))).toBe(false);
  expect(readFileSync(join(folder, 'final.md'), 'utf8')).toBe('retained');

  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['gone.md', doc]);
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), doc]);
  const deleted = await projector.drain();
  expect(deleted.conflicts).toEqual([]);
  expect(existsSync(join(folder, 'final.md'))).toBe(false);
  expect(existsSync(join(folder, 'gone.md'))).toBe(false);
});

test('a deletion still pending when its page row is erased is dropped as stale and writes no custody row', async () => {
  await append('retained');
  await projector.drain();
  const page = await erasedPage(db, doc);
  expect(await eraseDeletedPage(db, doc, brain)).toBe('erased');
  const before = await leftoversNaming(db, page);
  expect(Object.keys(before)).toContain('local_projection_obligations');

  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });

  expect(await leftoversNaming(db, page)).toEqual(before);
  expect(before).not.toHaveProperty('tombstone');
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('retained');
});

test('a document deleted in the app while its file holds an outside edit keeps the file and the deletion settles', async () => {
  await append('retained');
  await projector.drain();
  writeFileSync(join(folder, 'note.md'), 'edited outside the app');
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), doc]);
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket?.deleted) throw new Error('missing deletion ticket');
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('edited outside the app');
  expect(await LocalProjectionJournal.isSettled(db, ticket)).toBe(true);
  expect(await conflictReasons()).toEqual([]);
  await db.transaction((tx) => {
    expect(CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(ticket))).toBeNull();
  });
  expect(
    (
      await db.query<{ bytes: Buffer }>(
        "SELECT bytes FROM recovery_version WHERE reason = 'before-publication'",
      )
    ).rows.map((row) => row.bytes.toString()),
  ).toContain('edited outside the app');
});

test('a rename whose old file was deleted outside the app publishes at the new path', async () => {
  await append('retained');
  await projector.drain();
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket) throw new Error('missing rename ticket');
  rmSync(join(folder, 'note.md'));
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readdirSync(folder)).toEqual(['renamed.md']);
  expect(readFileSync(join(folder, 'renamed.md'), 'utf8')).toBe('retained');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
  await db.transaction((tx) => {
    expect(CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(ticket))?.relPath).toBe(
      'renamed.md',
    );
  });
  expect(await conflictReasons()).toEqual([]);
});

function removingTheFileAt(
  relPath: string,
  hooks: { readonly before?: () => void; readonly after?: () => void },
): PublicationFsAdapter {
  const path = join(folder, relPath);
  let pending = true;
  const around = async (remove: () => Promise<void>) => {
    if (!pending) return remove();
    pending = false;
    hooks.before?.();
    await remove();
    hooks.after?.();
  };
  return {
    ...daemonFsAdapter,
    rename: (from, to) => (from === path ? around(() => rename(from, to)) : rename(from, to)),
    unlink: (target) => (target === path ? around(() => rm(target)) : rm(target)),
  };
}

test('a file created right after a deleted document is removed stays on disk and the deletion settles', async () => {
  await append('retained');
  await projector.drain();
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: removingTheFileAt('note.md', {
      after: () => writeFileSync(join(folder, 'note.md'), 'created after the removal'),
    }),
  });
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), doc]);
  const [ticket] = await LocalProjectionJournal.pending(db, binding);
  if (!ticket?.deleted) throw new Error('missing deletion ticket');
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('created after the removal');
  expect(await LocalProjectionJournal.isSettled(db, ticket)).toBe(true);
  await db.transaction((tx) => {
    expect(CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(ticket))).toBeNull();
  });
});

async function deleteThePage() {
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), doc]);
  const deletion = (await LocalProjectionJournal.pending(db, binding)).find(
    (ticket) => ticket.deleted,
  );
  if (deletion === undefined) throw new Error('missing deletion ticket');
  return deletion;
}

async function expectDeletionSettled(deletion: Awaited<ReturnType<typeof deleteThePage>>) {
  expect(await LocalProjectionJournal.isSettled(db, deletion)).toBe(true);
  await db.transaction((tx) => {
    expect(CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(deletion))).toBeNull();
  });
}

test('a page deleted in the app after its file was taken away, while an edit of it still waits to save, stays deleted and the edit is not written back', async () => {
  await append('retained');
  await projector.drain();
  await append(' and edited');
  rmSync(join(folder, 'note.md'));
  const deletion = await deleteThePage();
  const [edit] = (await LocalProjectionJournal.pending(db, binding)).filter(
    (ticket) => !ticket.deleted,
  );
  if (edit === undefined) throw new Error('missing edit ticket');

  const pass = await projector.drain();

  expect({
    conflicts: pass.conflicts,
    files: readdirSync(folder),
    pending: await LocalProjectionJournal.pending(db, binding),
    editPathRevision: edit.pathRevision === deletion.pathRevision ? 'same' : 'changed',
  }).toEqual({ conflicts: [], files: [], pending: [], editPathRevision: 'changed' });
  await expectDeletionSettled(deletion);
});

test('a page deleted while its rename waits behind an outside file settles in one pass when its old file is removed outside just before the deletion removes it', async () => {
  await append('retained');
  await projector.drain();
  writeFileSync(join(folder, 'renamed.md'), 'outside at the new name');
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  await projector.drain();
  expect(await conflictReasons()).toEqual(['external-edit']);
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    verifyNameClashes: true,
    fsAdapter: removingTheFileAt('note.md', { before: () => rmSync(join(folder, 'note.md')) }),
  });
  const deletion = await deleteThePage();

  expect((await projector.drain()).conflicts).toEqual([]);

  expect(readdirSync(folder)).toEqual(['renamed.md']);
  expect(readFileSync(join(folder, 'renamed.md'), 'utf8')).toBe('outside at the new name');
  await expectDeletionSettled(deletion);
});

test('a page deleted while its rename waits settles in one pass when removing its old file also removes the file at its new name, as when both names are one file', async () => {
  await append('retained');
  await projector.drain();
  writeFileSync(join(folder, 'renamed.md'), 'retained');
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  await append(' and edited');
  await projector.drain();
  expect(await conflictReasons()).toEqual(['external-edit']);
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    verifyNameClashes: true,
    fsAdapter: removingTheFileAt('note.md', {
      after: () => rmSync(join(folder, 'renamed.md')),
    }),
  });
  const deletion = await deleteThePage();

  expect((await projector.drain()).conflicts).toEqual([]);

  expect(readdirSync(folder)).toEqual([]);
  await expectDeletionSettled(deletion);
});

const EDITED_OUTSIDE = 'edited outside just before the removal';
const TAKEN_BY_ANOTHER_PROGRAM = 'saved by another program';

async function recoveredTexts(): Promise<string[]> {
  return (await db.query<{ bytes: Buffer }>('SELECT bytes FROM recovery_version')).rows.map((row) =>
    row.bytes.toString(),
  );
}

function onDisk(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(folder).map((name) => [name, readFileSync(join(folder, name), 'utf8')]),
  );
}

test('a document deleted in the app keeps its file when an outside edit lands just before the deletion removes it, and keeps the edit in recovery history', async () => {
  await append('retained');
  await projector.drain();
  let landed = false;
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: removingTheFileAt('note.md', {
      before: () => {
        writeFileSync(join(folder, 'note.md'), EDITED_OUTSIDE);
        landed = true;
      },
    }),
  });
  const deletion = await deleteThePage();

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(landed).toBe(true);
  expect(onDisk()).toEqual({ 'note.md': EDITED_OUTSIDE });
  expect(await recoveredTexts()).toContain(EDITED_OUTSIDE);
  await expectDeletionSettled(deletion);
});

const NAME_PAST_255_BYTES_ASIDE = '\u9801'.repeat(70);

test('a document deleted in the app whose name would run past 255 bytes with the old moved-aside suffix keeps its file when an outside edit lands just before the deletion removes it, and keeps the edit in recovery history', async () => {
  const file = `${NAME_PAST_255_BYTES_ASIDE}.md`;
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', [
    `${NAME_PAST_255_BYTES_ASIDE}.md`,
    doc,
  ]);
  await append('retained');
  await projector.drain();
  expect(onDisk()).toEqual({ [file]: 'retained' });
  let landed = false;
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: removingTheFileAt(file, {
      before: () => {
        writeFileSync(join(folder, file), EDITED_OUTSIDE);
        landed = true;
      },
    }),
  });
  const deletion = await deleteThePage();

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(landed).toBe(true);
  expect(onDisk()).toEqual({ [file]: EDITED_OUTSIDE });
  expect(await recoveredTexts()).toContain(EDITED_OUTSIDE);
  await expectDeletionSettled(deletion);
});

test('a document deleted in the app leaves a file another program saves at its name while the deletion removes it, and keeps the outside edit it displaced in recovery history', async () => {
  await append('retained');
  await projector.drain();
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: removingTheFileAt('note.md', {
      before: () => writeFileSync(join(folder, 'note.md'), EDITED_OUTSIDE),
      after: () => writeFileSync(join(folder, 'note.md'), TAKEN_BY_ANOTHER_PROGRAM),
    }),
  });
  const deletion = await deleteThePage();

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(onDisk()).toEqual({ 'note.md': TAKEN_BY_ANOTHER_PROGRAM });
  expect(await recoveredTexts()).toContain(EDITED_OUTSIDE);
  await expectDeletionSettled(deletion);
});

function fileState(path: string) {
  const stats = statSync(path, { bigint: true });
  return { ino: stats.ino, mtimeNs: stats.mtimeNs, mode: stats.mode & 0o777n, nlink: stats.nlink };
}

function editedOutsideReadOnly(note: string): void {
  writeFileSync(note, EDITED_OUTSIDE);
  chmodSync(note, 0o444);
}

test.skipIf(process.getuid?.() === 0)(
  'a document deleted in the app puts back a read-only outside edit unchanged by linking the file it moved aside to its name',
  async () => {
    await append('retained');
    await projector.drain();
    const note = join(folder, 'note.md');
    let edited: ReturnType<typeof fileState> | undefined;
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: removingTheFileAt('note.md', {
        before: () => {
          editedOutsideReadOnly(note);
          edited = fileState(note);
        },
      }),
    });
    const deletion = await deleteThePage();

    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(edited).toMatchObject({ mode: 0o444n, nlink: 1n });
    expect(onDisk()).toEqual({ 'note.md': EDITED_OUTSIDE });
    expect(fileState(note)).toEqual(edited);
    expect((await recoveredTexts()).filter((text) => text === EDITED_OUTSIDE)).toEqual([
      EDITED_OUTSIDE,
    ]);
    await expectDeletionSettled(deletion);
    chmodSync(note, 0o644);
  },
);

test.skipIf(process.getuid?.() === 0)(
  'a document deleted in the app leaves a file another program saves at its name before a read-only outside edit is linked back, and keeps the edit in recovery history',
  async () => {
    await append('retained');
    await projector.drain();
    const note = join(folder, 'note.md');
    let taken = false;
    publication.beforeLink = () => {
      writeFileSync(note, TAKEN_BY_ANOTHER_PROGRAM);
      taken = true;
    };
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: removingTheFileAt('note.md', { before: () => editedOutsideReadOnly(note) }),
    });
    const deletion = await deleteThePage();

    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(taken).toBe(true);
    expect(onDisk()).toEqual({ 'note.md': TAKEN_BY_ANOTHER_PROGRAM });
    expect((await recoveredTexts()).filter((text) => text === EDITED_OUTSIDE)).toEqual([
      EDITED_OUTSIDE,
    ]);
    await expectDeletionSettled(deletion);
  },
);

test.skipIf(process.getuid?.() === 0)(
  'a document deleted in the app keeps a read-only outside edit at its capture name and fails every pass on a volume that cannot link it back, then puts it back once the file is writable',
  async () => {
    await append('retained');
    await projector.drain();
    const note = join(folder, 'note.md');
    const refuseLinks = () => {
      publication.beforeLink = refuseLinks;
      throw Object.assign(new Error('EPERM: hard links are not supported on this volume'), {
        code: 'EPERM',
      });
    };
    publication.beforeLink = refuseLinks;
    const warn = vi.fn();
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: removingTheFileAt('note.md', { before: () => editedOutsideReadOnly(note) }),
      logger: { warn },
    });
    const deletion = await deleteThePage();

    for (let pass = 0; pass < 2; pass++) {
      expect(await projector.drain()).toMatchObject({
        settled: 0,
        conflicts: [],
        failedPublications: [{ docId: doc, relPath: 'note.md', code: 'GenericFailure' }],
      });
    }
    const aside = readdirSync(folder).find((name) =>
      name.startsWith(publicationArtifactPrefix('note.md', 'capture')),
    );
    if (aside === undefined) throw new Error('missing the moved-aside file');
    expect(onDisk()).toEqual({ [aside]: EDITED_OUTSIDE });
    expect(warn.mock.calls.filter(([fields]) => 'movedAside' in fields)).toEqual([
      [
        {
          relPath: 'note.md',
          movedAside: aside,
          err: expect.objectContaining({ code: 'EPERM' }),
        },
        expect.any(String),
      ],
    ]);
    expect(await LocalProjectionJournal.isSettled(db, deletion)).toBe(false);

    chmodSync(join(folder, aside), 0o644);
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(onDisk()).toEqual({ 'note.md': EDITED_OUTSIDE });
    expect(await recoveredTexts()).toContain(EDITED_OUTSIDE);
    await expectDeletionSettled(deletion);
  },
);

test.each(['EBUSY', 'EPERM'])(
  'a document deleted in the app keeps its file untouched while another program holds it (%s) and removes it on a later pass',
  async (code) => {
    await append('retained');
    await projector.drain();
    const note = join(folder, 'note.md');
    let held = true;
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: {
        ...daemonFsAdapter,
        rename: async (from, to) => {
          if (held && from === note)
            throw Object.assign(new Error(`${code}: the file is open in another program`), {
              code,
            });
          await rename(from, to);
        },
      },
    });
    const deletion = await deleteThePage();

    expect(await projector.drain()).toMatchObject({
      settled: 0,
      conflicts: [],
      failedPublications: [{ docId: doc, relPath: 'note.md', code }],
    });
    expect(onDisk()).toEqual({ 'note.md': 'retained' });
    expect(await LocalProjectionJournal.isSettled(db, deletion)).toBe(false);

    held = false;
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
    expect(onDisk()).toEqual({});
    await expectDeletionSettled(deletion);
  },
);

function expectLinkedToItsAside(note: string) {
  const aside = readdirSync(folder).find((name) => isAsideOf(join(folder, name), note));
  if (aside === undefined) throw new Error('missing the moved-aside file');
  const linked = statSync(note, { bigint: true });
  const moved = statSync(join(folder, aside), { bigint: true });
  expect({ ino: linked.ino, nlink: linked.nlink }).toEqual({ ino: moved.ino, nlink: 2n });
}

const NAME_FILLERS = [
  {
    filler: 'a symbolic link',
    hazard: 'symlink',
    fill: (note: string) => symlinkSync('kept.txt', note),
  },
  {
    filler: 'a hard link to another file',
    hazard: 'hard-link',
    fill: (note: string) => linkSync(join(folder, 'kept.txt'), note),
  },
] as const;

function entryState(path: string) {
  const stats = lstatSync(path, { bigint: true });
  return { ino: stats.ino, symlink: stats.isSymbolicLink(), nlink: stats.nlink };
}

function fillTheName(note: string, fill: (note: string) => void) {
  writeFileSync(join(folder, 'kept.txt'), TAKEN_BY_ANOTHER_PROGRAM);
  fill(note);
  return entryState(note);
}

async function expectTheEditKeptAndTheNameLeftAlone(
  note: string,
  filled: ReturnType<typeof entryState> | undefined,
) {
  expect(filled).toBeDefined();
  expect(entryState(note)).toEqual(filled);
  expect(onDisk()).toEqual({
    'kept.txt': TAKEN_BY_ANOTHER_PROGRAM,
    'note.md': TAKEN_BY_ANOTHER_PROGRAM,
  });
  expect((await recoveredTexts()).filter((text) => text === EDITED_OUTSIDE)).toEqual([
    EDITED_OUTSIDE,
  ]);
  expect(await conflictReasons()).toEqual([]);
}

test.each(NAME_FILLERS)(
  'a document deleted in the app whose name another program fills with $filler after the deletion moves an outside edit aside keeps the edit in recovery history, leaves the name alone and settles',
  async ({ fill }) => {
    await append('retained');
    await projector.drain();
    const note = join(folder, 'note.md');
    let filled: ReturnType<typeof entryState> | undefined;
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: removingTheFileAt('note.md', {
        before: () => writeFileSync(note, EDITED_OUTSIDE),
        after: () => {
          filled = fillTheName(note, fill);
        },
      }),
    });
    const deletion = await deleteThePage();

    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    await expectTheEditKeptAndTheNameLeftAlone(note, filled);
    await expectDeletionSettled(deletion);
  },
);

test('a document deleted in the app puts back a symbolic link another program swaps in for its file just before the deletion moves it aside, leaves the link and its target alone and settles', async () => {
  await append('retained');
  await projector.drain();
  const note = join(folder, 'note.md');
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: removingTheFileAt('note.md', {
      before: () => {
        writeFileSync(join(folder, 'kept.txt'), TAKEN_BY_ANOTHER_PROGRAM);
        rmSync(note);
        symlinkSync('kept.txt', note);
      },
    }),
  });
  const deletion = await deleteThePage();

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(readlinkSync(note)).toBe('kept.txt');
  expect(readFileSync(join(folder, 'kept.txt'), 'utf8')).toBe(TAKEN_BY_ANOTHER_PROGRAM);
  expect(readdirSync(folder).sort()).toEqual(['kept.txt', 'note.md']);
  await expectDeletionSettled(deletion);
});

async function deletionStoppedAfterTheEditMovesAside(fill: (note: string) => void) {
  await append('retained');
  await projector.drain();
  const note = join(folder, 'note.md');
  const reached = Promise.withResolvers<void>();
  const stopped = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      rename: async (from, to) => {
        if (from === note) writeFileSync(note, EDITED_OUTSIDE);
        await rename(from, to);
        if (from !== note) return;
        reached.resolve();
        await new Promise<never>(() => undefined);
      },
    },
  });
  const deletion = await deleteThePage();
  await Promise.race([
    reached.promise,
    stopped.drain().then(() => {
      throw new Error('The deletion finished before the step it was to stop at');
    }),
  ]);
  const filled = fillTheName(note, fill);

  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });

  await expectTheEditKeptAndTheNameLeftAlone(note, filled);
  return { note, filled, deletion };
}

test.each(NAME_FILLERS.filter(({ hazard }) => hazard === 'hard-link'))(
  'a deletion stopped like a crash after it moves aside an outside edit, whose name another program fills with $filler before the restart, keeps the edit in recovery history, leaves the name alone and settles once the name is free',
  async ({ fill, hazard }) => {
    const { note, filled, deletion } = await deletionStoppedAfterTheEditMovesAside(fill);

    expect(await projector.drain()).toEqual({
      settled: 0,
      conflicts: [],
      heldNames: [{ relPath: 'note.md', hazard, kind: 'document' }],
    });
    await expectTheEditKeptAndTheNameLeftAlone(note, filled);
    rmSync(note);
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
    expect(onDisk()).toEqual({ 'kept.txt': TAKEN_BY_ANOTHER_PROGRAM });
    await expectDeletionSettled(deletion);
  },
);

test.each(NAME_FILLERS.filter(({ hazard }) => hazard === 'symlink'))(
  'a deletion stopped like a crash after it moves aside an outside edit, whose name another program fills with $filler before the restart, keeps the edit in recovery history, settles at once and leaves the link alone',
  async ({ fill }) => {
    const { note, filled, deletion } = await deletionStoppedAfterTheEditMovesAside(fill);

    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    await expectTheEditKeptAndTheNameLeftAlone(note, filled);
    await expectDeletionSettled(deletion);
    rmSync(note);
    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });
    expect(onDisk()).toEqual({ 'kept.txt': TAKEN_BY_ANOTHER_PROGRAM });
  },
);

test('a deletion stopped like a crash after it moves aside an outside edit, whose folder another program swaps for a link before the restart, reports the page as not written with no conflict and finishes once the folder is back', async () => {
  const folderId = randomUUID();
  await db.query('INSERT INTO folders(folder_id, brain_id, name) VALUES (?, ?, ?)', [
    folderId,
    brain,
    'trip',
  ]);
  await db.query('UPDATE docs SET parent_folder_id = ? WHERE doc_id = ?', [folderId, doc]);
  await append('retained');
  await projector.drain();
  const note = join(folder, 'trip/note.md');
  expect(readFileSync(note, 'utf8')).toBe('retained');
  const reached = Promise.withResolvers<void>();
  const stopped = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      rename: async (from, to) => {
        if (from === note) writeFileSync(note, EDITED_OUTSIDE);
        await rename(from, to);
        if (from !== note) return;
        reached.resolve();
        await new Promise<never>(() => undefined);
      },
    },
  });
  const deletion = await deleteThePage();
  await Promise.race([
    reached.promise,
    stopped.drain().then(() => {
      throw new Error('The deletion finished before the step it was to stop at');
    }),
  ]);
  await rename(join(folder, 'trip'), join(folder, 'moved'));
  symlinkSync('moved', join(folder, 'trip'));

  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  for (let pass = 0; pass < 2; pass++) {
    expect(await projector.recoverOwnedPublications()).toMatchObject({
      settled: 0,
      conflicts: [],
      failedPublications: [
        {
          docId: doc,
          relPath: 'trip/note.md',
          message: 'Projection refuses symlinks and hardlink aliases',
        },
      ],
    });
  }
  expect(await conflictReasons()).toEqual([]);

  rmSync(join(folder, 'trip'));
  await rename(join(folder, 'moved'), join(folder, 'trip'));
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(readdirSync(folder)).toEqual(['trip']);
  expect(readdirSync(join(folder, 'trip'))).toEqual(['note.md']);
  expect(readFileSync(note, 'utf8')).toBe(EDITED_OUTSIDE);
  expect(await recoveredTexts()).toContain(EDITED_OUTSIDE);
  expect(await conflictReasons()).toEqual([]);
  await expectDeletionSettled(deletion);
});

interface StopWhileRemovingNote {
  readonly when: string;
  readonly adapter: (note: string, stop: () => Promise<never>) => PublicationFsAdapter;
  readonly left: Readonly<Record<string, string>>;
  readonly kept: readonly string[];
  readonly linkedAtTheStop?: true;
  readonly asideAtTheStop?: true;
}

const BEFORE_IT_MOVES_THE_FILE_ASIDE: StopWhileRemovingNote = {
  when: 'before it moves the file aside',
  adapter: (note, stop) => ({
    ...daemonFsAdapter,
    rename: (from, to) => (from === note ? stop() : rename(from, to)),
  }),
  left: {},
  kept: [],
};

const AFTER_IT_MOVES_THE_FILE_ASIDE: StopWhileRemovingNote = {
  when: 'after it moves the file aside',
  adapter: (note, stop) => ({
    ...daemonFsAdapter,
    rename: async (from, to) => {
      await rename(from, to);
      if (from === note) await stop();
    },
  }),
  left: {},
  kept: [],
  asideAtTheStop: true,
};

const AFTER_IT_MOVES_ASIDE_AN_OUTSIDE_EDIT: StopWhileRemovingNote = {
  when: 'after it moves aside an outside edit',
  adapter: (note, stop) => ({
    ...daemonFsAdapter,
    rename: async (from, to) => {
      if (from === note) writeFileSync(note, EDITED_OUTSIDE);
      await rename(from, to);
      if (from === note) await stop();
    },
  }),
  left: { 'note.md': EDITED_OUTSIDE },
  kept: [EDITED_OUTSIDE],
  asideAtTheStop: true,
};

const STOPS_WHILE_REMOVING_NOTE: readonly StopWhileRemovingNote[] = [
  BEFORE_IT_MOVES_THE_FILE_ASIDE,
  AFTER_IT_MOVES_THE_FILE_ASIDE,
  {
    when: 'after it removes the file it moved aside',
    adapter: (note, stop) => ({
      ...daemonFsAdapter,
      unlink: async (path) => {
        await rm(path);
        if (isAsideOf(path, note)) await stop();
      },
    }),
    left: {},
    kept: [],
  },
  AFTER_IT_MOVES_ASIDE_AN_OUTSIDE_EDIT,
  {
    when: 'after it puts an outside edit back',
    adapter: (note, stop) => ({
      ...daemonFsAdapter,
      rename: async (from, to) => {
        if (from === note) writeFileSync(note, EDITED_OUTSIDE);
        await rename(from, to);
      },
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to === note) await stop();
      },
    }),
    left: { 'note.md': EDITED_OUTSIDE },
    kept: [EDITED_OUTSIDE],
  },
  {
    when: 'after another program takes the name',
    adapter: (note, stop) => ({
      ...daemonFsAdapter,
      rename: async (from, to) => {
        if (from === note) writeFileSync(note, EDITED_OUTSIDE);
        await rename(from, to);
        if (from !== note) return;
        writeFileSync(note, TAKEN_BY_ANOTHER_PROGRAM);
        await stop();
      },
    }),
    left: { 'note.md': TAKEN_BY_ANOTHER_PROGRAM },
    kept: [EDITED_OUTSIDE],
    asideAtTheStop: true,
  },
  {
    when: 'after it links a read-only outside edit back',
    adapter: (note, stop) => ({
      ...daemonFsAdapter,
      rename: async (from, to) => {
        if (from === note) editedOutsideReadOnly(note);
        await rename(from, to);
      },
      unlink: async (path) => {
        if (isAsideOf(path, note)) await stop();
        await rm(path);
      },
    }),
    left: { 'note.md': EDITED_OUTSIDE },
    kept: [EDITED_OUTSIDE],
    linkedAtTheStop: true,
    asideAtTheStop: true,
  },
];

function nothingLinkedAsRoot(linkedAtTheStop: true | undefined): [boolean, string] {
  return [
    linkedAtTheStop === true && process.getuid?.() === 0,
    'root can open a read-only file for writing, so the publish succeeds and nothing is linked',
  ];
}

async function stopAtTheStep(
  adapter: StopWhileRemovingNote['adapter'],
  relPath = 'note.md',
): Promise<void> {
  const reached = Promise.withResolvers<void>();
  const stopped = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: adapter(join(folder, relPath), () => {
      reached.resolve();
      return new Promise<never>(() => undefined);
    }),
  });
  await Promise.race([
    reached.promise,
    stopped.drain().then(() => {
      throw new Error('The pass finished before the step it was to stop at');
    }),
  ]);
}

test.for(STOPS_WHILE_REMOVING_NOTE)(
  'a deletion stopped like a crash $when leaves none of its own files after a restart and loses nothing',
  async ({ adapter, left, kept, linkedAtTheStop }, ctx) => {
    ctx.skip(...nothingLinkedAsRoot(linkedAtTheStop));
    await append('retained');
    await projector.drain();
    const deletion = await deleteThePage();
    await stopAtTheStep(adapter);
    if (linkedAtTheStop) expectLinkedToItsAside(join(folder, 'note.md'));

    projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(onDisk()).toEqual(left);
    expect(await recoveredTexts()).toEqual(expect.arrayContaining([...kept]));
    await expectDeletionSettled(deletion);
  },
);

test('a save left part-written when its page is deleted still recovers as a save, and none of its files stay after the deletion', async () => {
  await append('base\n');
  await projector.drain();
  await append('unflushed\n');
  const [save] = await LocalProjectionJournal.pending(db, binding);
  if (save === undefined || save.deleted) throw new Error('missing update ticket');
  const interrupted = new Error('interrupted after writing the publication draft');
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, bytes, options) => {
        await daemonFsAdapter.writeFile(path, bytes, options);
        throw interrupted;
      },
    },
  });
  await expect(projector.drain()).rejects.toBe(interrupted);
  const publication = () =>
    db.transaction((tx) => CustodyStore.fromTransaction(tx).readPublication(localCustodyKey(save)));
  const prepared = await publication();
  expect(prepared).toMatchObject({ seq: save.operationId, phase: 'prepared' });
  if (prepared === null) throw new Error('Expected the interrupted save to stay recorded');
  expect(readdirSync(folder).sort()).toEqual(
    [publicationArtifactPath('note.md', prepared, 'draft'), 'note.md'].sort(),
  );
  const deletion = await deleteThePage();

  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect((await projector.drain()).conflicts).toEqual([]);

  expect(onDisk()).toEqual({});
  expect(await publication()).toBeNull();
  await expectDeletionSettled(deletion);
});

test.runIf(probeCaseInsensitiveTmp())(
  'a page renamed by case only and edited, then deleted, loses its file and the deletion settles in one pass on a case-insensitive disk',
  async () => {
    await append('retained');
    await projector.drain();
    await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['Note.md', doc]);
    await append(' and edited');
    await projector.drain();
    const deletion = await deleteThePage();

    expect((await projector.drain()).conflicts).toEqual([]);

    expect(readdirSync(folder)).toEqual([]);
    await expectDeletionSettled(deletion);
  },
);

async function renameThePage() {
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  const rename = (await LocalProjectionJournal.pending(db, binding)).find(
    (ticket) => !ticket.deleted && ticket.relPath === 'renamed.md',
  );
  if (rename === undefined) throw new Error('missing rename ticket');
  return rename;
}

async function expectRenameSettled(rename: Awaited<ReturnType<typeof renameThePage>>) {
  expect(await LocalProjectionJournal.isSettled(db, rename)).toBe(true);
  await db.transaction((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    expect(custody.readMapping(localCustodyKey(rename))?.relPath).toBe('renamed.md');
    expect(custody.readPublication(localCustodyKey(rename))).toBeNull();
  });
}

function editsTheOldFile(readOnly: boolean): () => void {
  return () => {
    const note = join(folder, 'note.md');
    if (readOnly) editedOutsideReadOnly(note);
    else writeFileSync(note, EDITED_OUTSIDE);
  };
}

test.each(
  [
    { file: 'writable', readOnly: false },
    { file: 'read-only', readOnly: true },
  ].filter(({ readOnly }) => !readOnly || process.getuid?.() !== 0),
)(
  'a page renamed in the app keeps its old file ($file) when an outside edit lands just before the rename removes it, and keeps the edit in recovery history',
  async ({ readOnly }) => {
    await append('retained');
    await projector.drain();
    let landed = false;
    publication.removing = {
      relPath: 'note.md',
      before: () => {
        editsTheOldFile(readOnly)();
        landed = true;
      },
    };
    const rename = await renameThePage();

    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(landed).toBe(true);
    expect(onDisk()).toEqual({ 'note.md': EDITED_OUTSIDE, 'renamed.md': 'retained' });
    expect((await recoveredTexts()).filter((text) => text === EDITED_OUTSIDE)).toEqual([
      EDITED_OUTSIDE,
    ]);
    await expectRenameSettled(rename);
    if (readOnly) chmodSync(join(folder, 'note.md'), 0o644);
  },
);

test('a page renamed in the app whose old name would run past 255 bytes with the old moved-aside suffix keeps its old file when an outside edit lands just before the rename removes it, and keeps the edit in recovery history', async () => {
  const file = `${NAME_PAST_255_BYTES_ASIDE}.md`;
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', [
    `${NAME_PAST_255_BYTES_ASIDE}.md`,
    doc,
  ]);
  await append('retained');
  await projector.drain();
  expect(onDisk()).toEqual({ [file]: 'retained' });
  let landed = false;
  publication.removing = {
    relPath: file,
    before: () => {
      writeFileSync(join(folder, file), EDITED_OUTSIDE);
      landed = true;
    },
  };
  const rename = await renameThePage();

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(landed).toBe(true);
  expect(onDisk()).toEqual({ [file]: EDITED_OUTSIDE, 'renamed.md': 'retained' });
  expect((await recoveredTexts()).filter((text) => text === EDITED_OUTSIDE)).toEqual([
    EDITED_OUTSIDE,
  ]);
  await expectRenameSettled(rename);
});

test('a page renamed in the app leaves a file another program saves at its old name while the rename removes it, and keeps the outside edit it displaced in recovery history', async () => {
  await append('retained');
  await projector.drain();
  publication.removing = {
    relPath: 'note.md',
    before: editsTheOldFile(false),
    after: () => writeFileSync(join(folder, 'note.md'), TAKEN_BY_ANOTHER_PROGRAM),
  };
  const rename = await renameThePage();

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(onDisk()).toEqual({ 'note.md': TAKEN_BY_ANOTHER_PROGRAM, 'renamed.md': 'retained' });
  expect((await recoveredTexts()).filter((text) => text === EDITED_OUTSIDE)).toEqual([
    EDITED_OUTSIDE,
  ]);
  await expectRenameSettled(rename);
});

test.each(['EBUSY', 'EPERM'])(
  'a page renamed in the app keeps its old file untouched while another program holds it (%s) and removes it on a later pass',
  async (code) => {
    await append('retained');
    await projector.drain();
    const note = join(folder, 'note.md');
    let held = true;
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: {
        ...daemonFsAdapter,
        rename: async (from, to) => {
          if (held && from === note)
            throw Object.assign(new Error(`${code}: the file is open in another program`), {
              code,
            });
          await rename(from, to);
        },
      },
    });
    const renamed = await renameThePage();

    expect(await projector.drain()).toMatchObject({
      settled: 0,
      conflicts: [],
      failedPublications: [{ docId: doc, code }],
    });
    expect(onDisk()).toEqual({ 'note.md': 'retained', 'renamed.md': 'retained' });
    expect(await LocalProjectionJournal.isSettled(db, renamed)).toBe(false);

    held = false;
    expect((await projector.drain()).conflicts).toEqual([]);
    expect(onDisk()).toEqual({ 'renamed.md': 'retained' });
    await expectRenameSettled(renamed);
  },
);

test.for(STOPS_WHILE_REMOVING_NOTE)(
  'a rename stopped like a crash $when leaves none of its own files after a restart and loses nothing',
  async ({ adapter, left, kept, linkedAtTheStop }, ctx) => {
    ctx.skip(...nothingLinkedAsRoot(linkedAtTheStop));
    await append('retained');
    await projector.drain();
    const rename = await renameThePage();
    await stopAtTheStep(adapter);
    if (linkedAtTheStop) expectLinkedToItsAside(join(folder, 'note.md'));

    projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(onDisk()).toEqual({ ...left, 'renamed.md': 'retained' });
    expect(await recoveredTexts()).toEqual(expect.arrayContaining([...kept]));
    await expectRenameSettled(rename);
  },
);

test.for(STOPS_WHILE_REMOVING_NOTE)(
  'a page deleted in the app while its rename is stopped like a crash $when leaves nothing of its own in the folder after a restart and loses nothing',
  async ({ adapter, left, kept, linkedAtTheStop, asideAtTheStop }, ctx) => {
    ctx.skip(...nothingLinkedAsRoot(linkedAtTheStop));
    await append('retained');
    await projector.drain();
    await renameThePage();
    await stopAtTheStep(adapter);
    if (linkedAtTheStop) expectLinkedToItsAside(join(folder, 'note.md'));
    expect(ASIDE_OF_NOTE in withAsideNamed(onDisk())).toBe(asideAtTheStop === true);
    const deletion = await deleteThePage();

    projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
    expect((await projector.drain()).conflicts).toEqual([]);

    expect(onDisk()).toEqual(left);
    expect(await recoveredTexts()).toEqual(expect.arrayContaining(['retained', ...kept]));
    await expectDeletionSettled(deletion);
    await db.transaction((tx) => {
      expect(
        CustodyStore.fromTransaction(tx).readPublication(localCustodyKey(deletion)),
      ).toBeNull();
    });
  },
);

function landingUnrecorded(_note: string, stop: () => Promise<never>): PublicationFsAdapter {
  return {
    ...daemonFsAdapter,
    publish: async (from, to) => {
      publishFile(from, to, false);
      if (to === join(folder, 'renamed.md')) await stop();
    },
  };
}

test('a page renamed in the app whose save stopped right after landing at its new name keeps its old file when an outside edit lands just before the restart removes it, and records the conflict', async () => {
  await append('retained');
  await projector.drain();
  const rename = await renameThePage();
  await stopAtTheStep(landingUnrecorded);
  publication.removing = { relPath: 'note.md', before: editsTheOldFile(false) };

  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect(await projector.drain()).toMatchObject({ settled: 0, conflicts: [doc] });

  expect(onDisk()).toEqual({ 'note.md': EDITED_OUTSIDE, 'renamed.md': 'retained' });
  expect((await recoveredTexts()).filter((text) => text === EDITED_OUTSIDE)).toEqual([
    EDITED_OUTSIDE,
  ]);
  expect(await conflictReasons()).toEqual(['rename-versus-external-edit']);
  expect(await LocalProjectionJournal.isSettled(db, rename)).toBe(false);

  writeFileSync(join(folder, 'note.md'), 'retained');
  await projector.drain();
  expect(onDisk()).toEqual({ 'renamed.md': 'retained' });
});

test.each(STOPS_WHILE_REMOVING_NOTE.filter(({ kept }) => kept.length === 0))(
  'a rename whose save landed but was not recorded, stopped like a crash $when on the restart, removes the old file on the next restart',
  async ({ adapter }) => {
    await append('retained');
    await projector.drain();
    const rename = await renameThePage();
    await stopAtTheStep(landingUnrecorded);
    await stopAtTheStep(adapter);

    projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(onDisk()).toEqual({ 'renamed.md': 'retained' });
    await expectRenameSettled(rename);
  },
);

test.for(STOPS_WHILE_REMOVING_NOTE.filter(({ kept }) => kept.length > 0))(
  'a rename whose save landed but was not recorded, stopped like a crash $when on the restart, records the conflict on the next restart, loses nothing, and removes the old file once it holds the page text again',
  async ({ adapter, left, kept, linkedAtTheStop }, ctx) => {
    ctx.skip(...nothingLinkedAsRoot(linkedAtTheStop));
    await append('retained');
    await projector.drain();
    const rename = await renameThePage();
    await stopAtTheStep(landingUnrecorded);
    await stopAtTheStep(adapter);
    if (linkedAtTheStop) expectLinkedToItsAside(join(folder, 'note.md'));

    projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
    expect(await projector.drain()).toMatchObject({ settled: 0, conflicts: [doc] });

    expect(onDisk()).toEqual({ ...left, 'renamed.md': 'retained' });
    expect(await recoveredTexts()).toEqual(expect.arrayContaining([...kept]));
    expect(await conflictReasons()).toEqual(['rename-versus-external-edit']);
    expect(await LocalProjectionJournal.isSettled(db, rename)).toBe(false);

    const note = join(folder, 'note.md');
    chmodSync(note, 0o644);
    writeFileSync(note, 'retained');
    await projector.drain();
    expect(onDisk()).toEqual({ 'renamed.md': 'retained' });
  },
);

test('a rename stopped like a crash after it moves aside an outside edit keeps that edit once in recovery history after a restart', async () => {
  await append('retained');
  await projector.drain();
  await renameThePage();
  await stopAtTheStep(AFTER_IT_MOVES_ASIDE_AN_OUTSIDE_EDIT.adapter);

  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect((await recoveredTexts()).filter((text) => text === EDITED_OUTSIDE)).toEqual([
    EDITED_OUTSIDE,
  ]);
});

test('a rename stopped like a crash after it moves the old file aside puts that file back when its new file is deleted outside before the restart, and the rename then lands again', async () => {
  await append('retained');
  await projector.drain();
  const rename = await renameThePage();
  await stopAtTheStep(AFTER_IT_MOVES_THE_FILE_ASIDE.adapter);
  rmSync(join(folder, 'renamed.md'));

  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
  expect(onDisk()).toEqual({ 'note.md': 'retained' });
  expect(await conflictReasons()).toEqual([]);

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(onDisk()).toEqual({ 'renamed.md': 'retained' });
  await expectRenameSettled(rename);
});

test('a rename whose save landed but was not recorded, stopped like a crash after it moves aside an outside edit, puts the edit back when its new file is deleted outside before the restart, and the next pass holds the rename on it', async () => {
  await append('retained');
  await projector.drain();
  const rename = await renameThePage();
  await stopAtTheStep(landingUnrecorded);
  await stopAtTheStep(AFTER_IT_MOVES_ASIDE_AN_OUTSIDE_EDIT.adapter);
  rmSync(join(folder, 'renamed.md'));

  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
  expect(onDisk()).toEqual({ 'note.md': EDITED_OUTSIDE });
  expect(await conflictReasons()).toEqual([]);
  expect(await recoveredTexts()).toContain(EDITED_OUTSIDE);

  expect(await projector.drain()).toMatchObject({ settled: 0, conflicts: [doc] });
  expect(onDisk()).toEqual({ 'note.md': EDITED_OUTSIDE });
  expect(await conflictReasons()).toEqual(['rename-versus-external-edit']);
  expect(await LocalProjectionJournal.isSettled(db, rename)).toBe(false);
});

test('a rename whose new file is deleted outside before the restart retires its save without touching a symbolic link that replaced its old file', async () => {
  await append('retained');
  await projector.drain();
  await renameThePage();
  await stopAtTheStep(BEFORE_IT_MOVES_THE_FILE_ASIDE.adapter);
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'ok-local-projector-link-')));
  onTestFinished(() => rmSync(elsewhere, { recursive: true, force: true }));
  writeFileSync(join(elsewhere, 'note.md'), 'retained');
  rmSync(join(folder, 'note.md'));
  symlinkSync(join(elsewhere, 'note.md'), join(folder, 'note.md'));
  rmSync(join(folder, 'renamed.md'));

  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });

  expect(lstatSync(join(folder, 'note.md')).isSymbolicLink()).toBe(true);
  expect(readdirSync(folder)).toEqual(['note.md']);
  expect(await conflictReasons()).toEqual([]);
});

test('a page renamed in the app keeps its old file when another program saves the same text over it just before the rename removes it', async () => {
  await append('retained');
  await projector.drain();
  publication.removing = {
    relPath: 'note.md',
    before: () => {
      const note = join(folder, 'note.md');
      writeFileSync(`${note}.saved-elsewhere`, 'retained');
      renameSync(`${note}.saved-elsewhere`, note);
    },
  };
  const rename = await renameThePage();

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(onDisk()).toEqual({ 'note.md': 'retained', 'renamed.md': 'retained' });
  await expectRenameSettled(rename);
});

const SWAPPED_IN = [
  {
    swap: 'a symbolic link',
    named: 'symbolic link',
    put: (path: string) => {
      rmSync(path);
      symlinkSync('kept.txt', path);
    },
  },
  {
    swap: 'a folder',
    named: 'folder',
    put: (path: string) => {
      rmSync(path);
      mkdirSync(path);
      writeFileSync(join(path, 'inside.txt'), TAKEN_BY_ANOTHER_PROGRAM);
    },
  },
  {
    swap: 'a file with two more hard links',
    named: 'file',
    put: (path: string) => {
      rmSync(path);
      linkSync(join(folder, 'kept.txt'), path);
      linkSync(join(folder, 'kept.txt'), join(folder, 'kept-too.txt'));
    },
  },
] as const;

function describeEntry(path: string) {
  const entry = lstatSync(path, { bigint: true });
  if (entry.isSymbolicLink()) return { link: readlinkSync(path) };
  if (entry.isDirectory()) return { folder: readdirSync(path).sort(), ino: entry.ino };
  return { text: readFileSync(path, 'utf8'), ino: entry.ino, nlink: entry.nlink };
}

function swapIn(path: string, put: (path: string) => void) {
  writeFileSync(join(folder, 'kept.txt'), TAKEN_BY_ANOTHER_PROGRAM);
  put(path);
  return describeEntry(path);
}

function underTemporaryNames(): string[] {
  return readdirSync(folder).filter((name) => name.includes('.tmp.'));
}

test.each(SWAPPED_IN)(
  'a page renamed in the app puts back $swap another program swaps in for its old file just before the rename moves it aside, unchanged and unread, and settles',
  async ({ put }) => {
    await append('retained');
    await projector.drain();
    const note = join(folder, 'note.md');
    let swapped: ReturnType<typeof describeEntry> | undefined;
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: removingTheFileAt('note.md', {
        before: () => {
          swapped = swapIn(note, put);
        },
      }),
    });
    const rename = await renameThePage();

    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(swapped).toBeDefined();
    expect(describeEntry(note)).toEqual(swapped);
    expect(readFileSync(join(folder, 'kept.txt'), 'utf8')).toBe(TAKEN_BY_ANOTHER_PROGRAM);
    expect(readFileSync(join(folder, 'renamed.md'), 'utf8')).toBe('retained');
    expect(underTemporaryNames()).toEqual([]);
    await expectRenameSettled(rename);
  },
);

test.each(SWAPPED_IN)(
  'a page renamed in the app keeps $swap another program swaps in for its old file under its moved-aside name while another file takes the old name, reports that name as taken, and puts it back once the name is free',
  async ({ named, put }) => {
    await append('retained');
    await projector.drain();
    const note = join(folder, 'note.md');
    let swapped: ReturnType<typeof describeEntry> | undefined;
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: removingTheFileAt('note.md', {
        before: () => {
          swapped = swapIn(note, put);
        },
        after: () => writeFileSync(note, TAKEN_BY_ANOTHER_PROGRAM),
      }),
    });
    const rename = await renameThePage();

    for (let pass = 0; pass < 2; pass++)
      expect(await projector.drain()).toMatchObject({
        settled: 0,
        failedPublications: [
          {
            docId: doc,
            relPath: 'renamed.md',
            code: 'EEXIST',
            message: expect.stringMatching(
              new RegExp(
                `^EEXIST: note\\.md is taken, so the ${named} another program put there stays under its moved-aside name`,
              ),
            ),
          },
        ],
      });
    expect(describeEntry(note)).toMatchObject({ text: TAKEN_BY_ANOTHER_PROGRAM, nlink: 1n });
    expect(underTemporaryNames()).toHaveLength(1);

    rmSync(note);
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(swapped).toBeDefined();
    expect(describeEntry(note)).toEqual(swapped);
    expect(readFileSync(join(folder, 'kept.txt'), 'utf8')).toBe(TAKEN_BY_ANOTHER_PROGRAM);
    expect(underTemporaryNames()).toEqual([]);
    await expectRenameSettled(rename);
  },
);

test('a page renamed in the app settles in one pass when its old file is removed outside just before the rename removes it', async () => {
  await append('retained');
  await projector.drain();
  publication.removing = { relPath: 'note.md', before: () => rmSync(join(folder, 'note.md')) };
  const rename = await renameThePage();

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(onDisk()).toEqual({ 'renamed.md': 'retained' });
  await expectRenameSettled(rename);
});

const EDITED_AT_THE_NEW_NAME = 'edited at the new name just before the stopped rename removes it';

const EDITED_AT_THE_OLD_NAME = 'edited at the old name while the rename was stopped';

async function pageDeletedWhileItsStoppedRenameWaits() {
  await append('retained');
  await projector.drain();
  await renameThePage();
  await stopAtTheStep(landingUnrecorded);
  writeFileSync(join(folder, 'note.md'), EDITED_AT_THE_OLD_NAME);
  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect((await projector.drain()).conflicts).toEqual([doc]);
  return deleteThePage();
}

async function expectRetiredWith(deletion: Awaited<ReturnType<typeof deleteThePage>>) {
  await expectDeletionSettled(deletion);
  await db.transaction((tx) => {
    expect(CustodyStore.fromTransaction(tx).readPublication(localCustodyKey(deletion))).toBeNull();
  });
}

function atTheNewName(left: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(left).map(([name, text]) => [name === 'note.md' ? 'renamed.md' : name, text]),
  );
}

async function reasonsKeeping(text: string): Promise<string[]> {
  return (
    await db.query<{ reason: string; bytes: Buffer }>(
      'SELECT reason, bytes FROM recovery_version ORDER BY rowid',
    )
  ).rows
    .filter((row) => row.bytes.toString() === text)
    .map((row) => row.reason);
}

test('a page deleted in the app while its stopped rename waits keeps the file at the new name when an outside edit lands there just before the rename takes its own file away, and keeps the edit in recovery history', async () => {
  const deletion = await pageDeletedWhileItsStoppedRenameWaits();
  const renamed = join(folder, 'renamed.md');
  publication.removing = {
    relPath: 'renamed.md',
    before: () => writeFileSync(renamed, EDITED_AT_THE_NEW_NAME),
  };

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(publication.removing).toBeUndefined();
  expect(onDisk()).toEqual({
    'note.md': EDITED_AT_THE_OLD_NAME,
    'renamed.md': EDITED_AT_THE_NEW_NAME,
  });
  expect(await reasonsKeeping(EDITED_AT_THE_NEW_NAME)).toEqual([
    'stopped-publication-file-changed',
    'publication-retirement',
    'before-publication',
  ]);
  await expectRetiredWith(deletion);
});

async function expectReadOnlyEditRetiredOnceWritable(
  deletion: Awaited<ReturnType<typeof deleteThePage>>,
  edit: string,
) {
  const renamed = join(folder, 'renamed.md');
  const permissionDenied = process.platform === 'win32' ? /\(os error 5\)$/ : /\(os error 13\)$/;
  for (let pass = 0; pass < 2; pass++)
    expect(await projector.drain()).toMatchObject({
      settled: 0,
      failedPublications: [
        {
          docId: doc,
          relPath: 'renamed.md',
          message: expect.stringMatching(permissionDenied),
        },
      ],
    });
  expect(onDisk()).toEqual({ 'note.md': EDITED_AT_THE_OLD_NAME, 'renamed.md': edit });
  expect(statSync(renamed).mode & 0o777).toBe(0o444);
  expect(await reasonsKeeping(edit)).toContain('stopped-publication-file-changed');
  expect(await LocalProjectionJournal.isSettled(db, deletion)).toBe(false);

  chmodSync(renamed, 0o644);
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(onDisk()).toEqual({ 'note.md': EDITED_AT_THE_OLD_NAME, 'renamed.md': edit });
  await expectRetiredWith(deletion);
}

test.skipIf(process.getuid?.() === 0)(
  'a page deleted in the app while its stopped rename waits puts back a read-only outside edit at the new name, then fails every pass as the base does over a read-only file until it is writable',
  async () => {
    const deletion = await pageDeletedWhileItsStoppedRenameWaits();
    const renamed = join(folder, 'renamed.md');
    publication.removing = {
      relPath: 'renamed.md',
      before: () => {
        writeFileSync(renamed, EDITED_AT_THE_NEW_NAME);
        chmodSync(renamed, 0o444);
      },
    };

    await expectReadOnlyEditRetiredOnceWritable(deletion, EDITED_AT_THE_NEW_NAME);
    expect(publication.removing).toBeUndefined();
  },
);

test.each(SWAPPED_IN)(
  'a page deleted in the app while its stopped rename waits puts back $swap another program swaps in at the new name just before the rename moves its own file aside, unchanged and unread, and retires the save leaving it there',
  async ({ put }) => {
    const deletion = await pageDeletedWhileItsStoppedRenameWaits();
    const renamed = join(folder, 'renamed.md');
    let swapped: ReturnType<typeof describeEntry> | undefined;
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      verifyNameClashes: true,
      fsAdapter: removingTheFileAt('renamed.md', {
        before: () => {
          swapped = swapIn(renamed, put);
        },
      }),
    });

    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(swapped).toBeDefined();
    expect(describeEntry(renamed)).toEqual(swapped);
    expect(readFileSync(join(folder, 'kept.txt'), 'utf8')).toBe(TAKEN_BY_ANOTHER_PROGRAM);
    expect(await reasonsKeeping(TAKEN_BY_ANOTHER_PROGRAM)).toEqual([]);
    expect(underTemporaryNames()).toEqual([]);
    await expectRetiredWith(deletion);
  },
);

test.each([
  ...SWAPPED_IN,
  {
    swap: 'a second hard link to the file the rename wrote',
    named: 'file',
    put: (path: string) => linkSync(path, join(folder, 'renamed-too.txt')),
  },
])(
  'a page deleted in the app while its stopped rename waits never moves aside $swap it finds at the new name, and retires the save leaving it there unread',
  async ({ put }) => {
    const deletion = await pageDeletedWhileItsStoppedRenameWaits();
    const renamed = join(folder, 'renamed.md');
    const found = swapIn(renamed, put);
    const moved: string[] = [];
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      verifyNameClashes: true,
      fsAdapter: {
        ...daemonFsAdapter,
        rename: (from, to) => {
          moved.push(from);
          return rename(from, to);
        },
      },
    });

    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(moved).not.toContain(renamed);
    expect(describeEntry(renamed)).toEqual(found);
    for (const text of [TAKEN_BY_ANOTHER_PROGRAM, 'retained'])
      expect(await reasonsKeeping(text)).not.toContain('publication-retirement');
    expect(underTemporaryNames()).toEqual([]);
    await expectRetiredWith(deletion);
  },
);

test('a page deleted in the app while its stopped rename waits leaves a file another program saves at the new name while the rename takes its own file away, and keeps the outside edit it displaced in recovery history', async () => {
  const deletion = await pageDeletedWhileItsStoppedRenameWaits();
  const renamed = join(folder, 'renamed.md');
  publication.removing = {
    relPath: 'renamed.md',
    before: () => writeFileSync(renamed, EDITED_AT_THE_NEW_NAME),
    after: () => writeFileSync(renamed, TAKEN_BY_ANOTHER_PROGRAM),
  };

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(onDisk()).toEqual({
    'note.md': EDITED_AT_THE_OLD_NAME,
    'renamed.md': TAKEN_BY_ANOTHER_PROGRAM,
  });
  expect((await recoveredTexts()).filter((text) => text === EDITED_AT_THE_NEW_NAME)).toEqual([
    EDITED_AT_THE_NEW_NAME,
  ]);
  await expectRetiredWith(deletion);
});

test('a page deleted in the app while its stopped rename waits settles in one pass when the file at the new name is removed outside just before the rename takes its own file away', async () => {
  const deletion = await pageDeletedWhileItsStoppedRenameWaits();
  publication.removing = {
    relPath: 'renamed.md',
    before: () => rmSync(join(folder, 'renamed.md')),
  };

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

  expect(publication.removing).toBeUndefined();
  expect(onDisk()).toEqual({ 'note.md': EDITED_AT_THE_OLD_NAME });
  await expectRetiredWith(deletion);
});

test("a page renamed again while its stopped rename waits removes the file at the new name when another program saves the same text over it just before the rename takes its own file away, as those are the save's own bytes", async () => {
  await append('retained');
  await projector.drain();
  await renameThePage();
  await stopAtTheStep(landingUnrecorded);
  writeFileSync(join(folder, 'note.md'), EDITED_AT_THE_OLD_NAME);
  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect((await projector.drain()).conflicts).toEqual([doc]);
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['free.md', doc]);
  const renamed = join(folder, 'renamed.md');
  publication.removing = {
    relPath: 'renamed.md',
    before: () => {
      writeFileSync(`${renamed}.saved-elsewhere`, 'retained');
      renameSync(`${renamed}.saved-elsewhere`, renamed);
    },
  };

  await projector.drain();

  expect(publication.removing).toBeUndefined();
  expect(onDisk()).toEqual({ 'note.md': EDITED_AT_THE_OLD_NAME });
  expect(await reasonsKeeping('retained')).toContain('publication-retirement');
});

test.each(['EBUSY', 'EPERM'])(
  'a page deleted in the app while its stopped rename waits keeps the file at the new name untouched while another program holds it (%s) and takes it away on a later pass',
  async (code) => {
    const deletion = await pageDeletedWhileItsStoppedRenameWaits();
    const renamed = join(folder, 'renamed.md');
    let held = true;
    projector = new LocalProjector({
      db,
      bindingId: binding,
      folder,
      fsAdapter: {
        ...daemonFsAdapter,
        rename: async (from, to) => {
          if (held && from === renamed)
            throw Object.assign(new Error(`${code}: the file is open in another program`), {
              code,
            });
          await rename(from, to);
        },
      },
    });

    expect(await projector.drain()).toMatchObject({
      settled: 0,
      failedPublications: [{ docId: doc, code }],
    });
    expect(onDisk()).toEqual({ 'note.md': EDITED_AT_THE_OLD_NAME, 'renamed.md': 'retained' });
    expect(await LocalProjectionJournal.isSettled(db, deletion)).toBe(false);

    held = false;
    expect((await projector.drain()).conflicts).toEqual([]);
    expect(onDisk()).toEqual({ 'note.md': EDITED_AT_THE_OLD_NAME });
    await expectRetiredWith(deletion);
  },
);

test.each(STOPS_WHILE_REMOVING_NOTE.filter(({ linkedAtTheStop }) => linkedAtTheStop !== true))(
  'a page deleted in the app while its stopped rename waits, stopped like a crash $when as the rename takes its own file away, leaves none of its own files after a restart and loses nothing',
  async ({ adapter, left, kept }) => {
    const deletion = await pageDeletedWhileItsStoppedRenameWaits();
    await stopAtTheStep(adapter, 'renamed.md');

    projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });

    expect(onDisk()).toEqual({ 'note.md': EDITED_AT_THE_OLD_NAME, ...atTheNewName(left) });
    for (const text of kept)
      expect(await reasonsKeeping(text)).toContain('stopped-publication-file-changed');
    await expectRetiredWith(deletion);
  },
);

test.skipIf(process.getuid?.() === 0)(
  'a page deleted in the app while its stopped rename waits, stopped like a crash after it links a read-only outside edit back at the new name, keeps that edit after a restart and settles once it is writable',
  async () => {
    const deletion = await pageDeletedWhileItsStoppedRenameWaits();
    const linked = STOPS_WHILE_REMOVING_NOTE.find(({ linkedAtTheStop }) => linkedAtTheStop);
    if (linked === undefined) throw new Error('missing the linked crash step');
    await stopAtTheStep(linked.adapter, 'renamed.md');
    expectLinkedToItsAside(join(folder, 'renamed.md'));

    projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
    await expectReadOnlyEditRetiredOnceWritable(deletion, EDITED_OUTSIDE);
  },
);

const ASIDE_OF_NOTE = 'note.md, moved aside';

function withAsideNamed(listing: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(listing).map(([name, text]) => [
      isAsideOf(join(folder, name), join(folder, 'note.md')) ? ASIDE_OF_NOTE : name,
      text,
    ]),
  );
}

const WHILE_THE_RESTART_HOLDS_AN_EDITED_NEW_FILE = [
  {
    exit: 'the edit at the new name is undone',
    leave: () => writeFileSync(join(folder, 'renamed.md'), 'retained'),
    left: { 'renamed.md': 'retained' },
  },
  {
    exit: 'the page is renamed again',
    leave: () =>
      db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['free.md', doc]).then(() => undefined),
    left: { 'free.md': 'retained', 'renamed.md': EDITED_AT_THE_NEW_NAME },
  },
  {
    exit: 'the page is deleted',
    leave: () => deleteThePage().then(() => undefined),
    left: { 'renamed.md': EDITED_AT_THE_NEW_NAME },
  },
] as const;

test.each(
  WHILE_THE_RESTART_HOLDS_AN_EDITED_NEW_FILE.flatMap((exit) => [
    {
      ...exit,
      stop: BEFORE_IT_MOVES_THE_FILE_ASIDE,
      held: { 'note.md': 'retained' },
    },
    {
      ...exit,
      stop: AFTER_IT_MOVES_THE_FILE_ASIDE,
      held: { [ASIDE_OF_NOTE]: 'retained' },
    },
  ]),
)(
  'a rename stopped like a crash $stop.when, whose new file is edited outside before the restart, is held, then ends with nothing under a temporary name once $exit',
  async ({ stop, held, leave, left }) => {
    await append('retained');
    await projector.drain();
    const rename = await renameThePage();
    await stopAtTheStep(stop.adapter);
    writeFileSync(join(folder, 'renamed.md'), EDITED_AT_THE_NEW_NAME);
    projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });

    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [doc] });
    expect(withAsideNamed(onDisk())).toEqual({ ...held, 'renamed.md': EDITED_AT_THE_NEW_NAME });

    await leave();
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [] });

    expect(onDisk()).toEqual(left);
    expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
    await db.transaction((tx) => {
      expect(CustodyStore.fromTransaction(tx).readPublication(localCustodyKey(rename))).toBeNull();
    });
  },
);

test('failed settlement after publication stays pending and retries without losing the file', async () => {
  await append('recover me');
  await db.query(`CREATE TRIGGER refuse_settlement BEFORE UPDATE OF settled_at
    ON local_projection_obligations BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
  await expect(projector.drain()).rejects.toThrow('settlement unavailable');
  expect(existsSync(join(folder, 'note.md'))).toBe(true);
  expect(await LocalProjectionJournal.pending(db, binding)).toHaveLength(1);
  await db.query('DROP TRIGGER refuse_settlement');
  expect((await projector.drain()).settled).toBe(1);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('recover me');
});

test('a new accepted revision remains pending while an older publication completes', async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      rename: async (from, to) => {
        reached.resolve();
        await release.promise;
        await rename(from, to);
      },
    },
  });
  const running = projector.drain();
  await reached.promise;
  await append('new revision');
  release.resolve();
  expect((await running).settled).toBe(1);
  const pending = await LocalProjectionJournal.pending(db, binding);
  expect(pending).toHaveLength(1);
  expect(pending[0]?.seq).toBe(1);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('');
  await projector.drain();
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('new revision');
});

test('a burst of accepted revisions publishes the newest once and supersedes the rest by it', async () => {
  const published: number[] = [];
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    onPublished: async (ticket) => {
      published.push(ticket.operationId);
    },
  });
  for (const character of 'typed text') await append(character);
  const tickets = await LocalProjectionJournal.pending(db, binding);
  const newest = tickets.at(-1);
  if (!newest) throw new Error('missing ticket');
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('typed text');
  expect(published).toEqual([newest.operationId]);
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
  expect(await LocalProjectionJournal.isSettled(db, newest)).toBe(true);
  const older = await db.query<{ superseded_by: number | null }>(
    'SELECT superseded_by FROM local_projection_obligations WHERE binding_id = ? AND operation_id < ?',
    [binding, newest.operationId],
  );
  expect(older.rows.map((row) => row.superseded_by)).toEqual(
    tickets.slice(0, -1).map(() => newest.operationId),
  );
});

test('a rename between accepted revisions publishes once on each side of it', async () => {
  const published: string[] = [];
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    onPublished: async (ticket) => {
      published.push(ticket.relPath);
    },
  });
  await append('a');
  await append('b');
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  await append('c');
  await append('d');
  expect(await projector.drain()).toEqual({ settled: 2, conflicts: [] });
  expect(published).toEqual(['note.md', 'renamed.md']);
  expect(readdirSync(folder)).toEqual(['renamed.md']);
  expect(readFileSync(join(folder, 'renamed.md'), 'utf8')).toBe('abcd');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
});

test('an epoch change between accepted revisions publishes once on each side of it', async () => {
  const published: number[] = [];
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    onPublished: async (ticket) => {
      published.push(ticket.operationId);
    },
  });
  await append('a');
  await append('b');
  const lastOfOldEpoch = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  const replaced = randomUUID();
  await db.query('UPDATE docs SET current_epoch = ? WHERE doc_id = ?', [replaced, doc]);
  await appendUpdate(replaced, Y.encodeStateAsUpdate(source));
  const lastOfNewEpoch = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (!lastOfOldEpoch || !lastOfNewEpoch) throw new Error('missing ticket');
  expect(await projector.drain()).toEqual({ settled: 2, conflicts: [] });
  expect(published).toEqual([lastOfOldEpoch.operationId, lastOfNewEpoch.operationId]);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('ab');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
});

test('a save held by a name this computer cannot keep, from before an epoch change, is retired once the page saves under its next name in the new epoch', async () => {
  await append('base');
  await projector.drain();
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['no\\te.md', doc]);
  await append(' held');
  const heldName = [{ relPath: 'no\\te.md', hazard: 'backslash', kind: 'document' }];
  expect((await projector.drain()).heldNames).toEqual(heldName);
  const replaced = randomUUID();
  await db.query('UPDATE docs SET current_epoch = ?, name = ? WHERE doc_id = ?', [
    replaced,
    'renamed.md',
    doc,
  ]);
  await appendUpdate(replaced, Y.encodeStateAsUpdate(source));

  const released = await projector.drain();

  expect({
    heldNames: released.heldNames,
    files: readdirSync(folder).sort(),
    text: readFileSync(join(folder, 'renamed.md'), 'utf8'),
    pending: await LocalProjectionJournal.pending(db, binding),
    again: (await projector.drain()).heldNames,
  }).toEqual({
    heldNames: undefined,
    files: ['renamed.md'],
    text: 'base held',
    pending: [],
    again: undefined,
  });
});

test('a revision accepted above the pass ceiling leaves the revision below it to publish in that pass', async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
    randomUUID(),
    brain,
    'other.md',
    randomUUID(),
  ]);
  await append('first');
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, content, opts) => {
        if (isPublicationArtifactOf(path, join(folder, 'other.md'))) {
          reached.resolve();
          await release.promise;
        }
        await daemonFsAdapter.writeFile(path, content, opts);
      },
    },
  });
  const running = projector.drain();
  await reached.promise;
  await append(' and more');
  release.resolve();
  expect(await running).toEqual({ settled: 2, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('first');
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('first and more');
});

test('revisions accepted while a publication is blocked publish once in the next pass', async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const published: number[] = [];
  await append('first');
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async (path, content, opts) => {
        reached.resolve();
        await release.promise;
        await daemonFsAdapter.writeFile(path, content, opts);
      },
    },
    onPublished: async (ticket) => {
      published.push(ticket.operationId);
    },
  });
  const running = projector.drain();
  await reached.promise;
  for (const character of ' and more') await append(character);
  release.resolve();
  expect((await running).settled).toBe(1);
  const newest = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (!newest) throw new Error('missing ticket');
  published.length = 0;
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(published).toEqual([newest.operationId]);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('first and more');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
});

test('a publication that fails after older revisions are superseded leaves the newest pending and a restart writes it', async () => {
  for (const character of 'abc') await append(character);
  const newest = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (!newest) throw new Error('missing ticket');
  const interrupted = new Error('interrupted before the publication draft');
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    fsAdapter: {
      ...daemonFsAdapter,
      writeFile: async () => {
        throw interrupted;
      },
    },
  });
  await expect(projector.drain()).rejects.toBe(interrupted);
  expect(existsSync(join(folder, 'note.md'))).toBe(false);
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([newest]);
  expect(await LocalProjectionJournal.isSettled(db, newest)).toBe(false);
  projector = new LocalProjector({ db, bindingId: binding, folder, verifyNameClashes: true });
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('abc');
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
});

test('a missing brain root is not recreated or interpreted as deletion', async () => {
  rmSync(folder, { recursive: true });
  await expect(projector.drain()).rejects.toThrow();
  expect(existsSync(folder)).toBe(false);
  expect(await LocalProjectionJournal.pending(db, binding)).toHaveLength(1);
});

test('a new page is held naming a published page it folds onto, though only the new page changed', async () => {
  await append('original');
  await projector.drain();
  expect(await LocalProjectionJournal.pending(db, binding)).toEqual([]);
  await db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
    randomUUID(),
    brain,
    'NOTE.md',
    randomUUID(),
  ]);

  expect((await projector.drain()).heldNames).toEqual([
    { relPath: 'NOTE.md', hazard: 'name-clash', kind: 'document', clashesWith: 'note.md' },
  ]);
  expect(readdirSync(folder)).toEqual(['note.md']);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('original');
});

test('a page created while a drain is past its name check is still held naming the page it folds onto', async () => {
  await append('original');
  await projector.drain();
  let createDuringDrain: (() => Promise<unknown>) | undefined = () =>
    db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      randomUUID(),
      brain,
      'NOTE.md',
      randomUUID(),
    ]);
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    verifyNameClashes: true,
    transactCanonical: async (body) => {
      const result = await db.transaction(body);
      const create = createDuringDrain;
      if (result instanceof Map && create !== undefined) {
        createDuringDrain = undefined;
        await create();
      }
      return result;
    },
  });

  expect((await projector.drain()).heldNames).toEqual([
    { relPath: 'NOTE.md', hazard: 'name-clash', kind: 'document', clashesWith: 'note.md' },
  ]);
  expect(createDuringDrain).toBeUndefined();
  expect(readdirSync(folder)).toEqual(['note.md']);
});

test('a page renamed while a drain is past its name check is held at its new name naming the page it folds onto', async () => {
  await append('original');
  await projector.drain();
  const other = randomUUID();
  await db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
    other,
    brain,
    'other.md',
    randomUUID(),
  ]);
  let renameDuringDrain: (() => Promise<unknown>) | undefined = () =>
    db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['NOTE.md', other]);
  projector = new LocalProjector({
    db,
    bindingId: binding,
    folder,
    verifyNameClashes: true,
    transactCanonical: async (body) => {
      const result = await db.transaction(body);
      const rename = renameDuringDrain;
      if (result instanceof Map && rename !== undefined) {
        renameDuringDrain = undefined;
        await rename();
      }
      return result;
    },
  });

  expect((await projector.drain()).heldNames).toEqual([
    { relPath: 'NOTE.md', hazard: 'name-clash', kind: 'document', clashesWith: 'note.md' },
  ]);
  expect(renameDuringDrain).toBeUndefined();
  expect(readdirSync(folder)).not.toContain('NOTE.md');
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('original');
});

test('a page whose name folds onto another page is held naming it instead of stopping the drain', async () => {
  await append('original');
  await db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
    randomUUID(),
    brain,
    'NOTE.md',
    randomUUID(),
  ]);
  expect((await projector.drain()).heldNames).toEqual([
    { relPath: 'note.md', hazard: 'name-clash', kind: 'document', clashesWith: 'NOTE.md' },
  ]);
  expect(readdirSync(folder)).toEqual(['NOTE.md']);
  expect((await LocalProjectionJournal.pending(db, binding)).length).toBeGreaterThan(0);
});
