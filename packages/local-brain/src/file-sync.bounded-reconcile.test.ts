import { execFileSync } from 'node:child_process';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { GIT_INDEX_LOCK } from '@inkeep/openknowledge-core/git-repository';
import { CustodyStore } from '@inkeep/openknowledge-daemon';
import { type ResidentRetirementBlock, stageFileContent } from '@inkeep/openknowledge-server';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  forgetNativeSubscriptions,
  latestNativeSubscriptionOn,
  nativeSubscriptionCount,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import type { LocalFileSyncPass } from './file-sync.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const attribution = { actor: 'user', session: 'editor', summary: undefined };

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const busy = vi.hoisted(() => ({
  paths: new Set<string>(),
  code: 'EBUSY',
  message: 'resource busy or locked',
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  const refuse = (from: string, to: string): void => {
    if (!busy.paths.has(from) && !busy.paths.has(to)) return;
    throw Object.assign(new Error(`${busy.code}: ${busy.message}, rename '${from}' -> '${to}'`), {
      code: busy.code,
      syscall: 'rename',
    });
  };
  return {
    ...server,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      refuse(from, to);
      return server.tracedRename(from, to, publish);
    },
    tracedExchange: async (from: string, to: string, exchange: () => Promise<boolean>) => {
      refuse(from, to);
      return server.tracedExchange(from, to, exchange);
    },
    tracedMkdir: async (path: string, options?: Parameters<typeof server.tracedMkdir>[1]) => {
      if (busy.paths.has(path))
        throw Object.assign(new Error(`${busy.code}: ${busy.message}, mkdir '${path}'`), {
          code: busy.code,
          syscall: 'mkdir',
        });
      return server.tracedMkdir(path, options);
    },
  };
});

const SETTLED_LONG_AGO_MS = 3_600_000;

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!(await condition())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function git(folder: string, ...args: string[]): void {
  execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      ...args,
    ],
    {
      cwd: folder,
      stdio: 'pipe',
      timeout: 60_000,
      killSignal: 'SIGKILL',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
}

