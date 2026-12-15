import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, writeFileSync } from 'node:fs';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CustodyStore,
  createLinkReplace,
  type DocKey,
  daemonFsAdapter,
  Materializer,
  PublicationFileError,
  type PublicationFsAdapter,
  publicationArtifactPath,
} from '@inkeep/openknowledge-daemon';
import { publishFile, syncFileAndParents } from '@inkeep/openknowledge-native-config';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  createBrainStorageProviders as createProjectStorageProviders,
  type BrainStorageBundle as ProjectStorageBundle,
} from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  isPublicationArtifactOf,
  publicationArtifactPrefix,
} from '../../daemon/src/publication-artifact.test-helper.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { reconcileLocalFile } from './file-intake.ts';
import { LocalFileSync, type LocalFileSyncOptions } from './file-sync.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot, inventoryImportedDocs } from './inventory.ts';
import { LocalProjector } from './projector.ts';

function stagingThrough(adapter: PublicationFsAdapter): PublicationFsAdapter {
  const publish = adapter.publish;
  if (publish === undefined) return adapter;
  return {
    ...adapter,
    publish: async (from, to) => {
      if (from.includes('.publication-draft.tmp.')) publishFile(from, to, false);
      else await publish(from, to);
    },
  };
}

const base = 'Accounted version A.\n';
const earlier = 'Earlier canonical version B.\n';
const latest = 'Latest canonical version C.\n';

