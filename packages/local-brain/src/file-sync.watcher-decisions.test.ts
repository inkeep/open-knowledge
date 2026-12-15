import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { nextEventLoopTurn } from './event-loop-turn.ts';
import {
  holdNextEventLoopTurn,
  releaseHeldEventLoopTurn,
} from './event-loop-turn-hold.test-helper.ts';
import { LocalFileSync } from './file-sync.ts';
import { LocalGitFence } from './git-fence.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

vi.mock('./event-loop-turn.ts', async (importOriginal) => {
  const { holdableEventLoopTurn } = await import('./event-loop-turn-hold.test-helper.ts');
  return holdableEventLoopTurn(await importOriginal<typeof import('./event-loop-turn.ts')>());
});

const PASS_WAIT_MS = 10_000;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  releaseHeldEventLoopTurn();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

async function watchedFolder(
  fail: {
    readonly publication?: (docId: string) => boolean;
    readonly invalidation?: (path: DocumentPath) => boolean;
  } = {},
  seedFolders: readonly string[] = [],
  starting: {
    readonly beforeStart?: (folder: string) => Promise<void>;
    readonly onPublication?: (folder: string) => void;
    readonly startMayFail?: boolean;
    readonly gitFence?: (folder: string) => LocalGitFence;
  } = {},
) {
  forgetNativeSubscriptions();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.now() });
  onTestFinished(installWatcherClock(createManualClock()));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-watcher-decisions-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder);
  await writeFile(join(folder, 'a.md'), '# A\n');
  await writeFile(join(folder, 'z.md'), '# Z\n');
  for (const seeded of seedFolders) await mkdir(join(folder, seeded), { recursive: true });
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  await runtime.files.close();
  forgetNativeSubscriptions();
  const decisions: Array<[decision: string, path: string, kind: string]> = [];
  const folders = () => runtime.storage.docRegistry.folderGraph().map((entry) => entry.path);
  const folderDecisions: Array<[decision: string, kind: string, folders: string[]]> = [];
  const errors: unknown[] = [];
  const failed = Promise.withResolvers<void>();
  const files = new LocalFileSync({
    db: runtime.project.db,
    storage: runtime.storage,
    root: await identifyRoot(folder),
    filter: runtime.project.intakeFilter,
    bindingId: runtime.project.bindingId,
    ...(starting.gitFence !== undefined && { gitFence: starting.gitFence(folder) }),
    projector: new LocalProjector({
      db: runtime.project.db,
      bindingId: runtime.project.bindingId,
      folder,
      transactCanonical: runtime.storage.transactCanonical,
    }),
    recordWatcherDecision: (decision, kind, path) => {
      decisions.push([decision, path, kind]);
      if (kind.startsWith('folder-')) folderDecisions.push([decision, kind, folders()]);
    },
    publishResident: async (docId) => {
      starting.onPublication?.(folder);
      if (fail.publication?.(docId)) throw new Error('Resident publication failed');
    },
    invalidateResident: async (name) => {
      if (fail.invalidation?.(name)) throw new Error('Resident invalidation failed');
    },
  });
  cleanups.push(() => files.close());
  await starting.beforeStart?.(folder);
  const startFailure = await files
    .start((error) => {
      errors.push(error);
      failed.resolve();
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  if (startFailure !== undefined && starting.startMayFail !== true) throw startFailure;
  const deliverAs = (type: 'create' | 'update' | 'delete', ...names: string[]) =>
    nativeSubscriptionOn(folder).deliver(names.map((name) => ({ path: join(folder, name), type })));
  const deliver = (...names: string[]) => deliverAs('update', ...names);
  return {
    files,
    folder,
    startFailure,
    decisions,
    errors,
    failed: failed.promise,
    deliver,
    deliverAs,
    folders,
    folderDecisions,
    docId: (name: DocumentPath) => runtime.storage.docRegistry.idForPath(name),
    registry: runtime.storage.docRegistry,
    kindsOf: (name: string) =>
      decisions.filter(([, path]) => path === join(folder, name)).map(([, , kind]) => kind),
    about: (name: string) =>
      decisions.filter(([, path]) => path === join(folder, name)).map(([decision]) => decision),
  };
}

class RootRecordingFence extends LocalGitFence {
  readonly learned: string[] = [];

  override learnNestedRoot(coverageRoot: string): boolean {
    const learned = super.learnNestedRoot(coverageRoot);
    if (learned) this.learned.push(coverageRoot);
    return learned;
  }
}

function nestedRepositoryWithPage(repository: string): void {
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repository, ...args],
      {
        stdio: 'pipe',
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
          ),
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    );
  git('init', '-q', '-b', 'main');
  configureTestGitRepository(repository);
  git('add', 'inside.md');
  git('commit', '-q', '-m', 'base');
}