function initRepository(folder: string): void {
  git(folder, 'init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  git(folder, 'add', '.');
  git(folder, 'commit', '-q', '-m', 'base');
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function openRig(
  options: {
    readonly files?: Readonly<Record<string, string | Uint8Array>>;
    readonly git?: true;
    readonly dateAt?: (folder: string) => Promise<number>;
  } = {},
) {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-bounded-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  for (const [relPath, content] of Object.entries(options.files ?? { 'note.md': '# Before\n' }))
    await writeFile(join(folder, relPath), content);
  if (options.git === true) initRepository(folder);
  const now = options.dateAt ? await options.dateAt(folder) : Date.now() + SETTLED_LONG_AGO_MS;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now });
  const clock = createManualClock();
  const restoreClock = installWatcherClock(clock);
  const errors: unknown[] = [];
  const passes: LocalFileSyncPass[] = [];
  const passStarts: number[] = [];
  let passMs = 0;
  let fencedPassMs = 0;
  let walking = false;
  let failures = 0;
  let blocked: readonly ResidentRetirementBlock[] = [];
  let runtime: Awaited<ReturnType<typeof openLocalBrainRuntime>> | undefined;
  onTestFinished(async () => {
    try {
      await runtime?.close();
    } finally {
      restoreClock();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
  const open = () =>
    openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot: join(root, 'state'),
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => errors.push(error),
      gitSettleMs: 0,
      onFileSyncPass: (pass) => {
        passes.push(pass);
      },
      retirePendingResidents: async () => {
        passStarts.push(clock.now());
        walking = true;
        clock.advance(passMs);
        if (failures > 0) {
          failures -= 1;
          throw new Error('Resident retirement failed');
        }
        return { retired: [], blocked: [] };
      },
      pendingResidentRetirements: () => {
        if (!walking) clock.advance(fencedPassMs);
        walking = false;
        return { retired: [], blocked };
      },
    });
  runtime = await open();
  let active = runtime;
  return {
    folder,
    errors,
    passes,
    passStarts,
    get files() {
      return active.files;
    },
    async reopen(): Promise<void> {
      await active.close();
      runtime = await open();
      active = runtime;
    },
    git: (...args: string[]) => git(folder, ...args),
    async renameAsset(fromPath: string, toPath: string): Promise<boolean> {
      const renamed = await active.storage.docRegistry.renameAssetRecord?.({
        fromPath,
        toPath,
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      });
      return renamed?.ok === true;
    },
    pendingWakeups: () => clock.pendingTimers(),
    get storage() {
      return active.storage;
    },
    async recordProjectionConflict(name: DocumentPath): Promise<void> {
      const docId = active.storage.docRegistry.idForPath(name);
      const binding = (
        await active.project.db.query<{ generation: string; binding_epoch: number }>(
          'SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ?',
          [active.project.bindingId],
        )
      ).rows[0];
      if (docId === undefined || binding === undefined) throw new Error(`${name} is not bound`);
      await active.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).recordConflict(
          {
            workspaceId: `${active.project.bindingId}:${binding.generation}:${binding.binding_epoch}`,
            docId,
          },
          {
            reason: 'disk-changed-before-publication',
            base: '# Note\n',
            ours: '# Saved outside\n',
            theirs: '# Edited in the app\n',
          },
        ),
      );
    },
    async writeThroughApp(documentName: DocumentPath, content: string): Promise<void> {
      const document = new Y.Doc();
      type LoadPayload = Parameters<
        NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
      >[0];
      await active.storage.collaborationPersistence.extension.onLoadDocument?.({
        document,
        documentName,
      } as unknown as LoadPayload);
      try {
        await active.storage.collaborationPersistence.captureAgentWrite?.({
          document,
          origin: { source: 'agent', agentId: 'bounded-reconcile' },
          documentName,
          attribution: { actor: 'agent-bounded-reconcile', session: 'test', summary: undefined },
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
    advance(ms: number): void {
      clock.advance(ms);
      vi.advanceTimersByTime(ms);
    },
    settle: () =>
      active.files.forgetDisplacedVersionsForTest(storedDocumentPath('__no-such-document__.md')),
    head: (name: DocumentPath) => active.storage.collaborationPersistence.readStoredHead(name),
    passesTake(ms: number): void {
      passMs = ms;
    },
    fencedPassesTake(ms: number): void {
      fencedPassMs = ms;
    },
    failNextPasses(count: number): void {
      failures = count;
    },
    blockRetirements(blocks: readonly ResidentRetirementBlock[]): void {
      blocked = blocks;
    },
    async expectNextPassAfter(delayMs: number, expected: readonly number[]): Promise<void> {
      clock.advance(delayMs - 1);
      vi.advanceTimersByTime(delayMs - 1);
      await active.files.forgetDisplacedVersionsForTest(
        storedDocumentPath('__no-such-document__.md'),
      );
      expect(passStarts).toEqual(expected.slice(0, -1));
      clock.advance(1);
      vi.advanceTimersByTime(1);
      await active.files.forgetDisplacedVersionsForTest(
        storedDocumentPath('__no-such-document__.md'),
      );
      expect(passStarts).toEqual(expected);
    },
    expectNextPassIn(delayMs: number): Promise<void> {
      return this.expectNextPassAfter(delayMs, [...passStarts, clock.now() + delayMs]);
    },
  };
}

test('an outside write whose native event is dropped is applied by the safety pass at its bound and not before the floor', async () => {
  const rig = await openRig();
  const [started] = rig.passStarts;
  await writeFile(join(rig.folder, 'note.md'), '# After a dropped event\n');

  rig.advance(4_999);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Before\n',
  });

  rig.advance(1);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# After a dropped event\n',
  });
  expect(rig.passStarts).toEqual([started, started + 5_000]);
  expect(rig.errors).toEqual([]);
});

