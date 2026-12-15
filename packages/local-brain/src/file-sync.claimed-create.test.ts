import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { LocalFileSync } from './file-sync.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface CatalogChange {
  readonly renamedDocs?: { from: DocumentPath; to: DocumentPath }[];
  readonly deletedDocs?: DocumentPath[];
}

interface PassHooks {
  readonly holdPublication?: (relPath: string) => boolean;
  readonly onFolderCheck?: (folder: string, check: number, content: string) => void;
  readonly onAdmission?: (
    relPath: string,
    change: (catalog: CatalogChange) => Promise<void>,
    edit: (path: DocumentPath, text: string) => Promise<void>,
  ) => Promise<void>;
}

async function folderSync(files: Readonly<Record<string, string>>, hooks: PassHooks = {}) {
  forgetNativeSubscriptions();
  onTestFinished(installWatcherClock(createManualClock()));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-claimed-create-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const content = join(root, 'content');
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(content, file)), { recursive: true });
    await writeFile(join(content, file), text);
  }
  const runtime = await openLocalBrainRuntime({
    folder: content,
    projectDir: content,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  await runtime.files.close();
  const { storage } = runtime;
  const change = (catalog: CatalogChange): Promise<void> =>
    storage.docRegistry.runExecCommit(
      async (plan) => {
        if (!plan.ok) throw new Error(`Catalog change refused: ${plan.reason}`);
        await storage.transactCanonical((tx) => plan.sql(tx as never));
        plan.settle();
      },
      {
        origin: 'exec',
        deletedDocs: catalog.deletedDocs ?? [],
        deletedFolders: [],
        renamedDocs: catalog.renamedDocs ?? [],
        renamedFolders: [],
        createdFolders: [],
        createdDocs: [],
        createdAssets: [],
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      },
    );
  const edit = (name: DocumentPath, text: string): Promise<void> => {
    const docId = storage.docRegistry.idForPath(name);
    if (docId === undefined) throw new Error(`Missing document ${name}`);
    return storage.transactCanonical((tx) => {
      const row = tx.query<{ current_epoch: string; brain_id: string; update_bytes: Uint8Array }>(
        'SELECT d.current_epoch, d.brain_id, r.update_bytes FROM docs d JOIN replica r ON r.doc_id = d.doc_id WHERE d.doc_id = ?',
        [docId],
      ).rows[0];
      if (!row) throw new Error(`Missing replica for ${name}`);
      appendLogUpdate(tx, {
        docId,
        epoch: row.current_epoch,
        bytes: stageFileContent(row.update_bytes, text),
        principal: 'user',
        session: 'editor',
        brainId: row.brain_id,
        actorTimestamp: Date.now(),
      });
    });
  };
  const base = runtime.project.intakeFilter;
  const checks = new Map<string, number>();
  const filter = Object.create(base, {
    isDirExcluded: {
      value: (relPath: string) => {
        const check = (checks.get(relPath) ?? 0) + 1;
        checks.set(relPath, check);
        hooks.onFolderCheck?.(relPath, check, content);
        return base.isDirExcluded(relPath);
      },
    },
    createWalkSnapshot: { value: () => filter },
  });
  const projector = new LocalProjector({
    db: runtime.project.db,
    bindingId: runtime.project.bindingId,
    folder: content,
    transactCanonical: storage.transactCanonical,
    ...(hooks.holdPublication === undefined ? {} : { holdPublication: hooks.holdPublication }),
  });
  let drains = 0;
  const created: DocumentPath[] = [];
  const sync = new LocalFileSync({
    db: runtime.project.db,
    storage,
    root: await identifyRoot(content),
    filter,
    bindingId: runtime.project.bindingId,
    projector: {
      drain: (options) => {
        drains++;
        return projector.drain(options);
      },
      recoverOwnedPublications: (options) => projector.recoverOwnedPublications(options),
      admitPublicationDestination: async (file, owner) => {
        await hooks.onAdmission?.(file.relPath, change, edit);
        return projector.admitPublicationDestination(file, owner);
      },
      close: () => projector.close(),
      heldMove: (revision) => projector.heldMove(revision),
    },
    publishResident: async () => undefined,
    invalidateResident: async () => undefined,
    onNamespaceChange: (event) => {
      if (event.kind === 'created') created.push(event.path);
    },
  });
  cleanups.push(() => sync.close());
  return {
    sync,
    change,
    content,
    created,
    drains: () => drains,
    registry: storage.docRegistry,
  };
}

test('a file the pass read before the store moved a page onto its path and deleted it does not become a page', async () => {
  let deleted = false;
  const f = await folderSync(
    { 'f/old.md': '# Old\n' },
    {
      onFolderCheck: (folder, check, content) => {
        if (folder !== 'f' || check !== 1) return;
        writeFileSync(join(content, 'f', 'new.md'), '# Old\n');
        rmSync(join(content, 'f', 'old.md'));
      },
      onAdmission: async (relPath, change) => {
        if (relPath !== 'f/new.md' || deleted) return;
        deleted = true;
        await change({ deletedDocs: [storedDocumentPath('f/new.md')] });
      },
    },
  );
  await f.change({
    renamedDocs: [{ from: storedDocumentPath('f/old.md'), to: storedDocumentPath('f/new.md') }],
  });

  const pass = await f.sync.reconcile();

  expect(deleted).toBe(true);
  expect(pass.claimed).toEqual([{ relPath: 'f/new.md', guard: 'path-changed' }]);
  expect(pass.accepted).toBe(0);
  expect(pass.namespaceChanges).not.toContain('f/new.md');
  expect(f.created).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('f/new.md'))).toBeUndefined();
  expect(f.registry.idForPath(storedDocumentPath('f/old.md'))).toBeUndefined();
});