test('an outside edit read in before its event arrives still records the event as dispatched', async () => {
  const f = await watchedFolder();
  await writeFile(join(f.folder, 'a.md'), '# A\n\nEdited outside.\n');
  expect((await f.files.reconcile()).accepted).toBe(1);
  expect(f.about('a.md')).toEqual([]);

  await f.deliver('a.md');
  await f.files.reconcile();

  expect(f.about('a.md')).toEqual(['dispatched']);
  expect(f.errors).toEqual([]);
});

test('a late event for a file cached as unchanged records a self-write skip', async () => {
  const f = await watchedFolder();
  vi.setSystemTime(Date.now() + 5_000);
  await f.files.reconcile();
  await f.files.reconcile();

  await f.deliver('a.md');
  await f.files.reconcile();

  expect(f.about('a.md')).toEqual(['self-write-skip']);
  expect(f.errors).toEqual([]);
});

test('a pass that fails keeps its unrecorded events for the next pass and records none twice', async () => {
  let failing = true;
  let target: string | undefined;
  const f = await watchedFolder({
    publication: (docId) => {
      if (!failing || docId !== target) return false;
      failing = false;
      return true;
    },
  });
  target = f.docId(storedDocumentPath('z.md'));
  expect(target).toBeDefined();
  await writeFile(join(f.folder, 'z.md'), '# Z\n\nEdited outside.\n');

  await f.deliver('a.md', 'z.md');
  await f.failed;
  expect(f.errors).toEqual([expect.objectContaining({ message: 'Resident publication failed' })]);
  expect(f.about('z.md')).toEqual([]);

  await f.files.reconcile();

  expect(f.about('a.md')).toEqual(['self-write-skip']);
  expect(f.about('z.md')).toEqual(['dispatched']);
});

test('an event for a file that is gone before it can be read records a stat failure', async () => {
  const f = await watchedFolder();

  await nativeSubscriptionOn(f.folder).deliver([
    { path: join(f.folder, 'gone.bin'), type: 'create' },
  ]);

  expect(f.about('gone.bin')).toEqual(['drop-stat-failed']);
});

test('repeated events for one file wait as one entry and are each recorded', async () => {
  const f = await watchedFolder();

  await f.deliver('a.md', 'a.md', 'a.md');
  await f.files.reconcile();

  expect(f.about('a.md')).toEqual(['self-write-skip', 'self-write-skip', 'self-write-skip']);
});

test('events past the queue capacity are recorded as unclassified instead of waiting', async () => {
  const f = await watchedFolder();
  const names = Array.from({ length: 4100 }, (_, index) => `missing-${index}.md`);

  await f.deliver(...names);
  await f.files.reconcile();

  const overflow = f.decisions.filter(([decision]) => decision === 'unclassified-overflow');
  expect(overflow.map(([, path]) => path)).toEqual(
    names.slice(4096).map((name) => join(f.folder, name)),
  );
  expect(f.decisions.filter(([decision]) => decision === 'dispatched')).toHaveLength(4096);
});