test('after a watcher error the sync subscribes again, applies the write made in the gap and takes later events', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  const failure = new Error('Native watcher unavailable');
  const passesBeforeError = rig.passes.length;
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }], failure);
  await writeFile(note, '# Written in the gap\n');

  rig.advance(0);
  await until(async () => nativeSubscriptionCount(rig.folder) === 2, 'the sync to subscribe again');
  await until(
    async () => rig.passes.length > passesBeforeError,
    'the pass that follows the new subscription',
  );
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Written in the gap\n',
  });

  await writeFile(note, '# Delivered after the new subscription\n');
  await latestNativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Delivered after the new subscription\n',
  });
  expect(rig.errors).toEqual([failure]);
});

test('a pass fenced by a held index.lock runs within one poll after the lock goes, with no worktree event', async () => {
  const rig = await openRig({ git: true });
  const note = join(rig.folder, 'note.md');
  const lock = join(rig.folder, '.git', GIT_INDEX_LOCK);
  await writeFile(lock, '');
  await writeFile(note, '# Written during a checkout\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  const fencedPasses = rig.passes.length;

  rig.advance(250);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);

  await rm(lock);
  rig.advance(249);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Before\n',
  });

  rig.advance(1);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced).toBeUndefined();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Written during a checkout\n',
  });
  expect(rig.pendingWakeups()).toBe(1);
  expect(rig.errors).toEqual([]);
});

test('an app write projected while an index.lock is held stays off disk until the lock goes', async () => {
  const rig = await openRig({ git: true });
  const note = join(rig.folder, 'note.md');
  const lock = join(rig.folder, '.git', GIT_INDEX_LOCK);
  await writeFile(lock, '');
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Typed during a checkout\n');

  const fenced = await rig.files.project();

  expect(fenced.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  expect(await readFile(note, 'utf8')).toBe('# Before\n');

  await rm(lock);
  await rig.files.project();
  expect(await readFile(note, 'utf8')).toBe('# Typed during a checkout\n');
  expect(rig.errors).toEqual([]);
});

test('after a full pass fails, projecting committed changes runs a full pass again', async () => {
  const rig = await openRig();
  rig.failNextPasses(1);
  await expect(rig.files.reconcile()).rejects.toThrow('Resident retirement failed');
  const passesAfterFailure = rig.passes.length;

  await rig.files.project();

  expect(rig.passes).toHaveLength(passesAfterFailure + 1);
  expect(rig.errors).toEqual([]);
});

test('a pass fenced by an unfinished merge runs within one poll after the merge ends, though HEAD never changes', async () => {
  const rig = await openRig({ git: true });
  const note = join(rig.folder, 'note.md');
  const head = join(rig.folder, '.git', 'HEAD');
  const merging = join(rig.folder, '.git', 'MERGE_HEAD');
  const headBefore = await readFile(head, 'utf8');
  await writeFile(merging, `${'1'.repeat(40)}\n`);
  await writeFile(note, '# Resolved during a merge\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced?.reasons).toContain('MERGE_HEAD');
  const fencedPasses = rig.passes.length;

  await rm(merging);
  rig.advance(249);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);

  rig.advance(1);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced).toBeUndefined();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Resolved during a merge\n',
  });
  expect(await readFile(head, 'utf8')).toBe(headBefore);
  expect(rig.errors).toEqual([]);
});