test('a deleted page whose own file moved before its removal was written does not come back as a page', async () => {
  const f = await folderSync({ 'f/old.md': '# Old\n' });
  await f.change({
    renamedDocs: [{ from: storedDocumentPath('f/old.md'), to: storedDocumentPath('f/new.md') }],
  });
  renameSync(join(f.content, 'f', 'old.md'), join(f.content, 'f', 'new.md'));
  await f.change({ deletedDocs: [storedDocumentPath('f/new.md')] });

  const pass = await f.sync.reconcile();

  expect(pass.claimed).toEqual([{ relPath: 'f/new.md', guard: 'deleted-page-file' }]);
  expect(pass.accepted).toBe(0);
  expect(pass.namespaceChanges).toEqual([]);
  expect(f.created).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('f/new.md'))).toBeUndefined();

  const next = await f.sync.reconcile();

  expect(next.claimed).toBeUndefined();
  expect(next.accepted).toBe(0);
  expect(f.created).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('f/new.md'))).toBeUndefined();
  expect(existsSync(join(f.content, 'f', 'new.md'))).toBe(false);
});

test('a file the pass read before the store moved its page again does not become a second page', async () => {
  let moved = false;
  const f = await folderSync(
    { 'f/a.md': '# A\n' },
    {
      onAdmission: async (relPath, change) => {
        if (relPath !== 'f/b.md' || moved) return;
        moved = true;
        await change({
          renamedDocs: [{ from: storedDocumentPath('f/b.md'), to: storedDocumentPath('f/c.md') }],
        });
      },
    },
  );
  const page = f.registry.idForPath(storedDocumentPath('f/a.md'));
  await f.change({
    renamedDocs: [{ from: storedDocumentPath('f/a.md'), to: storedDocumentPath('f/b.md') }],
  });
  renameSync(join(f.content, 'f', 'a.md'), join(f.content, 'f', 'b.md'));

  const pass = await f.sync.reconcile();

  expect(moved).toBe(true);
  expect(pass.claimed).toEqual([{ relPath: 'f/b.md', guard: 'moved-page-file' }]);
  expect(pass.accepted).toBe(0);
  expect(pass.namespaceChanges).toEqual([]);
  expect(f.created).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('f/b.md'))).toBeUndefined();
  expect(f.registry.idForPath(storedDocumentPath('f/c.md'))).toBe(page);

  const next = await f.sync.reconcile();

  expect(next.claimed).toBeUndefined();
  expect(f.created).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('f/b.md'))).toBeUndefined();
  expect(f.registry.idForPath(storedDocumentPath('f/c.md'))).toBe(page);
  expect(existsSync(join(f.content, 'f', 'b.md'))).toBe(false);
  expect(existsSync(join(f.content, 'f', 'c.md'))).toBe(true);
});

test('a file the pass read before the store moved its page again, while the page waits on a hold at its recorded file, ends as that page once the hold clears and leaves no second page', async () => {
  let moved = false;
  let holding = true;
  const f = await folderSync(
    { 'f/a.md': '# A\n' },
    {
      holdPublication: (relPath) => holding && relPath === 'f/a.md',
      onAdmission: async (relPath, change) => {
        if (relPath !== 'f/b.md' || moved) return;
        moved = true;
        await change({
          renamedDocs: [{ from: storedDocumentPath('f/b.md'), to: storedDocumentPath('f/c.md') }],
        });
      },
    },
  );
  const page = f.registry.idForPath(storedDocumentPath('f/a.md'));
  await f.change({
    renamedDocs: [{ from: storedDocumentPath('f/a.md'), to: storedDocumentPath('f/b.md') }],
  });
  renameSync(join(f.content, 'f', 'a.md'), join(f.content, 'f', 'b.md'));

  const held = await f.sync.reconcile();
  holding = false;
  const released = await f.sync.reconcile();
  const next = await f.sync.reconcile();

  expect({
    moved,
    claimed: held.claimed,
    conflicts: [...held.conflicts, ...released.conflicts, ...next.conflicts],
    b: f.registry.idForPath(storedDocumentPath('f/b.md')),
    c: f.registry.idForPath(storedDocumentPath('f/c.md')),
    files: readdirSync(join(f.content, 'f')).sort(),
    text: readFileSync(join(f.content, 'f', 'c.md'), 'utf8'),
  }).toEqual({
    moved: true,
    claimed: [{ relPath: 'f/b.md', guard: 'moved-page-file' }],
    conflicts: [],
    b: undefined,
    c: page,
    files: ['c.md'],
    text: '# A\n',
  });
});