test('closing the file sync while it takes in a large outside batch records nothing more from it', async () => {
  const f = await watchedFolder();
  const names = Array.from({ length: 4000 }, (_, index) => `gone-${index}.bin`);

  await f.deliverAs('create', ...names);
  const takenInAtClose = f.decisions.length;
  await f.files.close();
  await nextEventLoopTurn();

  expect(takenInAtClose).toBeGreaterThan(0);
  expect(takenInAtClose).toBeLessThan(names.length);
  expect(f.decisions).toHaveLength(takenInAtClose);
  expect(f.errors).toEqual([]);
});

test('a pass queued before an outside batch arrives runs while that batch is still being taken in', async () => {
  const f = await watchedFolder();
  const names = Array.from({ length: 20 }, (_, index) => `gone-${index}.bin`);
  let passFinished = false;
  const turn = holdNextEventLoopTurn();

  const pass = f.files.reconcile().then(() => {
    passFinished = true;
  });
  const delivered = f.deliverAs('create', ...names);
  expect(turn.taken()).toBe(true);
  expect(f.decisions).toHaveLength(1);

  await vi.waitFor(() => expect(passFinished).toBe(true), { timeout: PASS_WAIT_MS });
  expect(f.decisions).toHaveLength(1);

  releaseHeldEventLoopTurn();
  await Promise.all([pass, delivered]);
  await f.files.reconcile();
  expect(f.decisions).toHaveLength(names.length);
  expect(f.errors).toEqual([]);
});

test('quiescing the file sync while it takes in an outside batch records nothing more from it and lets queued work finish', async () => {
  const f = await watchedFolder();
  const names = Array.from({ length: 20 }, (_, index) => `gone-${index}.bin`);
  const turn = holdNextEventLoopTurn();

  const delivered = f.deliverAs('create', ...names);
  expect(turn.taken()).toBe(true);
  const takenInAtQuiesce = f.decisions.length;
  const pass = f.files.reconcile();
  const quiesced = f.files.quiesce();
  releaseHeldEventLoopTurn();
  await Promise.all([delivered, pass, quiesced]);

  expect(takenInAtQuiesce).toBeGreaterThan(0);
  expect(takenInAtQuiesce).toBeLessThan(names.length);
  expect(f.decisions).toHaveLength(takenInAtQuiesce);
  expect(f.errors).toEqual([]);
});

test('outside batches delivered while an earlier one is taken in are each taken in once, in the order they arrived', async () => {
  const f = await watchedFolder();
  const batches = ['first', 'second', 'third'].map((batch) =>
    Array.from({ length: 20 }, (_, index) => `${batch}-${index}.bin`),
  );
  const turn = holdNextEventLoopTurn();

  const delivered = batches.map((names) => f.deliverAs('create', ...names));
  expect(turn.taken()).toBe(true);
  expect(f.decisions).toHaveLength(1);
  releaseHeldEventLoopTurn();
  await Promise.all(delivered);
  await f.files.reconcile();

  expect(f.decisions.map(([, path]) => path)).toEqual(
    batches.flat().map((name) => join(f.folder, name)),
  );
  expect(f.errors).toEqual([]);
});

test('a pass queued between two outside batches runs while the later batch is still being taken in', async () => {
  const f = await watchedFolder();
  const later = Array.from({ length: 20 }, (_, index) => `later-${index}.bin`);
  let passFinished = false;
  holdNextEventLoopTurn();
  const earlierDelivered = f.deliverAs('create', 'earlier.bin');

  const pass = f.files.reconcile().then(() => {
    passFinished = true;
  });
  const turn = holdNextEventLoopTurn();
  const laterDelivered = f.deliverAs('create', ...later);
  await vi.waitFor(() => expect(turn.taken()).toBe(true), { timeout: PASS_WAIT_MS });
  expect(f.about('earlier.bin')).toEqual(['drop-stat-failed']);

  await vi.waitFor(() => expect(passFinished).toBe(true), { timeout: PASS_WAIT_MS });
  expect(f.decisions).toHaveLength(2);

  releaseHeldEventLoopTurn();
  await Promise.all([pass, earlierDelivered, laterDelivered]);
  await f.files.reconcile();
  expect(f.decisions).toHaveLength(1 + later.length);
  expect(f.errors).toEqual([]);
});