test('a pass fenced by a malformed HEAD runs within one poll after a branch switch rewrites HEAD, with no operation marker', async () => {
  const rig = await openRig({ git: true });
  rig.git('branch', 'side');
  const note = join(rig.folder, 'note.md');
  const head = join(rig.folder, '.git', 'HEAD');
  const lockedHead = await readFile(head, 'utf8');
  await writeFile(head, 'not a ref\n');
  await writeFile(note, '# Written while HEAD was malformed\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced?.reasons).toEqual(['unreadable@.:metadata-malformed']);
  const fencedPasses = rig.passes.length;

  rig.advance(250);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);

  await writeFile(head, lockedHead);
  rig.advance(249);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);

  rig.advance(1);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses + 1);
  expect(rig.passes.at(-1)?.fenced).toBeUndefined();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Written while HEAD was malformed\n',
  });
  expect(rig.errors).toEqual([]);
});

test('a sync fenced on every pass keeps one fence poll and one retry armed, and quiescing clears both', async () => {
  const rig = await openRig({ git: true });
  rig.fencedPassesTake(2_000);
  const note = join(rig.folder, 'note.md');
  await writeFile(join(rig.folder, '.git', GIT_INDEX_LOCK), '');
  await writeFile(note, '# Written during a checkout\n');
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  expect(rig.pendingWakeups()).toBe(2);
  const fencedPasses = rig.passes.length;

  rig.advance(250);
  await rig.settle();
  expect(rig.pendingWakeups()).toBe(2);
  rig.advance(4_749);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses);
  rig.advance(1);
  await rig.settle();
  expect(rig.passes).toHaveLength(fencedPasses + 1);
  expect(rig.passes.at(-1)?.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  expect(rig.pendingWakeups()).toBe(2);

  await rig.files.quiesce();

  expect(rig.pendingWakeups()).toBe(0);
});

test('a pass that throws is retried after one second, then after five, ahead of the safety pass', async () => {
  const rig = await openRig();
  rig.passesTake(2_000);
  rig.advance(5_000);
  await rig.settle();
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# Applied once the store recovers\n');
  rig.failNextPasses(2);
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.errors).toHaveLength(1);

  rig.advance(999);
  await rig.settle();
  expect(rig.errors).toHaveLength(1);
  rig.advance(1);
  await rig.settle();
  expect(rig.errors).toHaveLength(2);

  rig.advance(4_999);
  await rig.settle();
  expect(rig.errors).toHaveLength(2);
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Before\n',
  });
  rig.advance(1);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Applied once the store recovers\n',
  });
  expect(rig.errors).toEqual([
    expect.objectContaining({ message: 'Resident retirement failed' }),
    expect.objectContaining({ message: 'Resident retirement failed' }),
  ]);
});

test('a same-size edit inside the racy-mtime window, with no event, is applied by the follow-up two seconds later', async () => {
  const rig = await openRig({
    files: { 'note.md': '# Racy A\n' },
    dateAt: async (folder) => {
      const written = await stat(join(folder, 'note.md'));
      return Math.ceil(Math.max(written.mtimeMs, written.ctimeMs)) + 500;
    },
  });
  const note = join(rig.folder, 'note.md');
  const read = await stat(note);
  await writeFile(note, '# Racy B\n');
  await utimes(note, read.atime, read.mtime);

  rig.advance(1_999);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Racy A\n',
  });

  rig.advance(1);
  await rig.settle();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Racy B\n',
  });
  expect(rig.errors).toEqual([]);
});

test('a pass that leaves a page it could not write runs again on the failed-pass cadence rather than the safety delay, the page lands then, and a later failure starts the cadence over', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  rig.passesTake(2_000);
  onTestFinished(() => busy.paths.clear());
  busy.paths.add(note);
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Saved by the app\n');
  await until(
    async () => rig.passes.some((pass) => pass.projection.failedPublications !== undefined),
    'the pass the app write sets off',
  );
  await rig.settle();

  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
  ]);
  await rig.expectNextPassIn(1_000);
  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
  ]);
  await rig.expectNextPassIn(5_000);
  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
  ]);

  busy.paths.clear();
  await rig.expectNextPassIn(5_000);
  expect(rig.passes.at(-1)?.projection.failedPublications).toBeUndefined();
  expect(await readFile(note, 'utf8')).toBe('# Saved by the app\n');
  await rig.expectNextPassIn(30_000);

  busy.paths.add(note);
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Saved again\n');
  await until(
    async () => rig.passes.at(-1)?.projection.failedPublications !== undefined,
    'the pass the second app write sets off',
  );
  await rig.settle();
  await rig.expectNextPassIn(1_000);
  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
  ]);
  expect(rig.errors).toEqual([]);
});

