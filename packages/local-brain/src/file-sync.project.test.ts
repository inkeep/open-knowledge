import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { publicationArtifactPath } from '@inkeep/openknowledge-daemon';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import type { LocalFileSyncPass } from './file-sync.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const warnings = vi.hoisted((): unknown[] => []);

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    getLogger: (name: string) => {
      const logger = server.getLogger(name);
      if (name !== 'local-file-sync') return logger;
      return Object.assign(Object.create(logger), {
        warn: (data: unknown) => {
          warnings.push(data);
        },
      });
    },
  };
});

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const attribution = { actor: 'user', session: 'editor', summary: undefined };

const SETTLED_LONG_AGO_MS = 3_600_000;

async function openFolder(files: Readonly<Record<string, string | Uint8Array>>) {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-project-commits-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  for (const [relPath, content] of Object.entries(files))
    await writeFile(join(folder, relPath), content);
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: Date.now() + SETTLED_LONG_AGO_MS,
  });
  const restoreClock = installWatcherClock(createManualClock());
  const passes: LocalFileSyncPass[] = [];
  const errors: unknown[] = [];
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => errors.push(error),
    onFileSyncPass: (pass) => {
      passes.push(pass);
    },
  });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await runtime.close();
    } finally {
      vi.restoreAllMocks();
      restoreClock();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  };
  onTestFinished(close);
  return {
    folder,
    runtime,
    passes,
    errors,
    close,
    read: (relPath: string) => readFile(join(folder, relPath), 'utf8'),
    deliver: (
      ...events: ReadonlyArray<readonly [type: 'create' | 'update' | 'delete', relPath: string]>
    ) =>
      nativeSubscriptionOn(folder).deliver(
        events.map(([type, relPath]) => ({ path: join(folder, relPath), type })),
      ),
    head: (name: DocumentPath) => runtime.storage.collaborationPersistence.readStoredHead(name),
    create: (name: DocumentPath, content: string) =>
      runtime.storage.docRegistry.createSeeded(
        name,
        attribution,
        stageFileContent(undefined, content),
      ),
    async writeThroughApp(documentName: DocumentPath, content: string): Promise<void> {
      const document = new Y.Doc();
      type LoadPayload = Parameters<
        NonNullable<typeof runtime.storage.collaborationPersistence.extension.onLoadDocument>
      >[0];
      await runtime.storage.collaborationPersistence.extension.onLoadDocument?.({
        document,
        documentName,
      } as unknown as LoadPayload);
      try {
        await runtime.storage.collaborationPersistence.captureAgentWrite?.({
          document,
          origin: { source: 'agent', agentId: 'project-commits' },
          documentName,
          attribution: { actor: 'agent-project-commits', session: 'test', summary: undefined },
          mutate: (doc) => {
            const text = doc.getText('source');
            text.delete(0, text.length);
            text.insert(0, content);
          },
        });
      } finally {
        document.destroy();
      }
    },
  };
}

type Folder = Awaited<ReturnType<typeof openFolder>>;

async function endState(f: Folder, pass: LocalFileSyncPass, relPaths: readonly string[]) {
  const db = f.runtime.project.db;
  const files: Record<string, string | null> = {};
  for (const relPath of relPaths)
    files[relPath] = await readFile(join(f.folder, relPath), 'utf8').catch(() => null);
  return {
    files,
    namespaceChanges: pass.namespaceChanges,
    heldDocuments: pass.held?.length ?? 0,
    conflicts: (
      await db.query<{ reason: string }>(
        'SELECT reason FROM conflict_record WHERE resolved_at IS NULL ORDER BY reason',
      )
    ).rows,
    recoveryCopies: (
      await db.query<{ rel_path: string; reason: string }>(
        'SELECT rel_path, reason FROM recovery_version ORDER BY rel_path, reason',
      )
    ).rows,
    errors: f.errors,
  };
}

async function sameEndThroughProjectionAndFullPass(
  scenario: (f: Folder) => Promise<void>,
  files: Readonly<Record<string, string>>,
  relPaths: readonly string[],
) {
  const ends = [];
  for (const settle of ['full pass', 'projection'] as const) {
    const f = await openFolder(files);
    await scenario(f);
    const pass =
      settle === 'projection' ? await f.runtime.files.project() : await f.runtime.files.reconcile();
    ends.push(await endState(f, pass, relPaths));
    await f.close();
  }
  return ends;
}

test('a page created in the app is on disk when its projection returns, without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;

  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });
  const pass = await f.runtime.files.project();

  expect(await f.read('new.md')).toBe('# Typed in the app\n');
  expect(pass).toMatchObject({ conflicts: [], namespaceChanges: [] });
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('an outside edit no watcher event has reported yet ends where a full pass ends when the app writes the same page', async () => {
  const [fullPass, projection] = await sameEndThroughProjectionAndFullPass(
    async (f) => {
      await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');
      await f.writeThroughApp(storedDocumentPath('note.md'), '# Note\n\nTyped in the app.\n');
    },
    { 'note.md': '# Note\n' },
    ['note.md'],
  );

  expect(fullPass?.files['note.md']).toContain('Edited outside.');
  expect(projection).toEqual(fullPass);
});