test('outside changes queued while the file sync fails to start are not taken in after it gives up', async () => {
  const names = Array.from({ length: 20 }, (_, index) => `gone-${index}.bin`);
  let delivered: Promise<void> | undefined;
  let turn: { readonly taken: () => boolean } | undefined;
  const f = await watchedFolder({ publication: () => true }, [], {
    startMayFail: true,
    beforeStart: (folder) => writeFile(join(folder, 'a.md'), '# A\n\nEdited outside.\n'),
    onPublication: (folder) => {
      if (delivered !== undefined) return;
      turn = holdNextEventLoopTurn();
      delivered = nativeSubscriptionOn(folder).deliver(
        names.map((name) => ({ path: join(folder, name), type: 'create' as const })),
      );
    },
  });
  expect(f.startFailure).toEqual(
    expect.objectContaining({ message: 'Resident publication failed' }),
  );
  expect(turn?.taken()).toBe(true);
  const takenInAtFailure = f.decisions.length;
  expect(takenInAtFailure).toBeGreaterThan(0);
  expect(takenInAtFailure).toBeLessThan(names.length);

  releaseHeldEventLoopTurn();
  await delivered;
  await nextEventLoopTurn();

  expect(f.decisions).toHaveLength(takenInAtFailure);
  expect(f.errors).toEqual([]);
});

test('an outside delete retried after its pass failed is still recorded as dispatched', async () => {
  let failing = true;
  const f = await watchedFolder({
    invalidation: (name) => {
      if (!failing || name !== 'z.md') return false;
      failing = false;
      return true;
    },
  });
  await rm(join(f.folder, 'z.md'));

  await f.deliverAs('delete', 'z.md');
  await f.failed;
  expect(f.errors).toEqual([expect.objectContaining({ message: 'Resident invalidation failed' })]);
  expect(f.about('z.md')).toEqual([]);

  await f.files.reconcile();

  expect(f.about('z.md')).toEqual(['dispatched']);
});

test('an outside rename retried after its pass failed records the old path as dispatched', async () => {
  let failing = true;
  const f = await watchedFolder({
    invalidation: (name) => {
      if (!failing || name !== 'z.md') return false;
      failing = false;
      return true;
    },
  });
  await rename(join(f.folder, 'z.md'), join(f.folder, 'y.md'));

  await f.deliverAs('delete', 'z.md');
  await f.failed;
  expect(f.about('z.md')).toEqual([]);

  await f.files.reconcile();

  expect(f.about('z.md')).toEqual(['dispatched']);
});

test('a removed folder is recorded as dispatched once the folder graph no longer lists it', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'gone'));
  await f.files.reconcile();
  expect(f.folders()).toContain('gone');
  f.folderDecisions.length = 0;

  await rmdir(join(f.folder, 'gone'));
  await f.deliverAs('delete', 'gone');
  await f.files.reconcile();

  expect(f.folderDecisions).toEqual([
    ['dispatched', 'folder-delete', expect.not.arrayContaining(['gone'])],
  ]);
  expect(f.about('gone')).toEqual(['dispatched']);
});

test('a created folder is recorded as dispatched once the folder graph lists it', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'made'));

  await f.deliverAs('create', 'made');
  await f.files.reconcile();

  expect(f.folderDecisions).toEqual([
    ['dispatched', 'folder-create', expect.arrayContaining(['made'])],
  ]);
  expect(f.about('made')).toEqual(['dispatched']);
});