test('a pass that leaves a page held until its path changes on disk does not run again on the failed-pass cadence', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  rig.passesTake(2_000);
  onTestFinished(() => {
    busy.paths.clear();
    Object.assign(busy, { code: 'EBUSY', message: 'resource busy or locked' });
  });
  Object.assign(busy, { code: 'EISDIR', message: 'illegal operation on a directory' });
  busy.paths.add(note);
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Saved by the app\n');
  await until(
    async () => rig.passes.some((pass) => pass.projection.failedPublications !== undefined),
    'the pass the app write sets off',
  );
  await rig.settle();

  expect(rig.passes.at(-1)?.projection.failedPublications).toEqual([
    expect.objectContaining({
      relPath: 'note.md',
      code: 'EISDIR',
      needs: { kind: 'folder-at-path' },
    }),
  ]);
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

test('a pass that leaves a folder held until its path changes on disk does not run again on the failed-pass cadence', async () => {
  const rig = await openRig();
  const sub = join(rig.folder, 'sub');
  rig.passesTake(2_000);
  onTestFinished(() => {
    busy.paths.clear();
    Object.assign(busy, { code: 'EBUSY', message: 'resource busy or locked' });
  });
  Object.assign(busy, { code: 'ENOTDIR', message: 'not a directory' });
  busy.paths.add(sub);
  await rig.storage.docRegistry.runExecCommit(
    async (plan) => {
      if (!plan.ok) throw new Error(`Folder creation admission refused: ${plan.reason}`);
      await rig.storage.transactCanonical((tx) => plan.sql(tx as never));
      plan.settle();
    },
    {
      origin: 'exec',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      renamedFolders: [],
      createdFolders: ['sub'],
      createdDocs: [],
      createdAssets: [],
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    },
  );
  await rig.files.reconcile();

  expect(rig.passes.at(-1)?.projection.heldFolders).toEqual([
    expect.objectContaining({
      relPath: 'sub',
      reason: 'publication-failed',
      failure: expect.objectContaining({ code: 'ENOTDIR', needs: { kind: 'file-in-path' } }),
    }),
  ]);
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

async function readsInsideRacyWindow(path: string): Promise<void> {
  const written = await stat(path);
  vi.setSystemTime(Math.ceil(Math.max(written.mtimeMs, written.ctimeMs)) + 500);
}

test('a page the app just wrote, read by a pass inside the racy-mtime window, waits for the safety pass rather than the follow-up', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Typed in the app\n');
  await until(
    async () => (await readFile(note, 'utf8')) === '# Typed in the app\n',
    'the app write on disk',
  );
  await rig.settle();
  await readsInsideRacyWindow(note);

  await rig.files.reconcile();

  await rig.expectNextPassIn(5_000);
  expect(await readFile(note, 'utf8')).toBe('# Typed in the app\n');
  expect(rig.errors).toEqual([]);
});

test('an outside save read by a pass inside the racy-mtime window, with no event, gets one follow-up two seconds later and then waits for the safety pass', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# Saved outside\n');
  await readsInsideRacyWindow(note);

  await rig.files.reconcile();

  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Saved outside\n',
  });
  await rig.expectNextPassIn(2_000);
  await rig.expectNextPassIn(5_000);
  expect(rig.errors).toEqual([]);
});