test('a content edit during the wait leaves the file of a page renamed elsewhere on disk to become its own page', async () => {
  let edited = false;
  const f = await folderSync(
    { 'f/a.md': '# A\n' },
    {
      onAdmission: async (relPath, _change, edit) => {
        if (relPath !== 'f/moved.md' || edited) return;
        edited = true;
        await edit(storedDocumentPath('f/renamed.md'), '# A edited in the app\n');
      },
    },
  );
  const page = f.registry.idForPath(storedDocumentPath('f/a.md'));
  await f.change({
    renamedDocs: [{ from: storedDocumentPath('f/a.md'), to: storedDocumentPath('f/renamed.md') }],
  });
  renameSync(join(f.content, 'f', 'a.md'), join(f.content, 'f', 'moved.md'));

  const pass = await f.sync.reconcile();

  expect(edited).toBe(true);
  expect(pass.claimed).toBeUndefined();
  expect(f.created).toEqual(['f/moved.md']);
  expect(f.registry.idForPath(storedDocumentPath('f/renamed.md'))).toBe(page);
  const moved = f.registry.idForPath(storedDocumentPath('f/moved.md'));
  expect(moved).toBeDefined();
  expect(moved).not.toBe(page);
});

test('a claimed file waits for the next trigger instead of starting another pass', async () => {
  let armed = false;
  let deleted = false;
  const f = await folderSync(
    { 'f/old.md': '# Old\n' },
    {
      onFolderCheck: (folder, _check, content) => {
        if (!armed || folder !== 'f') return;
        armed = false;
        writeFileSync(join(content, 'f', 'new.md'), '# Old\n');
        rmSync(join(content, 'f', 'old.md'));
      },
      onAdmission: async (relPath, change) => {
        if (relPath !== 'f/new.md' || deleted) return;
        deleted = true;
        await change({ deletedDocs: [storedDocumentPath('f/new.md')] });
      },
    },
  );
  await f.sync.start(() => undefined, { safetyFloorMs: 600_000 });
  await f.change({
    renamedDocs: [{ from: storedDocumentPath('f/old.md'), to: storedDocumentPath('f/new.md') }],
  });
  armed = true;

  const pass = await f.sync.reconcile();
  const drains = f.drains();
  await f.sync.reconcile();

  expect(pass.claimed).toEqual([{ relPath: 'f/new.md', guard: 'path-changed' }]);
  expect(f.drains()).toBe(drains + 1);
});

test('a file written at the path of a page deleted before the pass becomes a page', async () => {
  const f = await folderSync({ 'f/new.md': '# First\n' });
  const first = f.registry.idForPath(storedDocumentPath('f/new.md'));
  await f.change({ deletedDocs: [storedDocumentPath('f/new.md')] });
  await f.sync.reconcile();
  expect(existsSync(join(f.content, 'f', 'new.md'))).toBe(false);

  writeFileSync(join(f.content, 'f', 'new.md'), '# Again\n');
  const pass = await f.sync.reconcile();

  const again = f.registry.idForPath(storedDocumentPath('f/new.md'));
  expect(again).toBeDefined();
  expect(again).not.toBe(first);
  expect(pass.claimed).toBeUndefined();
  expect(pass.accepted).toBe(1);
  expect(f.created).toEqual(['f/new.md']);
});

test('a file written with the old bytes at the path of a page renamed and deleted before the pass stays a page', async () => {
  const f = await folderSync({ 'f/a.md': '# A\n' });
  const first = f.registry.idForPath(storedDocumentPath('f/a.md'));
  await f.change({
    renamedDocs: [{ from: storedDocumentPath('f/a.md'), to: storedDocumentPath('f/b.md') }],
  });
  await f.change({ deletedDocs: [storedDocumentPath('f/b.md')] });
  writeFileSync(join(f.content, 'f', 'b.md'), '# A\n');

  await f.sync.reconcile();
  await f.sync.reconcile();

  const kept = f.registry.idForPath(storedDocumentPath('f/b.md'));
  expect(kept).toBeDefined();
  expect(kept).not.toBe(first);
  expect(f.created).toEqual(['f/b.md']);
  expect(f.registry.idForPath(storedDocumentPath('f/a.md'))).toBeUndefined();
  expect(readFileSync(join(f.content, 'f', 'b.md'), 'utf8')).toBe('# A\n');
  expect(existsSync(join(f.content, 'f', 'a.md'))).toBe(false);
});