test('a folder event waiting through a failed pass is recorded once, after the next pass', async () => {
  let failing = true;
  let target: string | undefined;
  const f = await watchedFolder({
    publication: (docId) => {
      if (!failing || docId !== target) return false;
      failing = false;
      return true;
    },
  });
  target = f.docId(storedDocumentPath('z.md'));
  expect(target).toBeDefined();
  await writeFile(join(f.folder, 'z.md'), '# Z\n\nEdited outside.\n');
  await mkdir(join(f.folder, 'made'));

  await nativeSubscriptionOn(f.folder).deliver([
    { path: join(f.folder, 'z.md'), type: 'update' },
    { path: join(f.folder, 'made'), type: 'create' },
  ]);
  await f.failed;
  expect(f.errors).toEqual([expect.objectContaining({ message: 'Resident publication failed' })]);
  expect(f.folderDecisions).toEqual([]);

  await f.files.reconcile();
  await f.files.reconcile();

  expect(f.folderDecisions).toEqual([
    ['dispatched', 'folder-create', expect.arrayContaining(['made'])],
  ]);
});

test('a folder delete is recorded as a folder delete when a pass dropped the folder before its event arrived', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'drafts'));
  await f.deliverAs('create', 'drafts');
  await f.files.reconcile();
  expect(f.folders()).toContain('drafts');

  await rmdir(join(f.folder, 'drafts'));
  await f.files.reconcile();
  expect(f.folders()).not.toContain('drafts');
  await f.deliverAs('delete', 'drafts');
  await f.files.reconcile();

  expect(f.kindsOf('drafts')).toEqual(['folder-create', 'folder-delete']);
  expect(f.errors).toEqual([]);
});

test('a path reused by a file before its folder delete arrives is recorded as a file delete', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'drafts'));
  await f.deliverAs('create', 'drafts');
  await rmdir(join(f.folder, 'drafts'));
  await writeFile(join(f.folder, 'drafts'), 'plain file\n');
  await f.deliverAs('create', 'drafts');
  await rm(join(f.folder, 'drafts'));
  await f.deliverAs('delete', 'drafts');
  await f.files.reconcile();

  const kinds = f.kindsOf('drafts');
  expect(kinds.filter((kind) => kind !== 'folder-create')).toEqual(['file-create', 'file-delete']);
  expect(kinds.filter((kind) => kind === 'folder-create')).toEqual(['folder-create']);
  expect(f.errors).toEqual([]);
});

test('a folder and its child folder deleted in one batch are both recorded as folder deletes', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'outer', 'inner'), { recursive: true });
  await f.deliverAs('create', 'outer', 'outer/inner');

  await rm(join(f.folder, 'outer'), { recursive: true });
  await f.deliverAs('delete', 'outer', 'outer/inner');
  await f.files.reconcile();

  expect(f.kindsOf('outer')).toEqual(['folder-create', 'folder-delete']);
  expect(f.kindsOf('outer/inner')).toEqual(['folder-create', 'folder-delete']);
  expect(f.errors).toEqual([]);
});

test('a folder that predates the watcher is recorded as a folder delete when a pass dropped it before its event arrived', async () => {
  const f = await watchedFolder({}, ['archive']);
  expect(f.folders()).toContain('archive');

  await rmdir(join(f.folder, 'archive'));
  await f.files.reconcile();
  expect(f.folders()).not.toContain('archive');
  await f.deliverAs('delete', 'archive');
  await f.files.reconcile();

  expect(f.kindsOf('archive')).toEqual(['folder-delete']);
  expect(f.errors).toEqual([]);
});

test('a folder replaced by a file is recorded as a file delete while the registry still lists the folder', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'drafts'));
  await f.deliverAs('create', 'drafts');
  await f.files.reconcile();
  const lagging = f.registry.folderGraph();
  expect(lagging.map((entry) => entry.path)).toContain('drafts');
  vi.spyOn(f.registry, 'folderGraph').mockReturnValue(lagging);

  await rmdir(join(f.folder, 'drafts'));
  await writeFile(join(f.folder, 'drafts'), 'plain file\n');
  await f.deliverAs('create', 'drafts');
  await rm(join(f.folder, 'drafts'));
  await f.deliverAs('delete', 'drafts');
  vi.mocked(f.registry.folderGraph).mockRestore();
  await f.files.reconcile();

  expect(f.kindsOf('drafts')).toEqual(['folder-create', 'file-create', 'file-delete']);
});