test('a pass that starts before the racy-read follow-up is due and ends after it still leaves the follow-up to run', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# Saved outside\n');
  await readsInsideRacyWindow(note);
  await rig.files.reconcile();
  const [readAt] = rig.passStarts.slice(-1);
  rig.advance(500);
  rig.passesTake(1_600);

  await rig.files.reconcile();
  rig.passesTake(0);
  rig.advance(0);
  await rig.settle();

  expect(rig.passStarts.slice(-3)).toEqual([readAt, readAt + 500, readAt + 2_100]);
  expect(rig.errors).toEqual([]);
});

test('an outside save taken in inside the racy-mtime window keeps its follow-up when another pass reads it again first', async () => {
  const rig = await openRig();
  const note = join(rig.folder, 'note.md');
  await writeFile(note, '# Saved outside\n');
  await readsInsideRacyWindow(note);
  await rig.files.reconcile();
  rig.advance(500);

  await rig.files.reconcile();

  await rig.expectNextPassIn(1_500);
  expect(rig.errors).toEqual([]);
});

test('a quiet folder is walked only by safety passes, twenty times the last pass apart and clamped to 5 to 30 seconds', async () => {
  const rig = await openRig({ files: { 'a.md': '# A\n', 'b.md': '# B\n' } });
  const [started] = rig.passStarts;

  rig.passesTake(400);
  await rig.expectNextPassAfter(5_000, [started, started + 5_000]);
  rig.passesTake(2_000);
  await rig.expectNextPassAfter(8_000, [started, started + 5_000, started + 13_400]);
  rig.passesTake(0);
  await rig.expectNextPassAfter(30_000, [
    started,
    started + 5_000,
    started + 13_400,
    started + 45_400,
  ]);
  expect(rig.errors).toEqual([]);
});

test('a blocked resident retirement is retried every five seconds until it clears, while a quiet folder waits thirty', async () => {
  const rig = await openRig();
  const [started] = rig.passStarts;
  rig.passesTake(2_000);
  rig.blockRetirements([
    {
      name: 'note',
      docId: 'note-doc',
      epoch: 'epoch',
      removal: undefined,
      reason: 'deferred',
      attempts: 1,
      faults: 0,
      failed: false,
    },
  ]);

  await rig.expectNextPassAfter(5_000, [started, started + 5_000]);
  await rig.expectNextPassAfter(5_000, [started, started + 5_000, started + 12_000]);
  rig.blockRetirements([]);
  await rig.expectNextPassAfter(5_000, [
    started,
    started + 5_000,
    started + 12_000,
    started + 19_000,
  ]);
  await rig.expectNextPassAfter(30_000, [
    started,
    started + 5_000,
    started + 12_000,
    started + 19_000,
    started + 51_000,
  ]);
  expect(rig.errors).toEqual([]);
});