test('an outside file no watcher event has reported yet ends where a full pass ends when the app creates a page at its path', async () => {
  const [fullPass, projection] = await sameEndThroughProjectionAndFullPass(
    async (f) => {
      await writeFile(join(f.folder, 'new.md'), '# Created outside\n');
      expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
        ok: true,
      });
    },
    { 'note.md': '# Note\n' },
    ['new.md'],
  );

  expect(fullPass).toMatchObject({
    files: { 'new.md': '# Created outside\n' },
    namespaceChanges: ['new.md'],
  });
  expect(projection).toEqual(fullPass);
});

const STAGED_PUBLICATION = publicationArtifactPath(
  'new.md',
  { id: '0f8b6a52-3c1d-4e2f-9a7b-5d6c4e3f2a1b', shortArtifactNames: true },
  'stage',
);

test("the watcher's report of the host's own page write queues no full file sync pass", async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });
  await f.runtime.files.project();
  const passesAfterCreate = f.passes.length;

  await f.deliver(
    ['create', STAGED_PUBLICATION],
    ['delete', STAGED_PUBLICATION],
    ['create', 'new.md'],
  );
  await f.runtime.files.project();

  expect(f.passes).toHaveLength(passesAfterCreate);
  expect(await f.read('new.md')).toBe('# Typed in the app\n');
  expect(f.errors).toEqual([]);
});

test("one watcher report mixing the host's own write with an outside edit runs the full pass that takes the edit in", async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });
  await f.runtime.files.project();
  const passesAfterCreate = f.passes.length;
  await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');

  await f.deliver(['create', 'new.md'], ['update', 'note.md']);
  await f.runtime.files.project();

  expect(f.passes.length).toBeGreaterThan(passesAfterCreate);
  expect(await f.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Note\n\nEdited outside.\n',
  });
  expect(f.errors).toEqual([]);
});

test('an app edit with no request behind it reaches disk without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;

  await f.writeThroughApp(storedDocumentPath('note.md'), '# Note\n\nTyped in the app.\n');

  await expect
    .poll(() => f.read('note.md'), { timeout: 5_000, interval: 25 })
    .toBe('# Note\n\nTyped in the app.\n');
  await f.runtime.files.project();
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('a projection that fails on its own falls back to the full file sync pass, which projects the page', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;
  vi.spyOn(LocalProjector.prototype, 'drain').mockRejectedValueOnce(new Error('drain failed'));
  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });

  const pass = await f.runtime.files.project();

  expect(pass).toMatchObject({ conflicts: [], namespaceChanges: [] });
  expect(f.passes).toHaveLength(passesAtStart + 1);
  expect(await f.read('new.md')).toBe('# Typed in the app\n');
  expect(f.errors).toEqual([]);
});

test("a failed check of whether a watcher report was the host's own write runs the full pass that takes an outside edit in", async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;
  await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');
  vi.spyOn(f.runtime.project.db, 'transaction').mockRejectedValueOnce(new Error('database busy'));
  warnings.length = 0;

  await f.deliver(['update', 'note.md']);
  await f.runtime.files.project();

  expect(warnings).toEqual([expect.objectContaining({ outcome: 'own-write-check-failed' })]);
  expect(f.passes.length).toBeGreaterThan(passesAtStart);
  expect(await f.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Note\n\nEdited outside.\n',
  });
  expect(f.errors).toEqual([]);
});

const PIC_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('an asset renamed in the app moves on disk when committed changes are projected, without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'pic.png': PIC_PNG });
  expect(f.runtime.storage.docRegistry.resolveAssetPath('pic.png')).toBeDefined();
  const passesAtStart = f.passes.length;

  expect(
    await f.runtime.storage.docRegistry.renameAssetRecord?.({
      fromPath: 'pic.png',
      toPath: 'moved.png',
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await f.runtime.files.project();

  expect(await readFile(join(f.folder, 'moved.png'))).toEqual(PIC_PNG);
  expect(existsSync(join(f.folder, 'pic.png'))).toBe(false);
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('an asset deleted in the app leaves disk when committed changes are projected, without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'pic.png': PIC_PNG });
  expect(f.runtime.storage.docRegistry.resolveAssetPath('pic.png')).toBeDefined();
  const passesAtStart = f.passes.length;

  expect(
    await f.runtime.storage.docRegistry.deleteAssetRecord?.({ path: 'pic.png', attribution }),
  ).toMatchObject({ ok: true });
  await f.runtime.files.project();

  expect(existsSync(join(f.folder, 'pic.png'))).toBe(false);
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('an asset duplicated in the app is copied on disk when committed changes are projected, without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'pic.png': PIC_PNG });
  const passesAtStart = f.passes.length;

  const duplicated = await f.runtime.storage.docRegistry.duplicateAssetRecord?.({
    path: 'pic.png',
    attribution,
  });
  if (duplicated?.ok !== true) throw new Error('pic.png was not duplicated');
  await f.runtime.files.project();

  expect(await readFile(join(f.folder, duplicated.path))).toEqual(PIC_PNG);
  expect(await readFile(join(f.folder, 'pic.png'))).toEqual(PIC_PNG);
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('projecting a page create leaves an asset file no watcher event has reported to the full pass, which takes it in', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  await writeFile(join(f.folder, 'pic.png'), PIC_PNG);

  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });
  await f.runtime.files.project();

  expect(await f.read('new.md')).toBe('# Typed in the app\n');
  expect(f.runtime.storage.docRegistry.resolveAssetPath('pic.png')).toBeUndefined();

  await f.runtime.files.reconcile();

  expect(f.runtime.storage.docRegistry.resolveAssetPath('pic.png')).toBeDefined();
  expect(f.errors).toEqual([]);
});