test('a child folder deleted in a later batch than its parent is still recorded as a folder delete', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'outer', 'inner'), { recursive: true });
  await f.deliverAs('create', 'outer', 'outer/inner');

  await rm(join(f.folder, 'outer'), { recursive: true });
  await f.deliverAs('delete', 'outer');
  await f.deliverAs('delete', 'outer/inner');
  await f.files.reconcile();

  expect(f.kindsOf('outer/inner')).toEqual(['folder-create', 'folder-delete']);
  expect(f.errors).toEqual([]);
});

test('a folder learned by a pass without an event is still recorded as a folder delete later', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'late'));
  await f.files.reconcile();
  expect(f.folders()).toContain('late');

  await rmdir(join(f.folder, 'late'));
  await f.deliverAs('delete', 'late');
  await f.files.reconcile();

  expect(f.kindsOf('late')).toEqual(['folder-delete']);
  expect(f.errors).toEqual([]);
});

test('a plain file path later learned as a folder is still recorded as a folder delete', async () => {
  const f = await watchedFolder();
  await writeFile(join(f.folder, 'late'), 'plain file\n');
  await f.deliverAs('create', 'late');
  await rm(join(f.folder, 'late'));
  await mkdir(join(f.folder, 'late'));
  await f.files.reconcile();
  expect(f.folders()).toContain('late');

  await rmdir(join(f.folder, 'late'));
  await f.deliverAs('delete', 'late');
  await f.files.reconcile();

  expect(f.kindsOf('late')).toEqual(['file-create', 'folder-delete']);
  expect(f.errors).toEqual([]);
});

test('a folder known only from the registry and replaced by a file is recorded as a file delete', async () => {
  const f = await watchedFolder();
  await mkdir(join(f.folder, 'drafts'));
  await f.files.reconcile();
  const lagging = f.registry.folderGraph();
  expect(lagging.map((entry) => entry.path)).toContain('drafts');
  vi.spyOn(f.registry, 'folderGraph').mockReturnValue(lagging);

  await rmdir(join(f.folder, 'drafts'));
  await writeFile(join(f.folder, 'drafts'), 'plain file\n');
  await f.deliverAs('create', 'drafts');
  await rm(join(f.folder, 'drafts'));
  await f.deliverAs('delete', 'drafts');
  vi.mocked(f.registry.folderGraph).mockRestore();
  await f.files.reconcile();

  expect(f.kindsOf('drafts')).toEqual(['file-create', 'file-delete']);
});

test.each([
  ['before', ['shelf/inside.md', 'shelf/.git/HEAD']],
  ['after', ['shelf/.git/HEAD', 'shelf/inside.md']],
])(
  'a page reported %s the .git of a nested repository first seen in its batch is taken in the same way',
  async (_order, names) => {
    let fence: RootRecordingFence | undefined;
    const f = await watchedFolder({}, [], {
      gitFence: (folder) => {
        fence = new RootRecordingFence(folder, { settleMs: 0 });
        return fence;
      },
    });
    await mkdir(join(f.folder, 'shelf'));
    await writeFile(join(f.folder, 'shelf', 'inside.md'), '# Inside\n');
    nestedRepositoryWithPage(join(f.folder, 'shelf'));

    await f.deliverAs('create', ...names);
    await vi.waitFor(() => expect(f.about('shelf/inside.md')).toEqual(['dispatched']), {
      timeout: PASS_WAIT_MS,
    });

    expect(f.docId(storedDocumentPath('shelf/inside.md'))).toBeDefined();
    expect(fence?.learned).toEqual(['shelf']);
    expect(f.decisions).toEqual([['dispatched', join(f.folder, 'shelf/inside.md'), 'create']]);
    expect(f.errors).toEqual([]);
  },
);