test('an app asset rename stays off the folder while a branch switch pauses sync, and syncs within a second of the locked branch returning with no folder event', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n', 'pic.png': PNG }, git: true });
  rig.git('branch', 'side');
  expect(await rig.renameAsset('pic.png', 'moved.png')).toBe(true);
  rig.git('checkout', '-q', 'side');
  rig.passesTake(2_000);
  await rig.files.reconcile();
  expect(rig.passes.at(-1)?.fenced?.reasons).toEqual([
    'mismatch@.:refs/heads/main:refs/heads/side',
  ]);
  expect(await exists(join(rig.folder, 'pic.png'))).toBe(true);
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(false);

  rig.advance(5_000);
  await rig.settle();
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(false);

  rig.git('checkout', '-q', 'main');
  const before = rig.passStarts.length;
  rig.advance(1_000);
  await rig.settle();
  expect(rig.passStarts.length).toBeGreaterThan(before);
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(true);
  expect(await exists(join(rig.folder, 'pic.png'))).toBe(false);
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

function duringNextPass(rig: Awaited<ReturnType<typeof openRig>>, act: () => Promise<void>): void {
  const drain = LocalProjector.prototype.drain;
  const passesBefore = rig.passStarts.length;
  let acted = false;
  vi.spyOn(LocalProjector.prototype, 'drain').mockImplementation(async function (
    this: LocalProjector,
    options,
  ) {
    if (!acted && rig.passStarts.length > passesBefore) {
      acted = true;
      await act();
    }
    return drain.call(this, options);
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
}

test('app asset renames held by a branch switch stay paused after a reopen, and sync within a second of the locked branch returning', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n', 'pic.png': PNG }, git: true });
  rig.git('branch', 'side');
  expect(await rig.renameAsset('pic.png', 'moved.png')).toBe(true);
  rig.git('checkout', '-q', 'side');
  rig.passesTake(2_000);
  await rig.files.reconcile();

  const passesBeforeReopen = rig.passes.length;
  await rig.reopen();
  expect(rig.passes.length).toBeGreaterThan(passesBeforeReopen);
  expect(rig.passes.at(-1)?.fenced?.reasons).toEqual([
    'mismatch@.:refs/heads/main:refs/heads/side',
  ]);
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(false);

  rig.git('checkout', '-q', 'main');
  const before = rig.passStarts.length;
  rig.advance(1_000);
  await rig.settle();
  expect(rig.passStarts.length).toBeGreaterThan(before);
  expect(await exists(join(rig.folder, 'moved.png'))).toBe(true);
  expect(rig.errors).toEqual([]);
});

test('a page held while a second hard link to it sits outside the folder waits like a quiet folder, and syncs within a second of that link going, with no folder event', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n' } });
  const note = join(rig.folder, 'note.md');
  const outside = join(rig.folder, '..', 'outside.md');
  rig.passesTake(2_000);
  await link(note, outside);
  await nativeSubscriptionOn(rig.folder).deliver([{ path: note, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.heldNames).toEqual([
    { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
  ]);

  await rig.expectNextPassIn(30_000);
  expect(rig.passes.at(-1)?.heldNames).toEqual([
    { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
  ]);

  await rm(outside);
  await rig.expectNextPassIn(1_000);
  expect(rig.passes.at(-1)?.heldNames).toBeUndefined();
  expect(rig.passes.at(-1)?.held).toBeUndefined();
  expect(await rig.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Note\n',
  });
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

function saveOutsideOnceDuringProjection(path: string): void {
  const readSnapshot = LocalProjectionJournal.readSnapshot;
  let saved = false;
  vi.spyOn(LocalProjectionJournal, 'readSnapshot').mockImplementation(async (db, ticket) => {
    if (ticket.relPath === 'note.md' && !saved) {
      saved = true;
      await writeFile(path, '# Saved outside during projection\n');
    }
    return readSnapshot.call(LocalProjectionJournal, db, ticket);
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
}

test('a projection conflict met by an outside save is taken in by one full pass at once, with no folder event, and keeps both versions', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n' } });
  const note = join(rig.folder, 'note.md');
  rig.passesTake(2_000);
  saveOutsideOnceDuringProjection(note);
  const passesBefore = rig.passes.length;
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Edited in the app\n');
  await until(async () => {
    const text = await readFile(note, 'utf8');
    return (
      text.includes('# Saved outside during projection') && text.includes('# Edited in the app')
    );
  }, 'both versions on disk');
  await rig.settle();

  expect(rig.passes.slice(passesBefore).map((pass) => pass.projection.conflicts)).toEqual([[]]);
  await rig.expectNextPassIn(30_000);
  expect(rig.errors).toEqual([]);
});

test('a projection conflict still standing after its re-check waits like a quiet folder', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n' } });
  rig.passesTake(2_000);
  await rig.recordProjectionConflict(storedDocumentPath('note.md'));
  await rig.writeThroughApp(storedDocumentPath('note.md'), '# Edited in the app\n');
  await until(
    async () => rig.passes.at(-1)?.projection.conflicts.length === 1,
    'the pass whose projection finds the conflict',
  );
  await rig.settle();

  await rig.expectNextPassIn(1_000);
  expect(rig.passes.at(-1)?.projection.conflicts).toHaveLength(1);
  await rig.expectNextPassIn(30_000);
  expect(rig.passes.at(-1)?.projection.conflicts).toHaveLength(1);
  expect(rig.errors).toEqual([]);
});

test('a file at the path of an unwritten app page waits like a quiet folder while the page keeps that name, and is taken in shortly after the page is renamed in the app', async () => {
  const rig = await openRig({ files: { 'b.md': '# B\n' } });
  const created = join(rig.folder, 'new.md');
  rig.passesTake(2_000);
  await writeFile(created, '# Created outside\n');
  expect(
    await rig.storage.docRegistry.createSeeded(
      storedDocumentPath('new.md'),
      attribution,
      stageFileContent(undefined, '# Typed in the app\n'),
    ),
  ).toMatchObject({ ok: true });
  const typed = rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  await nativeSubscriptionOn(rig.folder).deliver([{ path: created, type: 'create' }]);
  await rig.settle();
  expect(rig.passes.at(-1)).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });

  await rig.expectNextPassIn(30_000);
  expect(rig.passes.at(-1)).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });

  expect(
    await rig.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('new.md'),
      to: storedDocumentPath('typed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await rig.expectNextPassIn(250);
  expect(rig.passes.at(-1)?.namespaceChanges).toEqual([]);
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('typed.md'))).toBe(typed);
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).not.toBe(typed);
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).toBeDefined();
  expect(await readFile(created, 'utf8')).toBe('# Created outside\n');
  expect(rig.errors).toEqual([]);
});