async function fixture(
  additional: readonly { name: string; content: string }[] = [],
  initialContent = base,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-projector-recovery-')));
  const resources: {
    db?: NodeProjectDb;
    importer?: LocalBrainImport;
    sync?: LocalFileSync;
    storage?: ProjectStorageBundle;
    lease?: Awaited<ReturnType<ProjectStorageBundle['lease']['acquire']>>;
  } = {};
  onTestFinished(async () => {
    await resources.sync?.close();
    try {
      await resources.storage?.collaborationPersistence.drain?.(5000);
    } finally {
      try {
        await resources.lease?.release();
      } finally {
        resources.importer?.close();
        resources.db?.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  const folder = join(root, 'content');
  const state = join(root, 'state');
  for (const path of [folder, state]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await mkdir(path);
  }
  const target = join(folder, 'note.md');
  for (const { name, content } of [{ name: 'note.md', content: initialContent }, ...additional]) {
    const path = join(folder, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { flag: 'wx', flush: true });
  }
  const databasePath = join(root, 'project.sqlite');
  if (lstatSync(databasePath, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  const db = openNodeSqliteDb(databasePath);
  resources.db = db;
  await applyLocalProjectMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  const importer = await LocalBrainImport.open({
    db,
    folder,
    stateDir: state,
    projectId: brainId,
    bindingId,
    generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  resources.importer = importer;
  await importer.stage();
  await importer.activate(async () => {});
  const storage = await createProjectStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  resources.storage = storage;
  resources.lease = await storage.lease.acquire();
  const rows = (
    await db.query<{
      doc_id: string;
      current_epoch: string;
      name: string;
      update_bytes: Uint8Array;
    }>(
      `SELECT d.doc_id, d.current_epoch, d.name, r.update_bytes
      FROM docs d JOIN replica r ON d.doc_id = r.doc_id WHERE r.workspace_id = ?`,
      [`${bindingId}:${generation}:1`],
    )
  ).rows;
  const documents = new Map(rows.map((row) => [row.name, { ...row, seq: 1 }]));
  const primary = documents.get('note.md');
  if (!primary) throw new Error('Missing imported document');
  const key: DocKey = { workspaceId: `${bindingId}:${generation}:1`, docId: primary.doc_id };
  const published: number[] = [];
  const edit = async (content: string, name = 'note') => {
    const row = documents.get(`${name}.md`);
    if (!row) throw new Error('Missing imported document');
    row.update_bytes = stageFileContent(row.update_bytes, content);
    row.seq++;
    await storage.transactCanonical((tx) =>
      appendLogUpdate(tx, {
        docId: parseDocId(row.doc_id),
        epoch: row.current_epoch,
        bytes: row.update_bytes,
        principal: 'user',
        session: 'editor',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
    const ticket = (await LocalProjectionJournal.pending(db, bindingId)).at(-1);
    if (!ticket) throw new Error('Missing pending publication');
    expect(Buffer.from(await LocalProjectionJournal.readBytes(db, ticket)).toString('utf8')).toBe(
      content,
    );
    return ticket;
  };
  const projector = (
    fsAdapter?: PublicationFsAdapter,
    logger?: ConstructorParameters<typeof LocalProjector>[0]['logger'],
  ) =>
    new LocalProjector({
      fsAdapter: fsAdapter === undefined ? undefined : stagingThrough(fsAdapter),
      logger,
      db,
      folder,
      bindingId,
      transactCanonical: storage.transactCanonical,
      onPublished: async (ticket) => {
        published.push(ticket.operationId);
      },
    });
  return {
    root,
    folder,
    target,
    db,
    storage,
    key,
    bindingId,
    published,
    edit,
    disk: (name = 'note') => readFile(join(folder, `${name}.md`), 'utf8'),
    publication: () =>
      storage.transactCanonical((tx) => CustodyStore.fromTransaction(tx).readPublication(key)),
    projector,
    acceptDisk: async () => {
      const bytes = await readFile(target);
      const entry = lstatSync(target, { bigint: true });
      return storage.transactCanonical((tx) => {
        const head = tx.query<{ current_epoch: string; seq: number }>(
          `SELECT d.current_epoch, COALESCE(MAX(u.seq), 0) AS seq
          FROM docs d LEFT JOIN doc_updates u ON u.doc_id = d.doc_id AND u.epoch = d.current_epoch
          WHERE d.doc_id = ? GROUP BY d.current_epoch`,
          [key.docId],
        ).rows[0];
        if (!head) throw new Error('Missing current document head');
        return reconcileLocalFile(
          tx,
          {
            bindingId,
            generation,
            bindingEpoch: 1,
            docId: parseDocId(key.docId),
            relPath: 'note.md',
            bytes,
            fileIdentity: `${entry.dev}:${entry.ino}`,
            expectedHead: { epoch: head.current_epoch, seq: head.seq },
          },
          undefined,
        );
      });
    },
    files: async (
      activeProjector: LocalFileSyncOptions['projector'] = projector(),
      publishResident: (docId: string) => Promise<void> = async () => undefined,
      filter: LocalFileSyncOptions['filter'] = {
        isExcluded: () => false,
        isDirExcluded: (path) => path === '.openknowledge',
      },
    ) => {
      const sync = new LocalFileSync({
        db,
        storage,
        root: await identifyRoot(folder),
        bindingId,
        filter,
        projector: activeProjector,
        publishResident,
      });
      resources.sync = sync;
      return sync;
    },
  };
}

function gatedProjector(f: Awaited<ReturnType<typeof fixture>>) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let waiting = true;
  const projector = new LocalProjector({
    db: f.db,
    bindingId: f.bindingId,
    folder: f.folder,
    transactCanonical: async (body) => {
      if (waiting) {
        waiting = false;
        reached.resolve();
        await release.promise;
      }
      return f.storage.transactCanonical(body);
    },
  });
  return {
    projector,
    enter: (operation: Promise<unknown>) =>
      Promise.race([
        reached.promise,
        operation.then(() => {
          throw new Error('Operation finished before its fixture gate');
        }),
      ]),
    release: () => release.resolve(),
    finish: async (operations: readonly Promise<unknown>[]) => {
      release.resolve();
      await Promise.allSettled(operations);
    },
  };
}

async function importedFile(f: Awaited<ReturnType<typeof fixture>>, relPath: string) {
  for await (const file of inventoryImportedDocs(await identifyRoot(f.folder), {
    isExcluded: () => false,
    isDirExcluded: () => false,
  }))
    if (file.relPath === relPath) return file;
  throw new Error('Fixture inventory did not contain the requested file');
}

test('concurrent drains share the first skip option and leave its skipped ticket pending', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  try {
    const first = g.projector.drain({ skip: (path) => path === 'note.md' });
    operations.push(first);
    await g.enter(first);
    const second = g.projector.drain({ skip: () => false });
    operations.push(second);
    g.release();
    expect(await first).toEqual({ settled: 0, conflicts: [] });
    expect(await second).toEqual({ settled: 0, conflicts: [] });
    expect(await f.disk()).toBe(base);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
    expect(await g.projector.drain()).toEqual({ settled: 1, conflicts: [] });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  } finally {
    await g.finish(operations);
  }
});

test('concurrent recoveries share the first skip option and retain its owned publication', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const interruption = new Error('Interrupted after the staged fixture write');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        writeFile: async (path, content, options) => {
          await daemonFsAdapter.writeFile(path, content, options);
          throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const owned = await f.publication();
  if (owned === null) throw new Error('Expected the interrupted publication');
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  try {
    const first = g.projector.recoverOwnedPublications({ skip: (path) => path === 'note.md' });
    operations.push(first);
    await g.enter(first);
    const second = g.projector.recoverOwnedPublications({ skip: () => false });
    operations.push(second);
    g.release();
    expect(await first).toEqual({ settled: 0, conflicts: [] });
    expect(await second).toEqual({ settled: 0, conflicts: [] });
    expect((await f.publication())?.id).toBe(owned.id);
    expect(await f.disk()).toBe(base);
    await g.projector.recoverOwnedPublications();
    expect(await f.publication()).toBeNull();
    expect(await f.disk()).toBe(base);
    await g.projector.drain();
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  } finally {
    await g.finish(operations);
  }
});

test('each admission retains its own owner while projection and recovery wait behind it', async () => {
  const f = await fixture();
  await f.edit(earlier);
  await f.projector().drain();
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after fixture rename publication');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const file = await importedFile(f, 'renamed.md');
  const owned = await f.publication();
  if (owned === null) throw new Error('Expected the interrupted rename publication');
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  const order: string[] = [];
  try {
    const first = g.projector.admitPublicationDestination(file, f.key.docId).then((result) => {
      order.push('owned admission');
      return result;
    });
    operations.push(first);
    await g.enter(first);
    const second = g.projector.admitPublicationDestination(file, randomUUID()).then((result) => {
      order.push('foreign admission');
      return result;
    });
    const drain = g.projector.drain({ skip: (path) => path === 'renamed.md' }).then((result) => {
      order.push('drain');
      return result;
    });
    const recovery = g.projector
      .recoverOwnedPublications({ skip: (path) => path === 'renamed.md' })
      .then((result) => {
        order.push('recovery');
        return result;
      });
    operations.push(second, drain, recovery);
    g.release();
    expect(await first).toEqual({ kind: 'accounted', docId: f.key.docId });
    expect(await second).toEqual({ kind: 'unrelated' });
    expect(await drain).toEqual({ settled: 0, conflicts: [] });
    expect(await recovery).toEqual({ settled: 0, conflicts: [] });
    expect(order).toEqual(['owned admission', 'foreign admission', 'drain', 'recovery']);
    expect((await f.publication())?.id).toBe(owned.id);
    expect(await readFile(destination, 'utf8')).toBe(earlier);
  } finally {
    await g.finish(operations);
  }
});

test('recovery and admission complete after the active projection pass', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const file = await importedFile(f, 'note.md');
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  const order: string[] = [];
  try {
    const first = g.projector.drain().then((result) => {
      order.push('drain');
      return result;
    });
    operations.push(first);
    await g.enter(first);
    const recovery = g.projector.recoverOwnedPublications().then((result) => {
      order.push('recovery');
      return result;
    });
    const admission = g.projector.admitPublicationDestination(file, f.key.docId).then((result) => {
      order.push('admission');
      return result;
    });
    operations.push(recovery, admission);
    g.release();
    expect(await first).toEqual({ settled: 1, conflicts: [] });
    expect(await recovery).toEqual({ settled: 0, conflicts: [] });
    expect(await admission).toEqual({ kind: 'unrelated' });
    expect(order).toEqual(['drain', 'recovery', 'admission']);
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  } finally {
    await g.finish(operations);
  }
});

test('waiting operations receive the original binding failure and a later call can proceed', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const file = await importedFile(f, 'note.md');
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  const rejection = (operation: Promise<unknown>) =>
    operation.then(
      () => {
        throw new Error('Expected the paused binding to refuse the operation');
      },
      (error: unknown) => error,
    );
  try {
    const active = g.projector.drain();
    const first = rejection(active);
    operations.push(first);
    await g.enter(active);
    const recovery = rejection(g.projector.recoverOwnedPublications());
    const admission = rejection(g.projector.admitPublicationDestination(file, f.key.docId));
    operations.push(recovery, admission);
    await f.db.query("UPDATE local_projection_bindings SET state = 'paused' WHERE binding_id = ?", [
      f.bindingId,
    ]);
    g.release();
    const failure = await first;
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: 'Local project binding is not active' });
    expect(await recovery).toBe(failure);
    expect(await admission).toBe(failure);
    const later = await rejection(g.projector.recoverOwnedPublications());
    expect(later).toMatchObject({ message: 'Local project binding is not active' });
    expect(later).not.toBe(failure);
    await f.db.query("UPDATE local_projection_bindings SET state = 'active' WHERE binding_id = ?", [
      f.bindingId,
    ]);
    expect(await g.projector.drain()).toEqual({ settled: 1, conflicts: [] });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  } finally {
    await g.finish(operations);
  }
});

test.each(['capture', 'publication'] as const)(
  'recovery after %s publishes the current revision without settling a superseded ticket',
  async (boundary) => {
    const f = await fixture();
    const prior = await f.edit(earlier);
    await f.db.query(
      boundary === 'capture'
        ? `CREATE TRIGGER interrupt_publication BEFORE UPDATE ON pending_op
          WHEN NEW.op_id = 'ok:publication:v1'
            AND json_extract(CAST(NEW.payload AS TEXT), '$.phase') = 'captured'
          BEGIN SELECT RAISE(ABORT, 'publication checkpoint unavailable'); END`
        : `CREATE TRIGGER interrupt_publication BEFORE UPDATE ON local_projection_obligations
          BEGIN SELECT RAISE(ABORT, 'publication checkpoint unavailable'); END`,
    );
    await expect(f.projector().drain()).rejects.toThrow('publication checkpoint unavailable');
    expect((await f.publication())?.seq).toBe(prior.operationId);
    await f.db.query('DROP TRIGGER interrupt_publication');
    const current = await f.edit(latest);
    await f.storage.transactCanonical((tx) => {
      tx.query('UPDATE local_projection_obligations SET superseded_by = ? WHERE operation_id = ?', [
        current.operationId,
        prior.operationId,
      ]);
    });
    const pass = await f.projector().drain();
    expect(pass, JSON.stringify({ root: f.root, boundary })).toEqual({ settled: 1, conflicts: [] });
    expect(await f.disk()).toBe(latest);
    expect(await f.publication()).toBeNull();
    expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
    expect(
      (
        await f.db.query<{ settled_at: number | null }>(
          'SELECT settled_at FROM local_projection_obligations WHERE operation_id = ?',
          [prior.operationId],
        )
      ).rows[0]?.settled_at,
    ).toBeNull();
    expect(await LocalProjectionJournal.isSettled(f.db, current)).toBe(true);
    expect(f.published).toEqual([current.operationId]);
  },
);

test('recovery retires a completed publication when no projection ticket remains pending', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  await f.db.query(`CREATE TRIGGER interrupt_retirement BEFORE DELETE ON pending_op
    WHEN OLD.op_id = 'ok:publication:v1'
    BEGIN SELECT RAISE(ABORT, 'publication retirement unavailable'); END`);
  await expect(f.projector().drain()).rejects.toThrow('publication retirement unavailable');
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
  expect((await f.publication())?.seq).toBe(ticket.operationId);
  await f.db.query('DROP TRIGGER interrupt_retirement');
  expect(await f.projector().drain()).toEqual({ settled: 0, conflicts: [] });
  expect(await f.publication(), JSON.stringify({ root: f.root })).toBeNull();
  expect(await f.disk()).toBe(earlier);
  expect(f.published).toEqual([]);
});

test('a publication recovered after a stop before it settled records the published file with its birth time', async () => {
  const f = await fixture();
  await changeAfterBirth(f.folder);
  const ticket = await f.edit(earlier);
  await f.db.query(`CREATE TRIGGER interrupt_settlement BEFORE UPDATE OF settled_at ON local_projection_obligations
    WHEN NEW.settled_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
  await expect(f.projector().drain()).rejects.toThrow('settlement unavailable');
  expect(await f.disk()).toBe(earlier);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
  await f.db.query('DROP TRIGGER interrupt_settlement');
  await f.projector().recoverOwnedPublications();

  const published = lstatSync(f.target, { bigint: true });
  expect(
    (
      await f.db.query<{ file_identity: string | null; file_birth: string | null }>(
        'SELECT file_identity, file_birth FROM doc_mapping WHERE workspace_id = ? AND doc_id = ?',
        [f.key.workspaceId, f.key.docId],
      )
    ).rows,
  ).toEqual([
    {
      file_identity: `${published.dev}:${published.ino}`,
      file_birth: String(published.birthtimeNs),
    },
  ]);
});

test.each(
  (['existing path', 'renamed path'] as const).flatMap((destination) =>
    (['in place', 'atomically'] as const).map((save) => ({ destination, save })),
  ),
)(
  'a save $save after publication at the $destination keeps its ticket pending and its neighbor moving',
  async ({ destination, save }) => {
    const healthyNext = 'The healthy document continues to project.\n';
    const outside = 'The folder save following the visible publication.\n';
    const f = await fixture([{ name: 'healthy.md', content: base }]);
    let heldTicket = await f.edit(earlier);
    const moving = destination === 'renamed path';
    if (moving) {
      expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
      expect(await f.disk()).toBe(earlier);
      expect(
        await f.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath('note.md'),
          to: storedDocumentPath('renamed.md'),
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        }),
      ).toMatchObject({ ok: true });
      const renamed = (await LocalProjectionJournal.pending(f.db, f.bindingId))
        .filter((ticket) => ticket.docId === f.key.docId)
        .at(-1);
      if (renamed === undefined) throw new Error('Missing renamed publication');
      heldTicket = renamed;
    }
    const target = join(f.folder, heldTicket.relPath);
    const healthyTicket = await f.edit(healthyNext, 'healthy');
    const priorPublished = [...f.published];
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    let saved = false;
    const projector = f.projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        await publish(from, to);
        if (saved || to !== target) return;
        expect(await readFile(target, 'utf8')).toBe(earlier);
        if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        if (save === 'in place') await writeFile(target, outside, { flush: true });
        else {
          const temporary = `${target}.tmp.${randomUUID()}`;
          if (lstatSync(temporary, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error('Fixture writes refuse symlinks');
          await writeFile(temporary, outside, { flag: 'wx', flush: true });
          await rename(temporary, target);
        }
        saved = true;
      },
    });
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [f.key.docId] });
    expect(saved).toBe(true);
    expect(await readFile(target, 'utf8')).toBe(outside);
    expect(await LocalProjectionJournal.isSettled(f.db, heldTicket)).toBe(false);
    expect(await LocalProjectionJournal.isSettled(f.db, healthyTicket)).toBe(true);
    expect(await f.disk('healthy')).toBe(healthyNext);
    expect(f.published).toEqual([...priorPublished, healthyTicket.operationId]);
    expect(
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      ),
    ).toContainEqual(expect.objectContaining({ ours: outside, theirs: earlier }));
    if (moving) {
      expect(await f.disk()).toBe(earlier);
      expect(await f.publication()).toMatchObject({
        sourceRemoval: { relPath: 'note.md', completed: false },
      });
    }
    expect(await f.projector().recoverOwnedPublications()).toEqual({
      settled: 0,
      conflicts: [f.key.docId],
    });
    expect(await LocalProjectionJournal.isSettled(f.db, heldTicket)).toBe(false);
    expect(await readFile(target, 'utf8')).toBe(outside);
    if (moving) expect(await f.disk()).toBe(earlier);
  },
);

test('a late outside save holds its document while a later healthy publication completes', async () => {
  const healthyBase = 'Healthy document before projection.\n';
  const healthyNext = 'Healthy document after projection.\n';
  const outside = 'Outside save after the publication check.\n';
  const f = await fixture([{ name: 'healthy.md', content: healthyBase }]);
  const heldTicket = await f.edit(earlier);
  const healthyTicket = await f.edit(healthyNext, 'healthy');
  expect(heldTicket.operationId).toBeLessThan(healthyTicket.operationId);
  let savedOutside = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    unlink: async (path) => {
      await unlink(path);
      if (!savedOutside && path.startsWith(publicationArtifactPrefix(f.target, 'capture'))) {
        expect(await f.disk()).toBe(earlier);
        if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        await writeFile(f.target, outside, { flush: true });
        savedOutside = true;
      }
    },
  });
  const outcome = await projector.drain().then(
    (pass) => ({ kind: 'completed', pass }),
    (error: unknown) => ({ kind: 'aborted', error: String(error) }),
  );
  expect(savedOutside).toBe(true);
  expect(await f.disk()).toBe(outside);
  expect(await LocalProjectionJournal.isSettled(f.db, heldTicket)).toBe(false);
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(conflicts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        reason: 'changed-during-publication',
        ours: outside,
        theirs: earlier,
      }),
    ]),
  );
  expect(
    {
      outcome,
      healthyDisk: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthyTicket),
      published: f.published,
    },
    JSON.stringify({ root: f.root, savedOutside }),
  ).toEqual({
    outcome: { kind: 'completed', pass: { settled: 1, conflicts: [f.key.docId] } },
    healthyDisk: healthyNext,
    healthySettled: true,
    published: [healthyTicket.operationId],
  });
});

test('file sync recovers an interrupted displacement before classifying the missing target', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const interruption = new Error('Interrupted after owned displacement');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const publication = await f.publication();
  if (!publication) throw new Error('Missing interrupted publication');
  expect(publication.seq).toBe(ticket.operationId);
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(await readFile(publicationArtifactPath(f.target, publication, 'capture'), 'utf8')).toBe(
    base,
  );
  const pass = await (await f.files()).reconcile();
  expect(
    {
      pass,
      disk: lstatSync(f.target, { throwIfNoEntry: false }) ? await f.disk() : null,
      settled: await LocalProjectionJournal.isSettled(f.db, ticket),
    },
    JSON.stringify({ root: f.root, publication }),
  ).toMatchObject({
    pass: { namespaceChanges: [], conflicts: [], projection: { settled: 1, conflicts: [] } },
    disk: earlier,
    settled: true,
  });
});

test.each(['consumer', 'projector'] as const)(
  '%s recovers the exact owned hardlink pair left by interrupted publication',
  async (surface) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    const interruption = new Error('Interrupted between native publication link and unlink');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            if (lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink())
              throw new Error('Fixture writes refuse symlinks');
            await link(from, to);
            throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const publication = await f.publication();
    if (!publication) throw new Error('Missing interrupted publication');
    const stage = publicationArtifactPath(f.target, publication, 'stage');
    const targetStat = lstatSync(f.target, { bigint: true });
    const stageStat = lstatSync(stage, { bigint: true });
    expect(targetStat.nlink).toBe(2n);
    expect(stageStat.nlink).toBe(2n);
    expect(`${targetStat.dev}:${targetStat.ino}`).toBe(publication.stagedIdentity);
    expect(`${stageStat.dev}:${stageStat.ino}`).toBe(publication.stagedIdentity);
    const outcome = await (surface === 'consumer'
      ? (await f.files()).reconcile()
      : f.projector().drain()
    ).then(
      () => ({ kind: 'completed' }),
      (error: unknown) => ({ kind: 'refused', error: String(error) }),
    );
    expect(
      {
        outcome,
        links: lstatSync(f.target).nlink,
        disk: await f.disk(),
        settled: await LocalProjectionJournal.isSettled(f.db, ticket),
        publication: await f.publication(),
      },
      JSON.stringify({ root: f.root, surface, outcome }),
    ).toMatchObject({
      outcome: { kind: 'completed' },
      links: 1,
      disk: earlier,
      settled: true,
      publication: null,
    });
  },
);

test.each(['directory', 'symlink'] as const)(
  'an unreadable publication target that became a %s holds only its document',
  async (entry) => {
    const f = await fixture([{ name: 'healthy.md', content: base }]);
    const blocked = await f.edit(earlier);
    const interruption = new Error('Interrupted after retaining the original file');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            if (from === f.target) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const publication = await f.publication();
    if (publication === null) throw new Error('Expected an interrupted publication');
    const capture = publicationArtifactPath(f.target, publication, 'capture');
    const unrelated = join(f.root, 'unrelated.md');
    if (lstatSync(unrelated, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(unrelated, latest, { flag: 'wx', flush: true });
    if (entry === 'directory') await mkdir(f.target);
    else await symlink(unrelated, f.target);
    const healthy = await f.edit(latest, 'healthy');

    const pass = await f.projector().drain();

    expect(pass).toEqual({ settled: 1, conflicts: [f.key.docId] });
    expect(await f.disk('healthy')).toBe(latest);
    expect(await LocalProjectionJournal.isSettled(f.db, healthy)).toBe(true);
    expect(await LocalProjectionJournal.isSettled(f.db, blocked)).toBe(false);
    expect(await f.publication()).toMatchObject({ id: publication.id });
    expect(await readFile(capture, 'utf8')).toBe(base);
    expect(await readFile(unrelated, 'utf8')).toBe(latest);
    expect(lstatSync(f.target).isSymbolicLink()).toBe(entry === 'symlink');
    expect(
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      ),
    ).toContainEqual(expect.objectContaining({ ours: base, theirs: earlier }));
  },
);

test('publication recovery still refuses a replacement brain root', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const projector = f.projector();
  const retainedRoot = join(f.root, 'retained-content');
  if (lstatSync(retainedRoot, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await rename(f.folder, retainedRoot);
  await mkdir(f.folder);

  await expect(projector.recoverOwnedPublications()).rejects.toMatchObject({
    name: 'BrainFolderGoneError',
    reason: 'replaced',
  });
  expect(await readFile(join(retainedRoot, 'note.md'), 'utf8')).toBe(base);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

test('publication recovery propagates a folder-wide storage failure', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const interruption = new Error('Interrupted after retaining the original file');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const publication = await f.publication();
  const failure = Object.assign(new Error('Storage is full'), { code: 'ENOSPC' });

  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async () => {
          throw failure;
        },
      })
      .recoverOwnedPublications(),
  ).rejects.toBe(failure);
  expect(await f.publication()).toMatchObject({ id: publication?.id });
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

test('a folder that cannot publish keeps its file in place and projects once publication works', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const unsupported = Object.assign(new Error('Operation not permitted (os error 1)'), {
    code: 'GenericFailure',
  });

  const held = await new LocalProjector({
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async () => {
        throw unsupported;
      },
    },
    db: f.db,
    folder: f.folder,
    bindingId: f.bindingId,
    transactCanonical: f.storage.transactCanonical,
    onPublished: async () => undefined,
  }).drain();
  expect(held.failedPublications).toEqual([
    {
      docId: f.key.docId,
      relPath: ticket.relPath,
      code: 'GenericFailure',
      message: 'Operation not permitted (os error 1)',
    },
  ]);
  expect.soft(await f.disk()).toBe(base);
  expect
    .soft((await readdir(f.folder)).filter((name) => name.includes('.publication-')))
    .toEqual([]);
  expect.soft(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);

  expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
  expect(await f.disk()).toBe(earlier);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
});

const codedFailure = (code: string) =>
  Object.assign(new Error(`Recovery failed with ${code}`), { code });

test.each([
  {
    name: 'EPERM',
    failure: codedFailure('EPERM'),
    kind: 'not-permitted',
    retained: false,
    unwritten: true,
  },
  {
    name: 'EACCES',
    failure: codedFailure('EACCES'),
    kind: 'access-denied',
    retained: false,
    unwritten: true,
  },
  {
    name: 'ENOENT',
    failure: codedFailure('ENOENT'),
    kind: 'not-found',
    retained: false,
    unwritten: true,
  },
  {
    name: 'ENOTDIR',
    failure: codedFailure('ENOTDIR'),
    kind: 'not-directory',
    retained: true,
    unwritten: false,
  },
  {
    name: 'EISDIR',
    failure: codedFailure('EISDIR'),
    kind: 'is-directory',
    retained: true,
    unwritten: false,
  },
  {
    name: 'ELOOP',
    failure: codedFailure('ELOOP'),
    kind: 'symlink-cycle',
    retained: true,
    unwritten: false,
  },
  {
    name: 'read race',
    failure: new PublicationFileError(
      'changed-during-read',
      'Publication file changed while being read',
    ),
    kind: 'changed-during-read',
    retained: false,
    unwritten: false,
  },
  {
    name: 'non-regular target',
    failure: new PublicationFileError(
      'not-regular-file',
      'Publication target is not a regular file',
    ),
    kind: 'not-regular-file',
    retained: true,
    unwritten: false,
  },
])(
  'a $name recovery failure is logged, retained only when it cannot clear on its own, and released once recovery succeeds',
  async ({ name, failure, kind, retained, unwritten }) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    const interruption = new Error('Interrupted after retaining the original file');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            if (from === f.target) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const warn = vi.fn();

    expect(
      await f
        .projector(
          {
            ...daemonFsAdapter,
            publish: async () => {
              throw failure;
            },
          },
          { warn },
        )
        .recoverOwnedPublications(),
    ).toEqual({
      settled: 0,
      conflicts: [f.key.docId],
      ...(unwritten
        ? {
            failedPublications: [
              {
                docId: f.key.docId,
                relPath: 'note.md',
                code: name,
                message: `Recovery failed with ${name}`,
              },
            ],
          }
        : {}),
    });
    const reasons = async () =>
      (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason);
    expect(await reasons()).toEqual(retained ? [`publication-recovery-refused:${kind}`] : []);

    expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
    expect(await f.disk()).toBe(earlier);
    expect(await reasons()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ docId: f.key.docId, relPath: 'note.md', err: failure }),
      expect.any(String),
    );
  },
);

test.each([
  ['own publication files', 'unlink'],
  ['sync of its new name', 'sync'],
] as const)(
  "a fault on a stopped rename's %s, after another app rewrote its new name and the page moved on, is recorded as a refusal and released once it clears",
  async (_where, faulting) => {
    const f = await fixture();
    const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after the renamed page landed');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const outside = 'Another app rewrote the new name.\n';
    await writeFile(destination, outside, { flush: true });
    const sync = await f.files(f.projector());
    await sync.reconcile();
    const reasons = async () =>
      (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason);
    expect(await reasons()).toContain('publication-destination-changed');
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('renamed.md'),
        to: storedDocumentPath('free.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const faulted: string[] = [];
    const faulty = f.projector({
      ...daemonFsAdapter,
      unlink: async (path) => {
        if (faulting === 'unlink' && path.includes('.publication-')) {
          faulted.push(path);
          throw codedFailure('EISDIR');
        }
        await unlink(path);
      },
      sync: async (path) => {
        if (faulting === 'sync' && path === destination) {
          faulted.push(path);
          throw codedFailure('EISDIR');
        }
        syncFileAndParents(path);
      },
    });

    expect({
      pass: await faulty.recoverOwnedPublications(),
      reasons: await reasons(),
      phase: (await f.publication())?.phase,
      faulted: faulted.length > 0,
    }).toEqual({
      pass: {
        settled: 0,
        conflicts: [f.key.docId],
        recoveryHolds: [
          {
            docId: f.key.docId,
            hold: { relPath: 'renamed.md', hazard: 'outside-file', page: 'renamed' },
          },
        ],
      },
      reasons: [
        'recovery-required',
        'publication-destination-changed',
        'publication-recovery-refused:is-directory',
      ],
      phase: 'held',
      faulted: true,
    });

    for (let pass = 0; pass < 2; pass += 1) await sync.reconcile();

    expect({
      reasons: await reasons(),
      publication: await f.publication(),
      moved: await f.disk('free'),
      destination: await readFile(destination, 'utf8'),
      oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
    }).toEqual({
      reasons: [],
      publication: null,
      moved: base,
      destination: outside,
      oldFile: false,
    });
  },
);

test("a fault on a stopped rename's own publication files, while a second link holds its new name after the page moved on, is recorded as that page's refusal while another page saves, and the page lands once the fault clears", async () => {
  const f = await fixture([{ name: 'healthy.md', content: base }]);
  const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after the renamed page landed');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  await link(destination, join(f.root, 'extra-link.md'));
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('renamed.md'),
      to: storedDocumentPath('free.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const healthy = await f.edit(latest, 'healthy');
  const reasons = async () =>
    (
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      )
    ).map((conflict) => conflict.reason);
  const faulted: string[] = [];
  const faulty = f.projector({
    ...daemonFsAdapter,
    unlink: async (path) => {
      if (isPublicationArtifactOf(path, destination)) {
        faulted.push(path);
        throw busyFile();
      }
      await unlink(path);
    },
  });

  const pass = await faulty.drain();

  expect({
    conflicts: pass.conflicts,
    failed: pass.failedPublications,
    reasons: await reasons(),
    phase: (await f.publication())?.phase,
    faulted: faulted.length > 0,
    healthy: await f.disk('healthy'),
    healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
  }).toEqual({
    conflicts: [f.key.docId],
    failed: undefined,
    reasons: ['publication-recovery-refused:path-refusal'],
    phase: 'captured',
    faulted: true,
    healthy: latest,
    healthySettled: true,
  });

  for (let again = 0; again < 2; again += 1) await f.projector().drain();

  expect({
    reasons: await reasons(),
    publication: await f.publication(),
    moved: await f.disk('free'),
    destination: await readFile(destination, 'utf8'),
    links: lstatSync(destination).nlink,
    oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
  }).toEqual({
    reasons: [],
    publication: null,
    moved: base,
    destination: base,
    links: 2,
    oldFile: false,
  });
});

test("a fault on a stopped rename's own publication files, while a second link holds its new name after the page moved on, leaves its first name to be removed once the fault and the link are both gone, so no copy of the page stays behind", async () => {
  const f = await fixture();
  const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after the renamed page landed');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const extraLink = join(f.root, 'extra-link.md');
  await link(destination, extraLink);
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('renamed.md'),
      to: storedDocumentPath('free.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const faulted: string[] = [];
  const faulty = f.projector({
    ...daemonFsAdapter,
    unlink: async (path) => {
      if (isPublicationArtifactOf(path, destination)) {
        faulted.push(path);
        throw busyFile();
      }
      await unlink(path);
    },
  });
  expect({ pass: (await faulty.drain()).conflicts, faulted: faulted.length > 0 }).toEqual({
    pass: [f.key.docId],
    faulted: true,
  });

  await rm(extraLink);
  const sync = await f.files(f.projector());
  for (let pass = 0; pass < 2; pass += 1) await sync.reconcile();

  expect({
    publication: await f.publication(),
    moved: await f.disk('free'),
    oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
    stoppedName: lstatSync(destination, { throwIfNoEntry: false }) !== undefined,
    pages: (
      await f.db.query<{ name: string }>(
        'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
      )
    ).rows.map(({ name }) => name),
  }).toEqual({
    publication: null,
    moved: base,
    oldFile: false,
    stoppedName: false,
    pages: ['free.md'],
  });
});

test.each<
  readonly [
    string,
    'draft' | 'stage',
    'folder' | 'symlink' | 'pipe',
    'path-refusal' | 'write-escape',
  ]
>([
  ['a folder at its draft file', 'draft', 'folder', 'write-escape'],
  ['a dangling symbolic link at its draft file', 'draft', 'symlink', 'path-refusal'],
  ...(process.platform === 'win32'
    ? []
    : [['a named pipe at its stage file', 'stage', 'pipe', 'path-refusal'] as const]),
])(
  "a stopped rename held by a second link at its new name after the page moved on, with %s, keeps that page's refusal while another page saves, and the page lands once the entry is removed",
  async (_entry, artifact, kind, refusal) => {
    const f = await fixture([{ name: 'healthy.md', content: base }]);
    const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after the renamed page landed');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    await link(destination, join(f.root, 'extra-link.md'));
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('renamed.md'),
        to: storedDocumentPath('free.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const publication = await f.publication();
    if (publication === null) throw new Error('Expected the stopped rename');
    const entry = publicationArtifactPath(destination, publication, artifact);
    expect(lstatSync(entry, { throwIfNoEntry: false })).toBeUndefined();
    if (kind === 'folder') await mkdir(entry);
    else if (kind === 'symlink') await symlink(join(f.folder, 'nowhere.md'), entry);
    else execFileSync('mkfifo', [entry]);
    const healthy = await f.edit(latest, 'healthy');
    const reasons = async () =>
      (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason);

    const pass = await f.projector().drain();

    expect({
      conflicts: pass.conflicts,
      failed: pass.failedPublications,
      refused: (await reasons()).filter((reason) =>
        reason.startsWith('publication-recovery-refused:'),
      ),
      publication: (await f.publication())?.id,
      healthy: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
    }).toEqual({
      conflicts: [f.key.docId],
      failed: undefined,
      refused: [`publication-recovery-refused:${refusal}`],
      publication: publication.id,
      healthy: latest,
      healthySettled: true,
    });

    await rm(entry, { recursive: true });
    for (let again = 0; again < 2; again += 1) await f.projector().drain();

    expect({
      reasons: await reasons(),
      publication: await f.publication(),
      moved: await f.disk('free'),
      destination: await readFile(destination, 'utf8'),
      links: lstatSync(destination).nlink,
      oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
    }).toEqual({
      reasons: [],
      publication: null,
      moved: base,
      destination: base,
      links: 2,
      oldFile: false,
    });
  },
);

test('a document whose recovery a link refused is released once the link is removed', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const interruption = new Error('Interrupted after retaining the original file');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  await symlink(join(f.root, 'elsewhere.md'), f.target);
  const sync = await f.files(f.projector());
  const reasons = async () =>
    (
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      )
    ).map((conflict) => conflict.reason);

  expect(
    { pass: await sync.reconcile(), reasons: await reasons() },
    JSON.stringify({ root: f.root }),
  ).toMatchObject({
    pass: { projection: { conflicts: [f.key.docId] } },
    reasons: [expect.stringMatching(/^publication-recovery-refused:/)],
  });
  await unlink(f.target);
  const pass = await sync.reconcile();

  expect(
    { pass, reasons: await reasons(), publication: await f.publication(), disk: await f.disk() },
    JSON.stringify({ root: f.root }),
  ).toMatchObject({
    pass: { conflicts: [], projection: { settled: 1, conflicts: [] } },
    reasons: [],
    publication: null,
    disk: earlier,
  });
});

test('a refusal left behind by a stop right after its publication retired releases on the next pass', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const interruption = new Error('Interrupted after retaining the original file');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  await symlink(join(f.root, 'elsewhere.md'), f.target);
  const stop = new Error('Stopped right after the publication retired');
  let armed = false;
  const projector = new LocalProjector({
    db: f.db,
    bindingId: f.bindingId,
    folder: f.folder,
    transactCanonical: async (body) => {
      const result = await f.storage.transactCanonical(body);
      if (armed && (await f.publication()) === null) {
        armed = false;
        throw stop;
      }
      return result;
    },
  });
  const sync = await f.files(projector);
  const reasons = async () =>
    (
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      )
    ).map((conflict) => conflict.reason);
  await sync.reconcile();
  expect(await reasons()).toEqual([expect.stringMatching(/^publication-recovery-refused:/)]);

  await unlink(f.target);
  armed = true;
  await expect(sync.reconcile()).rejects.toBe(stop);
  expect({ publication: await f.publication(), reasons: await reasons() }).toEqual({
    publication: null,
    reasons: [expect.stringMatching(/^publication-recovery-refused:/)],
  });
  const pass = await sync.reconcile();

  expect(
    { pass, reasons: await reasons(), disk: await f.disk() },
    JSON.stringify({ root: f.root }),
  ).toMatchObject({
    pass: { conflicts: [], projection: { settled: 1, conflicts: [] } },
    reasons: [],
    disk: earlier,
  });
});

test.each([
  {
    name: 'retried',
    first: codedFailure('EPERM'),
    firstKind: 'not-permitted',
    next: codedFailure('EACCES'),
    nextKind: 'access-denied',
  },
  {
    name: 'refused',
    first: codedFailure('ENOTDIR'),
    firstKind: 'not-directory',
    next: codedFailure('EISDIR'),
    nextKind: 'is-directory',
  },
])(
  'a $name recovery failure that recurs is logged once per kind across passes',
  async ({ first, firstKind, next, nextKind }) => {
    const f = await fixture();
    await f.edit(earlier);
    const interruption = new Error('Interrupted after retaining the original file');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            if (from === f.target) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const warn = vi.fn();
    let failure = first;
    const projector = f.projector(
      {
        ...daemonFsAdapter,
        publish: async () => {
          throw failure;
        },
      },
      { warn },
    );
    const failureKinds = () =>
      warn.mock.calls
        .filter(([, message]) => String(message).startsWith('document publication recovery'))
        .map(([fields]) => fields.kind);

    await projector.recoverOwnedPublications();
    await projector.recoverOwnedPublications();
    await projector.drain();
    expect(failureKinds()).toEqual([firstKind]);

    failure = next;
    await projector.recoverOwnedPublications();
    await projector.recoverOwnedPublications();
    expect(failureKinds()).toEqual([firstKind, nextKind]);
  },
);

test('an equal-content projection accounts for a later outside save before settlement', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, earlier, { flush: true });
  const captureFile = CustodyStore.prototype.captureFile;
  let changed = false;
  const capture = vi.spyOn(CustodyStore.prototype, 'captureFile').mockImplementation(function (
    this: CustodyStore,
    key,
    relPath,
    bytes,
    reason,
  ) {
    captureFile.call(this, key, relPath, bytes, reason);
    if (!changed && key.docId === f.key.docId && reason === 'before-publication') {
      changed = true;
      writeFileSync(f.target, latest, { flush: true });
    }
  });
  onTestFinished(() => capture.mockRestore());

  const pass = await f.projector().drain();

  expect(changed).toBe(true);
  expect(pass).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(await f.disk()).toBe(latest);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
  expect(
    await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).readConflicts(f.key),
    ),
  ).toContainEqual(expect.objectContaining({ ours: latest, theirs: earlier }));
});

test('publication recovery continues to refuse an additional unrelated hardlink', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const interruption = new Error('Interrupted between native publication link and unlink');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          if (lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error('Fixture writes refuse symlinks');
          await link(from, to);
          throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const other = join(f.folder, 'unrelated.md');
  if (lstatSync(other, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await link(f.target, other);
  expect(lstatSync(f.target).nlink).toBe(3);
  await expect(f.projector().drain()).resolves.toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(await f.publication()).not.toBeNull();
  expect(await f.disk()).toBe(earlier);
  expect(await readFile(other, 'utf8')).toBe(earlier);
});

test.each(['current', 'superseded'] as const)(
  'rename recovery removes the original source for a %s publication ticket',
  async (revision) => {
    const f = await fixture();
    await f.storage.transactCanonical((tx) => {
      tx.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', f.key.docId]);
    });
    const prior = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
    if (!prior) throw new Error('Missing rename publication');
    const newTarget = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after rename destination publication');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === newTarget) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    expect(await f.disk()).toBe(base);
    expect(await readFile(newTarget, 'utf8')).toBe(base);
    expect(
      await f.storage.transactCanonical(
        (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
      ),
    ).toBe('note.md');
    let current = prior;
    let finalName = 'renamed';
    if (revision === 'superseded') {
      finalName = 'final';
      await f.storage.transactCanonical((tx) => {
        tx.query('UPDATE docs SET name = ? WHERE doc_id = ?', [`${finalName}.md`, f.key.docId]);
      });
      const next = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
      if (!next) throw new Error('Missing superseding rename publication');
      current = next;
      await f.storage.transactCanonical((tx) => {
        tx.query(
          'UPDATE local_projection_obligations SET superseded_by = ? WHERE operation_id = ?',
          [current.operationId, prior.operationId],
        );
      });
    }
    const pass = await f.projector().drain();
    expect(
      {
        pass,
        originalPresent: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
        finalDisk: await f.disk(finalName),
        settled: await LocalProjectionJournal.isSettled(f.db, current),
      },
      JSON.stringify({ root: f.root, revision }),
    ).toEqual({
      pass: { settled: 1, conflicts: [] },
      originalPresent: false,
      finalDisk: base,
      settled: true,
    });
    if (revision === 'superseded') {
      expect(lstatSync(newTarget, { throwIfNoEntry: false })).toBeUndefined();
      expect(await LocalProjectionJournal.isSettled(f.db, prior)).toBe(false);
    }
    expect(f.published).toEqual([current.operationId]);
  },
);

test.each(['displacement', 'owned hardlink'] as const)(
  'owned recovery before inventory lets file sync finish an interrupted %s',
  async (boundary) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    const interruption = new Error('Interrupted at an owned filesystem operation');
    const adapter: PublicationFsAdapter =
      boundary === 'displacement'
        ? {
            ...daemonFsAdapter,
            rename: async (from, to) => {
              await daemonFsAdapter.rename(from, to);
              if (from === f.target) throw interruption;
            },
          }
        : {
            ...daemonFsAdapter,
            publish: async (from, to) => {
              if (lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink())
                throw new Error('Fixture writes refuse symlinks');
              await link(from, to);
              throw interruption;
            },
          };
    await expect(f.projector(adapter).drain()).rejects.toBe(interruption);
    const projector = f.projector();
    expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
    expect(lstatSync(f.target).nlink).toBe(1);
    expect(await f.publication()).toBeNull();
    const pass = await (await f.files(projector)).reconcile();
    expect(pass, JSON.stringify({ root: f.root, boundary })).toMatchObject({
      namespaceChanges: [],
      conflicts: [],
      projection: { settled: 1, conflicts: [] },
    });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  },
);

const dividedBase = '# First\n\nFirst paragraph.\n\n# Second\n\nSecond paragraph.\n';
const dividedIncoming = dividedBase.replace('First paragraph.', 'Canonical first.');
const dividedOutside = dividedBase.replace('Second paragraph.', 'Outside second.');
const dividedMerged = dividedIncoming.replace('Second paragraph.', 'Outside second.');

test('file intake can account a held outside save without recovery resurrecting its conflict', async () => {
  const f = await fixture([], dividedBase);
  const prior = await f.edit(dividedIncoming);
  let outsideSaved = false;
  const interrupted = f.projector({
    ...daemonFsAdapter,
    rename: async (from, to) => {
      if (!outsideSaved && from === f.target) {
        if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        await writeFile(f.target, dividedOutside, { flush: true });
        outsideSaved = true;
      }
      await daemonFsAdapter.rename(from, to);
    },
  });
  expect(await interrupted.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(outsideSaved).toBe(true);
  expect(await f.disk()).toBe(dividedOutside);
  expect(await f.publication()).toMatchObject({ phase: 'held', seq: prior.operationId });
  const projector = f.projector();
  expect(await projector.recoverOwnedPublications()).toEqual({
    settled: 0,
    conflicts: [f.key.docId],
  });
  const pass = await (await f.files(projector)).reconcile();
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    { pass, conflicts, disk: await f.disk(), publication: await f.publication() },
    JSON.stringify({ root: f.root, prior: prior.operationId }),
  ).toMatchObject({
    pass: { accepted: 1, conflicts: [], projection: { settled: 1, conflicts: [] } },
    conflicts: [],
    disk: dividedMerged,
    publication: null,
  });
  expect(await LocalProjectionJournal.isSettled(f.db, prior)).toBe(false);
  expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
});

test('file intake merges an outside save made through the page between its link and its replacement', async () => {
  const f = await fixture([], dividedBase);
  const prior = await f.edit(dividedIncoming);
  const native = createLinkReplace();
  let outsideSaved = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    linkReplace: {
      supports: (path, purpose) => native.supports(path, purpose),
      link: (target, aside, displaced) => native.link(target, aside, displaced),
      replace: async (from, target, displaced, beforeRename) => {
        if (!outsideSaved) {
          if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error('Fixture writes refuse symlinks');
          writeFileSync(target, dividedOutside);
          outsideSaved = true;
        }
        return native.replace(from, target, displaced, beforeRename);
      },
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(outsideSaved).toBe(true);
  expect(await f.disk()).toBe(dividedOutside);
  const pass = await (await f.files(projector)).reconcile();
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    { pass, conflicts, disk: await f.disk(), publication: await f.publication() },
    JSON.stringify({ root: f.root, prior: prior.operationId }),
  ).toMatchObject({
    pass: { accepted: 1, conflicts: [], projection: { settled: 1, conflicts: [] } },
    conflicts: [],
    disk: dividedMerged,
    publication: null,
  });
  expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
});

test.each(['renamed', 'linked'] as const)(
  'a publication abandoned when a read met an outside save as the page was %s aside stays held while disk and store differ, and the full pass that takes the save in releases it',
  async (aside) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    let saved = false;
    const saveThenFailRead = async (): Promise<never> => {
      saved = true;
      if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(f.target, dividedOutside, { flush: true });
      throw new PublicationFileError(
        'changed-during-read',
        'Publication file changed before being read',
      );
    };
    const native = createLinkReplace();
    const interrupted = f.projector(
      aside === 'renamed'
        ? {
            ...daemonFsAdapter,
            rename: async (from, to) => {
              if (!saved && from === f.target) await saveThenFailRead();
              await daemonFsAdapter.rename(from, to);
            },
          }
        : {
            ...daemonFsAdapter,
            linkReplace: {
              supports: (path, purpose) => native.supports(path, purpose),
              link: async (target, other, owned) => {
                if (!saved && owned.source === 'capture') await saveThenFailRead();
                return native.link(target, other, owned);
              },
              replace: (from, target, owned, beforeRename) =>
                native.replace(from, target, owned, beforeRename),
            },
          },
    );
    await expect(interrupted.drain()).rejects.toBeInstanceOf(PublicationFileError);
    expect(saved).toBe(true);
    expect(await f.publication()).toMatchObject({
      phase: 'prepared',
      displacedBytes: null,
      displacedIdentity: aside === 'renamed' ? null : expect.any(String),
    });
    const projector = f.projector();
    expect(await projector.recoverOwnedPublications()).toEqual({
      settled: 0,
      conflicts: [f.key.docId],
    });
    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
    expect(await f.publication()).toMatchObject({ phase: 'held' });
    expect(await f.disk()).toBe(dividedOutside);

    const pass = await (await f.files(projector)).reconcile();

    const conflicts = await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).readConflicts(f.key),
    );
    expect(
      { pass, conflicts, disk: await f.disk(), publication: await f.publication() },
      JSON.stringify({ root: f.root }),
    ).toMatchObject({
      pass: { accepted: 1, conflicts: [], projection: { settled: 1, conflicts: [] } },
      conflicts: [],
      disk: dividedMerged,
      publication: null,
    });
    expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
  },
);

test('held publication warnings identify changed conflict rows while a healthy sibling settles', async () => {
  const healthyBase = 'Healthy base before the hold.\n';
  const healthyNext = 'Healthy publication beside the hold.\n';
  const outside = 'Outside bytes retained by the hold.\n';
  const f = await fixture([{ name: 'healthy.md', content: healthyBase }]);
  await f.edit(earlier);
  const healthy = await f.edit(healthyNext, 'healthy');
  const warnings: unknown[] = [];
  let changed = false;
  const options = {
    db: f.db,
    folder: f.folder,
    bindingId: f.bindingId,
    transactCanonical: f.storage.transactCanonical,
    logger: { warn: (record: unknown) => warnings.push(record) },
    fsAdapter: {
      ...daemonFsAdapter,
      rename: async (from: string, to: string) => {
        if (!changed && from === f.target) {
          changed = true;
          await writeFile(from, outside, { flush: true });
        }
        await rename(from, to);
      },
    },
  };
  const projector = new LocalProjector(options);
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [f.key.docId] });
  expect(changed).toBe(true);
  expect(await f.disk()).toBe(outside);
  expect(await f.disk('healthy')).toBe(healthyNext);
  expect((await LocalProjectionJournal.status(f.db, f.bindingId, healthy.docId)).state).toBe(
    'settled',
  );
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(conflicts).toContainEqual(
    expect.objectContaining({ reason: 'unaccounted-file', ours: outside, theirs: earlier }),
  );
  expect.soft(warnings).toEqual([
    expect.objectContaining({
      docId: f.key.docId,
      relPath: 'note.md',
      reason: 'unaccounted-file',
    }),
  ]);
  expect(await projector.recoverOwnedPublications()).toEqual({
    settled: 0,
    conflicts: [f.key.docId],
  });
  expect.soft(warnings).toHaveLength(1);
  expect(await f.disk()).toBe(outside);
});

function storeWrites(f: Awaited<ReturnType<typeof fixture>>) {
  const changes = async () =>
    (await f.db.query<{ n: number }>('SELECT total_changes() AS n')).rows[0]?.n ?? 0;
  return async (pass: () => Promise<unknown>) => {
    const before = await changes();
    const result = await pass();
    return { result, writes: (await changes()) - before };
  };
}

async function heldPage() {
  const f = await fixture();
  await f.edit(earlier);
  const outside = 'Outside bytes retained by the hold.\n';
  let saved = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    rename: async (from, to) => {
      if (!saved && from === f.target) {
        saved = true;
        await writeFile(from, outside, { flush: true });
      }
      await daemonFsAdapter.rename(from, to);
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(await f.publication()).toMatchObject({ phase: 'held', holdReason: 'unaccounted-file' });
  return { f, projector, outside, writesDuring: storeWrites(f) };
}

test('a held page whose inputs have not changed is not evaluated again by later passes', async () => {
  const { f, projector, outside, writesDuring } = await heldPage();
  const held = { result: { settled: 0, conflicts: [f.key.docId] } };
  const first = await writesDuring(() => projector.recoverOwnedPublications());
  expect(first).toMatchObject(held);
  expect(first.writes).toBeGreaterThan(0);

  for (const pass of [
    () => projector.recoverOwnedPublications(),
    () => projector.drain(),
    () => projector.recoverOwnedPublications(),
  ])
    expect(await writesDuring(pass)).toEqual({ ...held, writes: 0 });
  expect(await f.publication()).toMatchObject({ phase: 'held' });
  expect(await f.disk()).toBe(outside);
});

test.each([
  [
    'its publication record',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      const held = await f.publication();
      if (held === null) throw new Error('Missing held publication');
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).writePublication(f.key, {
          ...held,
          localBytes: Buffer.from('A later outside version.\n'),
        }),
      );
    },
  ],
  [
    'the page file on disk',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      const later = new Date(Date.now() + 60_000);
      await utimes(f.target, later, later);
    },
  ],
  [
    'its publication stage file',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      const held = await f.publication();
      if (held === null) throw new Error('Missing held publication');
      const later = new Date(Date.now() + 60_000);
      await utimes(publicationArtifactPath(f.target, held, 'stage'), later, later);
    },
  ],
  [
    'its base',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      await f.storage.transactCanonical((tx) =>
        tx.query('UPDATE base_content SET seq = seq + 1 WHERE workspace_id = ? AND doc_id = ?', [
          f.key.workspaceId,
          f.key.docId,
        ]),
      );
    },
  ],
  [
    'its mapping',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      await f.storage.transactCanonical((tx) =>
        tx.query(
          "UPDATE doc_mapping SET content_hash = 'changed' WHERE workspace_id = ? AND doc_id = ?",
          [f.key.workspaceId, f.key.docId],
        ),
      );
    },
  ],
  [
    'the store head',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      await f.edit(latest);
    },
  ],
])('a held page is evaluated again when %s changes', async (_input, change) => {
  const page = await heldPage();
  const { f, projector, writesDuring } = page;
  await projector.recoverOwnedPublications();
  expect(await writesDuring(() => projector.recoverOwnedPublications())).toMatchObject({
    writes: 0,
  });

  await change(page);

  const next = await writesDuring(() => projector.recoverOwnedPublications());
  expect(next).toMatchObject({ result: { settled: 0, conflicts: [f.key.docId] } });
  expect(next.writes).toBeGreaterThan(0);
});

test('a held page records its conflict again each time the conflict is cleared', async () => {
  const { f, projector, outside } = await heldPage();
  const conflicts = () =>
    f.storage.transactCanonical((tx) => CustodyStore.fromTransaction(tx).readConflicts(f.key));
  await projector.recoverOwnedPublications();
  for (const _round of [1, 2]) {
    await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).clearConflicts(f.key),
    );
    expect(await conflicts()).toEqual([]);
    expect(await projector.recoverOwnedPublications()).toEqual({
      settled: 0,
      conflicts: [f.key.docId],
    });
    expect(await conflicts()).toContainEqual(
      expect.objectContaining({ reason: 'unaccounted-file', ours: outside }),
    );
  }
});

test('a held rename is evaluated again when the file at its old path changes', async () => {
  const outside = 'An outside save at the renamed path.\n';
  const f = await fixture();
  await f.edit(earlier);
  expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const target = join(f.folder, 'renamed.md');
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing production publication seam');
  let saved = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    publish: async (from, to) => {
      await publish(from, to);
      if (saved || to !== target) return;
      saved = true;
      await writeFile(target, outside, { flush: true });
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(await f.publication()).toMatchObject({
    phase: 'held',
    sourceRemoval: { relPath: 'note.md', completed: false },
  });
  const writesDuring = storeWrites(f);
  await projector.recoverOwnedPublications();
  expect(await writesDuring(() => projector.recoverOwnedPublications())).toMatchObject({
    writes: 0,
  });

  const later = new Date(Date.now() + 60_000);
  await utimes(f.target, later, later);

  const next = await writesDuring(() => projector.recoverOwnedPublications());
  expect(next).toMatchObject({ result: { settled: 0, conflicts: [f.key.docId] } });
  expect(next.writes).toBeGreaterThan(0);
  expect(await f.disk()).toBe(earlier);
  expect(await readFile(target, 'utf8')).toBe(outside);
});

test.each([
  ['returns to its published text', base, 'deleted'],
  ['still differs from its published text', latest, 'recreated'],
] as const)(
  'a held document whose file is deleted and whose canonical text %s is settled by file sync beside another document',
  async (_, canonical, expected) => {
    const healthyBase = 'Healthy base before the deletion.\n';
    const healthyNext = 'Healthy publication beside the held deletion.\n';
    const outside = 'Outside bytes retained by the hold.\n';
    const f = await fixture([{ name: 'healthy.md', content: healthyBase }]);
    await f.edit(earlier);
    let changed = false;
    const projector = new LocalProjector({
      db: f.db,
      folder: f.folder,
      bindingId: f.bindingId,
      transactCanonical: f.storage.transactCanonical,
      fsAdapter: {
        ...daemonFsAdapter,
        rename: async (from: string, to: string) => {
          if (!changed && from === f.target) {
            changed = true;
            await writeFile(from, outside, { flush: true });
          }
          await rename(from, to);
        },
      },
    });
    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
    expect(await f.publication()).toMatchObject({ phase: 'held' });
    await f.edit(canonical);
    await rm(f.target);
    const healthy = await f.edit(healthyNext, 'healthy');
    const outcome = await (await f.files(projector)).reconcile().then(
      (pass) => ({ kind: 'reconciled', pass }),
      (error: unknown) => ({ kind: 'rejected', message: String(error) }),
    );
    const document = await f.db.query<{ deleted_at: number | null }>(
      'SELECT deleted_at FROM docs WHERE doc_id = ?',
      [f.key.docId],
    );
    expect(
      {
        outcome,
        publication: (await f.publication())?.phase ?? null,
        deleted: document.rows[0]?.deleted_at !== null,
        mapping:
          (await f.storage.transactCanonical(
            (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
          )) ?? null,
        conflicts: await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        ),
        healthy: (await LocalProjectionJournal.status(f.db, f.bindingId, healthy.docId)).state,
        healthyDisk: await f.disk('healthy'),
        note: lstatSync(f.target, { throwIfNoEntry: false }) ? await f.disk() : null,
        outsideRetained: (
          await f.db.query<{ bytes: Uint8Array }>(
            'SELECT bytes FROM recovery_version WHERE doc_id = ?',
            [f.key.docId],
          )
        ).rows.some((row) => Buffer.from(row.bytes).toString('utf8') === outside),
      },
      JSON.stringify({ root: f.root }),
    ).toEqual({
      outcome: {
        kind: 'reconciled',
        pass: expect.objectContaining({
          conflicts: [],
          namespaceChanges: [],
          projection: expect.objectContaining({ conflicts: [] }),
        }),
      },
      publication: null,
      deleted: expected === 'deleted',
      mapping: expected === 'deleted' ? null : 'note.md',
      conflicts: [],
      healthy: 'settled',
      healthyDisk: healthyNext,
      note: expected === 'deleted' ? null : canonical,
      outsideRetained: true,
    });
  },
);

test('recovery does not label an outside rewrite as its old publication after intake advances the base', async () => {
  const f = await fixture([], dividedBase);
  const prior = await f.edit(dividedIncoming);
  const interruption = new Error('Interrupted after native publication');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const identity = lstatSync(f.target, { bigint: true });
  const save = async (content: string) => {
    if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(f.target, content, { flush: true });
    const observed = lstatSync(f.target, { bigint: true });
    expect(`${observed.dev}:${observed.ino}`).toBe(`${identity.dev}:${identity.ino}`);
  };
  await save(dividedOutside);
  const accepted = await f.acceptDisk();
  if (accepted.kind !== 'accepted')
    throw new Error(`Intake did not accept outside save: ${accepted.kind}`);
  expect(accepted.operationId).toBeGreaterThan(prior.operationId);
  const durableBase = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readBase(f.key),
  );
  expect(Buffer.from(durableBase?.baseBytes ?? []).toString('utf8')).toBe(dividedOutside);
  const current = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
  if (!current) throw new Error('Missing merged publication ticket');
  expect(Buffer.from(await LocalProjectionJournal.readBytes(f.db, current)).toString('utf8')).toBe(
    dividedMerged,
  );
  await save(dividedIncoming);
  const projector = f.projector();
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
  const pass = await projector.drain();
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    {
      pass,
      disk: await f.disk(),
      settled: await LocalProjectionJournal.isSettled(f.db, current),
      conflicts,
    },
    JSON.stringify({ root: f.root, prior: prior.operationId, current: current.operationId }),
  ).toMatchObject({
    pass: { settled: 0, conflicts: [f.key.docId] },
    disk: dividedIncoming,
    settled: false,
    conflicts: expect.arrayContaining([
      expect.objectContaining({ ours: dividedIncoming, theirs: dividedMerged }),
    ]),
  });
});

test('file sync accepts a held rename source without treating the owned destination as a new file', async () => {
  const healthyBase = 'Healthy document before rename recovery.\n';
  const healthyNext = 'Healthy document after rename recovery.\n';
  const f = await fixture([{ name: 'healthy.md', content: healthyBase }], dividedBase);
  await f.edit(dividedIncoming);
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const healthy = await f.edit(healthyNext, 'healthy');
  const newTarget = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted before original rename source removal');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === newTarget) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  expect(await readFile(newTarget, 'utf8')).toBe(dividedIncoming);
  expect(await f.disk()).toBe(dividedIncoming);
  const acknowledged = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readBase(f.key),
  );
  expect(Buffer.from(acknowledged?.baseBytes ?? []).toString('utf8')).toBe(dividedIncoming);
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, dividedOutside, { flush: true });
  const projector = f.projector();
  expect(await projector.recoverOwnedPublications()).toEqual({
    settled: 0,
    conflicts: [f.key.docId],
  });
  const pass = await (await f.files(projector)).reconcile();
  expect(
    {
      pass,
      destination: await readFile(newTarget, 'utf8'),
      originalPresent: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
      healthyDisk: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
    },
    JSON.stringify({ root: f.root }),
  ).toMatchObject({
    pass: {
      accepted: 1,
      namespaceChanges: [],
      conflicts: [],
      projection: { settled: 2, conflicts: [] },
    },
    destination: dividedOutside,
    originalPresent: false,
    healthyDisk: healthyNext,
    healthySettled: true,
  });
});

test('rename recovery does not label an outside destination rewrite as its old publication after source intake', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const prior = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
  if (!prior) throw new Error('Missing renamed publication ticket');
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after native rename publication');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  expect(await readFile(destination, 'utf8')).toBe(dividedIncoming);
  expect(await f.disk()).toBe(dividedIncoming);
  const acknowledged = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readBase(f.key),
  );
  expect(Buffer.from(acknowledged?.baseBytes ?? []).toString('utf8')).toBe(dividedIncoming);
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, dividedOutside, { flush: true });
  const accepted = await f.acceptDisk();
  if (accepted.kind !== 'accepted')
    throw new Error(`Intake did not accept outside source save: ${accepted.kind}`);
  expect(accepted.operationId).toBeGreaterThan(prior.operationId);
  expect(
    await f.storage.transactCanonical(
      (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
    ),
  ).toBe('note.md');
  const current = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
  if (!current) throw new Error('Missing merged rename publication ticket');
  expect(Buffer.from(await LocalProjectionJournal.readBytes(f.db, current)).toString('utf8')).toBe(
    dividedOutside,
  );
  const identity = lstatSync(destination, { bigint: true });
  for (const content of ['A later outside destination draft.\n', dividedIncoming]) {
    if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(destination, content, { flush: true });
    const observed = lstatSync(destination, { bigint: true });
    expect(`${observed.dev}:${observed.ino}`).toBe(`${identity.dev}:${identity.ino}`);
  }
  const projector = f.projector();
  await projector.recoverOwnedPublications();
  const pass = await projector.drain();
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    {
      pass,
      destination: await readFile(destination, 'utf8'),
      settled: await LocalProjectionJournal.isSettled(f.db, current),
      conflicts,
    },
    JSON.stringify({ root: f.root, prior: prior.operationId, current: current.operationId }),
  ).toMatchObject({
    pass: { settled: 0, conflicts: [f.key.docId] },
    destination: dividedIncoming,
    settled: false,
    conflicts: expect.arrayContaining([
      expect.objectContaining({ ours: dividedIncoming, theirs: dividedOutside }),
    ]),
  });
});

test.each([
  'same inode rewrite',
  'different inode',
  'changed content',
  'nonowned hardlink',
  'foreign owner',
] as const)('active rename intake preserves a %s after source acknowledgment', async (change) => {
  const healthyBase = 'Healthy document before active intent intake.\n';
  const healthyNext = 'Healthy document after active intent intake.\n';
  const f = await fixture([{ name: 'healthy.md', content: healthyBase }], dividedBase);
  await f.edit(dividedIncoming);
  const attribution = { actor: 'user', session: 'editor', summary: undefined };
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const healthy = await f.edit(healthyNext, 'healthy');
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after native rename destination publication');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const initial = lstatSync(destination, { bigint: true });
  expect(await f.disk()).toBe(dividedIncoming);
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, dividedOutside, { flush: true });
  let changed = false;
  let foreignId: string | undefined;
  const outsideDraft = 'A later destination draft after source acknowledgment.\n';
  const sync = await f.files(f.projector(), async (docId) => {
    if (docId !== f.key.docId || changed) return;
    const acknowledged = await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).readBase(f.key),
    );
    expect(Buffer.from(acknowledged?.baseBytes ?? []).toString('utf8')).toBe(dividedOutside);
    if (change === 'foreign owner') {
      expect(
        await f.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath('renamed.md'),
          to: storedDocumentPath('elsewhere.md'),
          attribution,
        }),
      ).toMatchObject({ ok: true });
      expect(
        await f.storage.docRegistry.create(storedDocumentPath('renamed.md'), attribution),
      ).toMatchObject({
        ok: true,
      });
      foreignId = f.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'));
      expect(foreignId).toBeDefined();
      expect(foreignId).not.toBe(f.key.docId);
    } else if (change === 'nonowned hardlink') {
      const other = join(f.root, 'unrelated-link');
      if (lstatSync(other, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await link(destination, other);
      expect(lstatSync(destination).nlink).toBe(2);
    } else {
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      if (change === 'different inode') {
        const retained = join(f.root, 'previous-destination');
        if (lstatSync(retained, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        await rename(destination, retained);
        await writeFile(destination, dividedIncoming, { flag: 'wx', flush: true });
      } else {
        await writeFile(destination, outsideDraft, { flush: true });
        if (change === 'same inode rewrite')
          await writeFile(destination, dividedIncoming, { flush: true });
      }
      const observed = lstatSync(destination, { bigint: true });
      if (change === 'different inode')
        expect(`${observed.dev}:${observed.ino}`).not.toBe(`${initial.dev}:${initial.ino}`);
      else expect(`${observed.dev}:${observed.ino}`).toBe(`${initial.dev}:${initial.ino}`);
    }
    changed = true;
  });
  const outcome = await sync.reconcile().then(
    (pass) => ({ kind: 'completed' as const, pass }),
    (error: unknown) => ({ kind: 'refused' as const, error: String(error) }),
  );
  expect(changed).toBe(true);
  expect(await readFile(destination, 'utf8')).toBe(
    change === 'changed content' ? outsideDraft : dividedIncoming,
  );
  expect(
    await f.storage.transactCanonical(
      (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
    ),
  ).toBe('note.md');
  if (change === 'nonowned hardlink') {
    expect(outcome, JSON.stringify({ root: f.root, change })).toMatchObject({
      kind: 'refused',
      error: expect.stringContaining('hardlink'),
    });
    expect(await readFile(join(f.root, 'unrelated-link'), 'utf8')).toBe(dividedIncoming);
    return;
  }
  if (change === 'foreign owner') {
    expect(outcome, JSON.stringify({ root: f.root, change })).toMatchObject({
      kind: 'completed',
      pass: {
        namespaceChanges: ['renamed.md'],
        held: expect.arrayContaining([f.key.docId, foreignId]),
        projection: { conflicts: [] },
      },
    });
    expect(f.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(foreignId);
    expect(await f.disk('healthy')).toBe(healthyNext);
    expect(await LocalProjectionJournal.isSettled(f.db, healthy)).toBe(true);
    return;
  }
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    {
      outcome,
      conflicts,
      healthyDisk: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
    },
    JSON.stringify({ root: f.root, change }),
  ).toMatchObject({
    outcome: {
      kind: 'completed',
      pass: {
        namespaceChanges: [],
        conflicts: [f.key.docId],
        projection: { settled: 1, conflicts: [f.key.docId] },
      },
    },
    conflicts: expect.arrayContaining([
      expect.objectContaining({
        ours: change === 'changed content' ? outsideDraft : dividedIncoming,
        theirs: dividedOutside,
      }),
    ]),
    healthyDisk: healthyNext,
    healthySettled: true,
  });
});

test.each([
  { action: 'removed', released: true },
  { action: 'restored', released: false },
] as const)(
  'a document held for a rewritten rename destination is released when that file is $action: $released',
  async ({ action, released }) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after native rename destination publication');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(f.target, dividedOutside, { flush: true });
    const outsideDraft = 'Another app rewrote the rename destination.\n';
    let rewritten = false;
    const sync = await f.files(f.projector(), async (docId) => {
      if (docId !== f.key.docId || rewritten) return;
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(destination, outsideDraft, { flush: true });
      rewritten = true;
    });
    const hold = async () => ({
      reasons: (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason),
      publication: (await f.publication())?.phase ?? null,
      mapping:
        (await f.storage.transactCanonical(
          (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
        )) ?? null,
      draftRetained: (
        await f.db.query<{ bytes: Uint8Array }>(
          'SELECT bytes FROM recovery_version WHERE doc_id = ?',
          [f.key.docId],
        )
      ).rows.some((row) => Buffer.from(row.bytes).toString('utf8') === outsideDraft),
    });
    const heldPass = await sync.reconcile();
    expect(rewritten).toBe(true);
    expect(
      { pass: heldPass, hold: await hold() },
      JSON.stringify({ root: f.root, action }),
    ).toMatchObject({
      pass: { projection: { conflicts: [f.key.docId] } },
      hold: {
        reasons: expect.arrayContaining(['publication-destination-changed']),
        publication: 'held',
        mapping: 'note.md',
        draftRetained: true,
      },
    });

    if (action === 'removed') await rm(destination);
    else {
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(destination, dividedIncoming, { flush: true });
    }
    const pass = await sync.reconcile();

    expect({ pass, hold: await hold() }, JSON.stringify({ root: f.root, action })).toMatchObject(
      released
        ? {
            pass: { conflicts: [], namespaceChanges: [], projection: { conflicts: [] } },
            hold: { reasons: [], publication: null, mapping: 'renamed.md', draftRetained: true },
          }
        : {
            pass: { projection: { conflicts: [f.key.docId] } },
            hold: {
              reasons: expect.arrayContaining(['publication-destination-changed']),
              publication: 'held',
              mapping: 'note.md',
              draftRetained: true,
            },
          },
    );
  },
);

test.each(['in place', 'as a new file'] as const)(
  'a document held for a rewritten rename destination is released when its page text is restored there %s',
  async (restore) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after native rename destination publication');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(f.target, dividedOutside, { flush: true });
    const outsideDraft = 'Another app rewrote the rename destination.\n';
    let rewritten = false;
    const sync = await f.files(f.projector(), async (docId) => {
      if (docId !== f.key.docId || rewritten) return;
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(destination, outsideDraft, { flush: true });
      rewritten = true;
    });
    const hold = async () => ({
      reasons: (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason),
      publication: (await f.publication())?.phase ?? null,
      mapping:
        (await f.storage.transactCanonical(
          (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
        )) ?? null,
      draftRetained: (
        await f.db.query<{ bytes: Uint8Array }>(
          'SELECT bytes FROM recovery_version WHERE doc_id = ?',
          [f.key.docId],
        )
      ).rows.some((row) => Buffer.from(row.bytes).toString('utf8') === outsideDraft),
    });
    const heldPass = await sync.reconcile();
    const held = await hold();
    expect(rewritten).toBe(true);
    expect({ pass: heldPass, held }, JSON.stringify({ root: f.root, restore })).toMatchObject({
      pass: { projection: { conflicts: [f.key.docId] } },
      held: {
        reasons: expect.arrayContaining(['publication-destination-changed']),
        publication: 'held',
        mapping: 'note.md',
        draftRetained: true,
      },
    });
    await sync.reconcile();
    expect(await hold()).toEqual(held);

    const pending = (await LocalProjectionJournal.pending(f.db, f.bindingId)).filter(
      (ticket) => ticket.docId === f.key.docId,
    );
    expect(pending.map((ticket) => ticket.relPath)).toEqual(['renamed.md']);
    const [revision] = pending;
    if (revision === undefined) throw new Error('Missing pending rename');
    const pageText = await LocalProjectionJournal.readBytes(f.db, revision);
    if (restore === 'in place') {
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(destination, pageText, { flush: true });
    } else {
      const replacement = join(f.root, 'replacement.md');
      await writeFile(replacement, pageText, { flag: 'wx', flush: true });
      await rename(replacement, destination);
    }
    const pass = await sync.reconcile();

    expect(
      {
        pass,
        hold: await hold(),
        destination: await f.disk('renamed'),
        sourceRemoved: lstatSync(f.target, { throwIfNoEntry: false }) === undefined,
      },
      JSON.stringify({ root: f.root, restore }),
    ).toMatchObject({
      pass: { conflicts: [], namespaceChanges: [], projection: { conflicts: [] } },
      hold: { reasons: [], publication: null, mapping: 'renamed.md', draftRetained: true },
      destination: Buffer.from(pageText).toString('utf8'),
      sourceRemoved: true,
    });
  },
);

test.each([
  'captured earlier destination',
  'captured before current acknowledgment',
  'current acknowledged destination',
] as const)(
  'active rename intake accounts the %s independently of the later read',
  async (boundary) => {
    const healthyBase = 'Healthy document before the inventory handoff.\n';
    const healthyNext = 'Healthy document after the inventory handoff.\n';
    const f = await fixture([{ name: 'healthy.md', content: healthyBase }], dividedBase);
    await f.edit(dividedIncoming);
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const healthy = await f.edit(healthyNext, 'healthy');
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted before the inventory handoff');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(f.target, dividedOutside, { flush: true });
    const captured = 'An outside destination version present during inventory.\n';
    let wroteBeforeInventory = false;
    let wroteAfterInventory = false;
    const sync = await f.files(
      f.projector(),
      async (docId) => {
        if (docId !== f.key.docId) return;
        if (boundary !== 'current acknowledged destination')
          expect(wroteBeforeInventory).toBe(true);
        if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        await writeFile(
          destination,
          boundary === 'captured earlier destination' ? dividedIncoming : dividedOutside,
          { flush: true },
        );
        wroteAfterInventory = true;
      },
      {
        isExcluded: (path) => {
          if (
            boundary !== 'current acknowledged destination' &&
            path === 'renamed.md' &&
            !wroteBeforeInventory
          ) {
            if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
              throw new Error('Fixture writes refuse symlinks');
            writeFileSync(destination, captured, { flush: true });
            wroteBeforeInventory = true;
          }
          return false;
        },
        isDirExcluded: (path) => path === '.openknowledge',
      },
    );
    const pass = await sync.reconcile();
    expect(wroteAfterInventory).toBe(true);
    expect(await f.disk('healthy')).toBe(healthyNext);
    expect(await LocalProjectionJournal.isSettled(f.db, healthy)).toBe(true);
    const conflicts = await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).readConflicts(f.key),
    );
    if (boundary !== 'current acknowledged destination') {
      expect(
        { pass, conflicts, destination: await readFile(destination, 'utf8') },
        JSON.stringify({ root: f.root, boundary }),
      ).toMatchObject({
        pass: {
          namespaceChanges: [],
          conflicts: [f.key.docId],
          projection: { settled: 1, conflicts: [f.key.docId] },
        },
        conflicts: expect.arrayContaining([
          expect.objectContaining({ ours: captured, theirs: dividedOutside }),
          ...(boundary === 'captured earlier destination'
            ? [expect.objectContaining({ ours: dividedIncoming, theirs: dividedOutside })]
            : []),
        ]),
        destination: boundary === 'captured earlier destination' ? dividedIncoming : dividedOutside,
      });
    } else {
      expect(
        {
          pass,
          conflicts,
          destination: await readFile(destination, 'utf8'),
          sourcePresent: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
        },
        JSON.stringify({ root: f.root, boundary }),
      ).toMatchObject({
        pass: {
          accepted: 1,
          namespaceChanges: [],
          conflicts: [],
          projection: { settled: 2, conflicts: [] },
        },
        conflicts: [],
        destination: dividedOutside,
        sourcePresent: false,
      });
    }
  },
);

test('a deletion after publication survives interruption after its base settles', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  await f.db.query(`CREATE TRIGGER interrupt_absence_retirement BEFORE DELETE ON pending_op
    WHEN OLD.op_id = 'ok:publication:v1'
    BEGIN SELECT RAISE(ABORT, 'absence retirement unavailable'); END`);
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing publication seam');
  let removed = false;
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await publish(from, to);
          if (to !== f.target || removed) return;
          expect(await f.disk()).toBe(earlier);
          await unlink(f.target);
          removed = true;
        },
      })
      .drain(),
  ).rejects.toThrow('absence retirement unavailable');
  expect(removed).toBe(true);
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  await f.storage.transactCanonical((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    expect(new TextDecoder().decode(custody.readBase(f.key)?.baseBytes)).toBe(earlier);
    expect(custody.readAcknowledgedFile(f.key)).toBeNull();
    expect(custody.readMapping(f.key)?.relPath).toBe('note.md');
    expect(custody.readMapping(f.key)?.fileIdentity).toBeUndefined();
  });
  expect(await f.publication()).toMatchObject({ publicationSucceeded: true, localBytes: null });
  await f.db.query('DROP TRIGGER interrupt_absence_retirement');
  const projector = f.projector();
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
  expect(await f.publication()).toBeNull();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(await (await f.files(projector)).reconcile()).toMatchObject({
    namespaceChanges: [],
    conflicts: [],
    projection: { conflicts: [] },
  });
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
});

test('a deletion that lands just before its publication settles removes the page instead of restoring it', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing publication seam');
  let published = false;
  let removed = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    publish: async (from, to) => {
      await publish(from, to);
      if (to === f.target) published = true;
    },
    unlink: async (path) => {
      if (published && !removed) {
        expect(await f.disk()).toBe(earlier);
        await unlink(f.target);
        removed = true;
      }
      await unlink(path);
    },
  });

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(removed).toBe(true);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  expect(await f.publication()).toBeNull();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  await f.storage.transactCanonical((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    expect(new TextDecoder().decode(custody.readBase(f.key)?.baseBytes)).toBe(earlier);
    expect(custody.readAcknowledgedFile(f.key)).toBeNull();
    expect(custody.readConflicts(f.key)).toEqual([]);
    expect(custody.readMapping(f.key)?.relPath).toBe('note.md');
    expect(custody.readMapping(f.key)?.fileIdentity).toBeUndefined();
  });
  expect(await (await f.files(projector)).reconcile()).toMatchObject({
    namespaceChanges: [],
    conflicts: [],
    projection: { conflicts: [] },
  });
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
});

test.each(['before', 'after'] as const)(
  'a renamed page deleted as its rename lands, %s the materializer reads it back, keeps the rename in conflict',
  async (window) => {
    const f = await fixture();
    await f.edit(earlier);
    expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const ticket = (await LocalProjectionJournal.pending(f.db, f.bindingId))
      .filter((pending) => pending.docId === f.key.docId)
      .at(-1);
    if (ticket === undefined) throw new Error('Missing renamed publication');
    const destination = join(f.folder, ticket.relPath);
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing publication seam');
    let published = false;
    let removed = false;
    const remove = async () => {
      expect(await readFile(destination, 'utf8')).toBe(earlier);
      await unlink(destination);
      removed = true;
    };
    const projector = f.projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        await publish(from, to);
        if (to !== destination) return;
        published = true;
        if (window === 'before') await remove();
      },
      unlink: async (path) => {
        if (window === 'after' && published && !removed) await remove();
        await unlink(path);
      },
    });

    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
    expect(removed).toBe(true);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
    expect(lstatSync(destination, { throwIfNoEntry: false })).toBeUndefined();
    expect(await f.disk()).toBe(earlier);
  },
);

test('recovery retains an outside save observed before publication retirement', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const interruption = new Error('Interrupted after publishing the recovery destination');
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing publication seam');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await publish(from, to);
          if (to === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  expect(await f.disk()).toBe(earlier);
  const publication = await f.publication();
  expect(publication).not.toBeNull();
  const commitBase = CustodyStore.prototype.commitBase;
  let wroteOutside = false;
  const commit = vi.spyOn(CustodyStore.prototype, 'commitBase').mockImplementation(function (
    this: CustodyStore,
    ...args
  ) {
    const result = commitBase.apply(this, args);
    if (result && args[0].docId === f.key.docId && !wroteOutside) {
      if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      writeFileSync(f.target, latest, { flush: true });
      wroteOutside = true;
    }
    return result;
  });
  onTestFinished(() => commit.mockRestore());

  await f.projector().recoverOwnedPublications();

  expect(wroteOutside).toBe(true);
  expect(await f.disk()).toBe(latest);
  const nextOutside = 'A later outside save D.\n';
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, nextOutside, { flush: true });
  expect(await f.disk()).toBe(nextOutside);
  expect(
    (await f.db.query<{ bytes: Buffer }>('SELECT bytes FROM recovery_version')).rows.map((row) =>
      row.bytes.toString('utf8'),
    ),
  ).toContain(latest);
});

test('absence recovery retains a recreation observed before a later save', async () => {
  const f = await fixture();
  await f.edit(earlier);
  await f.db.query(`CREATE TRIGGER interrupt_absence_retirement BEFORE DELETE ON pending_op
    WHEN OLD.op_id = 'ok:publication:v1'
    BEGIN SELECT RAISE(ABORT, 'absence retirement unavailable'); END`);
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing publication seam');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await publish(from, to);
          if (to === f.target) await unlink(f.target);
        },
      })
      .drain(),
  ).rejects.toThrow('absence retirement unavailable');
  expect(await f.publication()).toMatchObject({ publicationSucceeded: true, localBytes: null });
  await f.db.query('DROP TRIGGER interrupt_absence_retirement');
  const outside = 'Outside recreation D.\n';
  const later = 'Later outside save E.\n';
  const recover = Materializer.prototype.recover;
  let recreated = false;
  const recovery = vi.spyOn(Materializer.prototype, 'recover').mockImplementation(async function (
    this: Materializer,
    key,
  ) {
    const result = await recover.call(this, key);
    if (key.docId === f.key.docId && result?.kind === 'held' && result.local === null) {
      expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
      writeFileSync(f.target, outside, { flag: 'wx', flush: true });
      recreated = true;
    }
    return result;
  });
  onTestFinished(() => recovery.mockRestore());
  const recordConflict = CustodyStore.prototype.recordConflict;
  let superseded = false;
  const conflict = vi.spyOn(CustodyStore.prototype, 'recordConflict').mockImplementation(function (
    this: CustodyStore,
    ...args
  ) {
    if (args[0].docId === f.key.docId && recreated && !superseded) {
      if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      writeFileSync(f.target, later, { flush: true });
      superseded = true;
    }
    return recordConflict.apply(this, args);
  });
  onTestFinished(() => conflict.mockRestore());

  expect(await f.projector().recoverOwnedPublications()).toMatchObject({
    conflicts: [f.key.docId],
  });
  expect(recreated).toBe(true);
  expect(superseded).toBe(true);
  expect(await f.disk()).toBe(later);
  expect(
    (await f.db.query<{ bytes: Buffer }>('SELECT bytes FROM recovery_version')).rows.map((row) =>
      row.bytes.toString('utf8'),
    ),
  ).toContain(outside);
});

test.runIf(probeCaseInsensitiveTmp())(
  'a case-only rename whose file rename fails on a case-insensitive disk leaves the file in place, reports the page as not written, and publishes it once renaming works',
  async () => {
    const f = await fixture();
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('Note.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const renamed = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
    if (!renamed) throw new Error('Missing pending rename');
    const busy = Object.assign(new Error('Resource busy or locked'), { code: 'EBUSY' });
    const respelled = join(f.folder, 'Note.md');
    const reasons = async () =>
      (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason);
    const pages = async () => (await readdir(f.folder)).filter((name) => name.endsWith('.md'));

    const held = await f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          if (from === f.target && to === respelled) throw busy;
          await daemonFsAdapter.rename(from, to);
        },
      })
      .drain();

    expect(held.failedPublications).toEqual([
      { docId: f.key.docId, relPath: 'Note.md', code: 'EBUSY', message: 'Resource busy or locked' },
    ]);

    expect(await pages()).toEqual(['note.md']);
    expect(await f.disk()).toBe(base);
    expect(await reasons()).toEqual([]);
    expect(await f.publication()).toBeNull();
    expect(await LocalProjectionJournal.isSettled(f.db, renamed)).toBe(false);

    const edited = await f.edit(latest);
    expect((await f.projector().drain()).conflicts).toEqual([]);

    expect(await pages()).toEqual(['Note.md']);
    expect(await readFile(respelled, 'utf8')).toBe(latest);
    expect(await reasons()).toEqual([]);
    expect(await LocalProjectionJournal.isSettled(f.db, edited)).toBe(true);
  },
);

test('a page whose interrupted publication cannot be finished waits while another page publishes, and finishes once its file can be written', async () => {
  const f = await fixture([{ name: 'healthy.md', content: base }]);
  const ticket = await f.edit(earlier);
  const interruption = new Error('Interrupted after retaining the original file');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const healthy = await f.edit(latest, 'healthy');

  const held = await f
    .projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        if (to === f.target) throw busyFile();
        await daemonFsAdapter.publish?.(from, to);
      },
    })
    .drain();

  expect({
    failed: held.failedPublications?.map(({ relPath, code }) => ({ relPath, code })),
    healthy: await f.disk('healthy'),
    healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
    pageSettled: await LocalProjectionJournal.isSettled(f.db, ticket),
  }).toEqual({
    failed: [{ relPath: 'note.md', code: 'EBUSY' }],
    healthy: latest,
    healthySettled: true,
    pageSettled: false,
  });

  expect(await f.projector().drain()).toMatchObject({ conflicts: [] });
  expect(await f.disk()).toBe(earlier);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
});

test.each([
  { code: 'EACCES', message: 'EACCES: permission denied' },
  { code: 'EPERM', message: 'EPERM: operation not permitted' },
  { code: 'ENOENT', message: 'ENOENT: no such file or directory' },
])(
  'a page whose interrupted publication cannot be finished with $code names its file and the error to a write and to withFilesSettled, and lands once the error clears',
  async ({ code, message }) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    const interruption = new Error('Interrupted after retaining the original file');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            if (from === f.target) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    let failing = true;
    const sync = await f.files(
      f.projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          if (failing)
            throw Object.assign(new Error(`${message}, rename '${from}' -> '${to}'`), {
              code,
              syscall: 'rename',
            });
          await daemonFsAdapter.publish?.(from, to);
        },
      }),
    );

    expect(
      await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 10_000,
      }),
    ).toEqual({
      saved: false,
      reason: 'write-error',
      heldPath: 'note.md',
      heldKind: 'file',
      cause: `OpenKnowledge could not write note.md (${message}) and tries again on every pass; clearing that error, for example by closing an app that holds the file open, releases the page`,
    });
    expect(
      await sync.withFilesSettled(async () => 'ran').catch((error: Error) => error.message),
    ).toBe(
      `Local files have unresolved changes (files and folders OpenKnowledge could not write, retried on every pass: note.md (${message}))`,
    );

    failing = false;
    expect(
      await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 10_000,
      }),
    ).toEqual({
      saved: true,
    });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a page whose folder cannot be searched fails for the pass while another page saves, and saves once the folder can be searched again',
  async () => {
    const f = await fixture([
      { name: 'locked/page.md', content: base },
      { name: 'healthy.md', content: base },
    ]);
    const page = await f.edit(earlier, 'page');
    const healthy = await f.edit(latest, 'healthy');
    const locked = join(f.folder, 'locked');
    await chmod(locked, 0o000);
    onTestFinished(() => chmod(locked, 0o755));

    const pass = await f.projector().drain();
    await chmod(locked, 0o755);

    expect({
      failed: pass.failedPublications?.map(({ relPath, code }) => ({ relPath, code })),
      healthy: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
      pageSettled: await LocalProjectionJournal.isSettled(f.db, page),
    }).toEqual({
      failed: [{ relPath: 'locked/page.md', code: 'EACCES' }],
      healthy: latest,
      healthySettled: true,
      pageSettled: false,
    });

    expect(await f.projector().drain()).toMatchObject({ conflicts: [] });
    expect(await f.disk('locked/page')).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, page)).toBe(true);
  },
);

test.each(['folder', 'symlink'] as const)(
  'a page renamed onto a name a %s holds and renamed on before the next pass lands at its new name, leaving the first name as it was',
  async (entry) => {
    const f = await fixture();
    const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
    const held = join(f.folder, 'renamed.md');
    const elsewhere = join(f.root, 'elsewhere.md');
    if (entry === 'folder') {
      await mkdir(held);
      await writeFile(join(held, 'inner.md'), latest);
    } else await symlink(elsewhere, held);
    for (const [from, to] of [
      [storedDocumentPath('note.md'), storedDocumentPath('renamed.md')],
      [storedDocumentPath('renamed.md'), storedDocumentPath('free.md')],
    ])
      expect(
        await f.storage.docRegistry.rename({ scope: 'doc', from, to, attribution }),
      ).toMatchObject({ ok: true });

    const pass = await f.projector().drain();

    expect({
      pass,
      moved: await f.disk('free'),
      oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
      held:
        entry === 'folder' ? await readFile(join(held, 'inner.md'), 'utf8') : await readlink(held),
      next: await f.projector().drain(),
    }).toEqual({
      pass: { settled: 1, conflicts: [] },
      moved: base,
      oldFile: false,
      held: entry === 'folder' ? latest : elsewhere,
      next: { settled: 0, conflicts: [] },
    });
  },
);

const busyFile = () =>
  Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', syscall: 'rename' });

function projectorFailingAt(
  f: Awaited<ReturnType<typeof fixture>>,
  failsAt: (target: string) => boolean,
  during: () => Promise<void> | void = () => undefined,
  gitFence?: { unchanged(): boolean },
) {
  return new LocalProjector({
    fsAdapter: {
      ...daemonFsAdapter,
      exchange: {
        supports: async (target, purpose) => purpose === 'publish' && failsAt(target),
        swap: async () => {
          await during();
          throw busyFile();
        },
      },
    },
    db: f.db,
    folder: f.folder,
    bindingId: f.bindingId,
    transactCanonical: f.storage.transactCanonical,
    onPublished: async () => undefined,
    ...(gitFence === undefined ? {} : { gitFence }),
  });
}

test('a page whose next revision is at a new name waits behind its revision that cannot be written', async () => {
  const f = await fixture();
  const first = await f.edit(earlier);
  await f.storage.transactCanonical((tx) => {
    tx.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', f.key.docId]);
  });
  const renamed = await f.edit(latest);
  const newTarget = join(f.folder, 'renamed.md');

  const held = await projectorFailingAt(f, (to) => to === f.target).drain();

  expect({
    failed: held.failedPublications?.map(({ relPath, code }) => ({ relPath, code })),
    original: await f.disk(),
    renamedPresent: lstatSync(newTarget, { throwIfNoEntry: false }) !== undefined,
    firstSettled: await LocalProjectionJournal.isSettled(f.db, first),
    renamedSettled: await LocalProjectionJournal.isSettled(f.db, renamed),
  }).toEqual({
    failed: [{ relPath: 'note.md', code: 'EBUSY' }],
    original: base,
    renamedPresent: false,
    firstSettled: false,
    renamedSettled: false,
  });

  expect(await f.projector().drain()).toMatchObject({ conflicts: [] });
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(await f.disk('renamed')).toBe(latest);
  expect(await LocalProjectionJournal.isSettled(f.db, renamed)).toBe(true);
});

test('a file failure while the brain folder is replaced stops the pass instead of holding the page', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const retainedRoot = join(f.root, 'retained-content');

  await expect(
    projectorFailingAt(
      f,
      () => true,
      async () => {
        await rename(f.folder, retainedRoot);
        await mkdir(f.folder);
      },
    ).drain(),
  ).rejects.toMatchObject({ name: 'BrainFolderGoneError', reason: 'replaced' });
  expect(await readFile(join(retainedRoot, 'note.md'), 'utf8')).toBe(base);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

test('a file failure while Git changes the brain stops the pass as fenced instead of holding the page', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  let transition = false;

  const pass = await projectorFailingAt(
    f,
    () => true,
    () => {
      transition = true;
    },
    { unchanged: () => !transition },
  ).drain();

  expect(pass).toEqual({ settled: 0, conflicts: [], fenced: true });
  expect(await f.disk()).toBe(base);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

test('a file failure while the binding is paused stops the pass instead of holding the page', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const pause = () =>
    f.db.query("UPDATE local_projection_bindings SET state = 'paused' WHERE binding_id = ?", [
      f.bindingId,
    ]);

  await expect(
    new LocalProjector({
      fsAdapter: {
        ...daemonFsAdapter,
        publish: async () => {
          await pause();
          throw busyFile();
        },
      },
      db: f.db,
      folder: f.folder,
      bindingId: f.bindingId,
      transactCanonical: f.storage.transactCanonical,
      onPublished: async () => undefined,
    }).drain(),
  ).rejects.toThrow('Local project binding is not active');
  await f.db.query("UPDATE local_projection_bindings SET state = 'active' WHERE binding_id = ?", [
    f.bindingId,
  ]);
  expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
  expect(await f.disk()).toBe(earlier);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
});

test('a full disk while a page is written stops the pass instead of holding the page', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });

  await expect(
    new LocalProjector({
      fsAdapter: {
        ...daemonFsAdapter,
        publish: async () => {
          throw full;
        },
      },
      db: f.db,
      folder: f.folder,
      bindingId: f.bindingId,
      transactCanonical: f.storage.transactCanonical,
      onPublished: async () => undefined,
    }).drain(),
  ).rejects.toBe(full);
  expect(await f.disk()).toBe(base);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

function projectorPublishingWith(
  f: Awaited<ReturnType<typeof fixture>>,
  failure: () => unknown,
  logger?: ConstructorParameters<typeof LocalProjector>[0]['logger'],
) {
  return new LocalProjector({
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        const error = failure();
        if (error !== undefined) throw error;
        await daemonFsAdapter.publish?.(from, to);
      },
    },
    logger,
    db: f.db,
    folder: f.folder,
    bindingId: f.bindingId,
    transactCanonical: f.storage.transactCanonical,
    onPublished: async () => undefined,
  });
}

test.each([
  {
    name: 'a read-only volume',
    error: Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }),
  },
  {
    name: 'an exhausted disk quota',
    error: Object.assign(new Error('EDQUOT: disk quota exceeded'), { code: 'EDQUOT' }),
  },
  {
    name: 'too many open files in the process',
    error: Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }),
  },
  {
    name: 'too many open files in the system',
    error: Object.assign(new Error('ENFILE: file table overflow'), { code: 'ENFILE' }),
  },
  {
    name: 'a full disk reported by the native publish step',
    error: Object.assign(
      new Error(
        process.platform === 'win32'
          ? 'There is not enough space on the disk. (os error 112)'
          : 'No space left on device (os error 28)',
      ),
      { code: 'GenericFailure' },
    ),
  },
  {
    name: 'a native publish error that is not an operating system error',
    error: Object.assign(new Error('Publication must stay in one directory'), {
      code: 'GenericFailure',
    }),
  },
])(
  '$name while a page is written stops the pass instead of holding the page',
  async ({ error }) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);

    await expect(projectorPublishingWith(f, () => error).drain()).rejects.toBe(error);
    expect(await f.disk()).toBe(base);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
  },
);

test.each([
  {
    code: 'EISDIR',
    message: 'EISDIR: illegal operation on a directory',
    change: 'a folder is at that path; moving or renaming that folder releases the page',
    short: 'a folder is at that path',
  },
  {
    code: 'ENOTDIR',
    message: 'ENOTDIR: not a directory',
    change:
      'a file is where a folder in that path should be; moving or renaming that file releases the page',
    short: 'a file is where a folder in that path should be',
  },
  {
    code: 'ELOOP',
    message: 'ELOOP: too many symbolic links encountered',
    change:
      'a symbolic link in that path leads back to itself; replacing that link releases the page',
    short: 'a symbolic link in that path leads back to itself',
  },
])(
  'a page that cannot be written for $code is held until its path changes on disk, without a promise that a later pass clears it',
  async ({ code, message, change, short }) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    let failing = true;
    const sync = await f.files(
      projectorPublishingWith(f, () =>
        failing
          ? Object.assign(new Error(`${message}, rename 'stage' -> 'note.md'`), {
              code,
              syscall: 'rename',
            })
          : undefined,
      ),
    );

    expect(
      await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 10_000,
      }),
    ).toEqual({
      saved: false,
      reason: 'path-held',
      hazard: 'publication-failed',
      heldPath: 'note.md',
      heldKind: 'file',
      cause: `OpenKnowledge cannot write note.md (${message}) until it changes on disk: ${change}`,
    });
    expect(
      await sync.withFilesSettled(async () => 'ran').catch((error: Error) => error.message),
    ).toBe(
      `Local files have unresolved changes (files and folders OpenKnowledge cannot write until they change on disk: note.md (${message}; ${short}))`,
    );

    failing = false;
    expect(
      await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 10_000,
      }),
    ).toEqual({
      saved: true,
    });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  },
);

test('a page that stays busy warns once across passes, and again only after it was written in between', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const warn = vi.fn();
  let busy = true;
  const projector = projectorPublishingWith(f, () => (busy ? busyFile() : undefined), { warn });
  const failureWarnings = () =>
    warn.mock.calls.filter(([, message]) =>
      String(message).startsWith('a change could not be written to disk'),
    ).length;

  for (let pass = 0; pass < 3; pass++)
    expect((await projector.drain()).failedPublications).toEqual([
      expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
    ]);
  expect(failureWarnings()).toBe(1);

  busy = false;
  expect(await projector.drain()).toMatchObject({ settled: 1, conflicts: [] });
  await f.edit(latest);
  busy = true;
  await projector.drain();
  expect(failureWarnings()).toBe(2);
});

test.each(['edit', 'rename'] as const)(
  'an own %s settles when moving the page into place gives it a new file identity',
  async (operation) => {
    const f = await fixture();
    await f.edit(earlier);
    let destination = f.target;
    if (operation === 'rename') {
      expect(await f.projector().drain()).toMatchObject({ settled: 1, conflicts: [] });
      expect(
        await f.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath('note.md'),
          to: storedDocumentPath('renamed.md'),
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        }),
      ).toMatchObject({ ok: true });
      destination = join(f.folder, 'renamed.md');
    }
    const renumbered: string[] = [];
    const projector = f.projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to !== destination) return;
        const moved = lstatSync(to, { bigint: true });
        const fresh = `${to}.renumbered`;
        writeFileSync(fresh, await readFile(to), { flag: 'wx' });
        await rename(fresh, to);
        const landed = lstatSync(to, { bigint: true });
        if (landed.ino !== moved.ino) renumbered.push(to);
      },
    });

    expect(await projector.drain()).toMatchObject({ settled: 1, conflicts: [] });
    expect(renumbered).toEqual([destination]);
    expect(await readFile(destination, 'utf8')).toBe(earlier);
    expect(lstatSync(f.target, { throwIfNoEntry: false }) !== undefined).toBe(operation === 'edit');
    expect(await f.publication()).toBeNull();
    expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
    expect((await readdir(f.folder)).filter((name) => name.includes('.publication-'))).toEqual([]);
  },
);