test('a page renamed in the app while a pass is under way still lets the file at its old name in shortly after that pass', async () => {
  const rig = await openRig({ files: { 'b.md': '# B\n' } });
  const created = join(rig.folder, 'new.md');
  rig.passesTake(2_000);
  await writeFile(created, '# Created outside\n');
  expect(
    await rig.storage.docRegistry.createSeeded(
      storedDocumentPath('new.md'),
      attribution,
      stageFileContent(undefined, '# Typed in the app\n'),
    ),
  ).toMatchObject({ ok: true });
  const typed = rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  await nativeSubscriptionOn(rig.folder).deliver([{ path: created, type: 'create' }]);
  await rig.settle();
  expect(rig.passes.at(-1)).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });

  duringNextPass(rig, async () => {
    expect(
      await rig.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('new.md'),
        to: storedDocumentPath('typed.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
  });
  await rig.expectNextPassIn(30_000);
  expect(rig.passes.at(-1)).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('typed.md'))).toBe(typed);

  await rig.expectNextPassIn(250);
  expect(rig.passes.at(-1)?.namespaceChanges).toEqual([]);
  expect(rig.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).not.toBe(typed);
  expect(await readFile(created, 'utf8')).toBe('# Created outside\n');
  expect(rig.errors).toEqual([]);
});

test('a folder whose only hold is a page rewritten as invalid UTF-8 is walked only by safety passes', async () => {
  const rig = await openRig({ files: { 'note.md': '# Note\n', 'latin.md': '# Cafe\n' } });
  const [started] = rig.passStarts;
  const latin = join(rig.folder, 'latin.md');
  await writeFile(latin, Uint8Array.from([0x23, 0x20, 0x43, 0x61, 0x66, 0xe9, 0x0a]));
  await nativeSubscriptionOn(rig.folder).deliver([{ path: latin, type: 'update' }]);
  await rig.settle();
  expect(rig.passes.at(-1)?.unreadable).toEqual(['latin.md']);
  rig.passesTake(2_000);

  await rig.expectNextPassAfter(5_000, [started, started, started + 5_000]);
  await rig.expectNextPassAfter(30_000, [started, started, started + 5_000, started + 37_000]);
  expect(rig.passes.at(-1)?.unreadable).toEqual(['latin.md']);
  expect(rig.errors).toEqual([]);
});
