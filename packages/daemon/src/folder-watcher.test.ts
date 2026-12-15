import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fsPromises, { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { FSWatcher } from 'chokidar';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { RelevanceToken } from './activity-settler.ts';
import { type AssetId, parkingPath, type RelPath } from './asset-model.ts';
import { resolveDocTarget } from './doc-target.ts';
import type { ReadRefusal } from './folder-escape.ts';
import { createFolderRouter, createFolderScope, scopedRouter } from './folder-scope.ts';
import {
  type AssetTouchSignals,
  type FolderEvent,
  type FolderWatcherConfig,
  type FolderWatcherHandle,
  type RawEventKind,
  startFolderWatcherWithBackend,
  type WatcherIntake,
} from './folder-watcher.ts';
import { nameRouter } from './lane.ts';
import { createDaemonLogger } from './logger.ts';

const startFolderWatcher = (config: FolderWatcherConfig) =>
  startFolderWatcherWithBackend(config, { kind: 'chokidar' });

const HOLDBACK_MS = 100;

const scripted = vi.hoisted(() => ({
  active: false,
  watcher: null as FSWatcher | null,
  realWatchers: [] as FSWatcher[],
  registrationError: null as Error | null,
  prepareNative: (_watcher: FSWatcher) => {},
}));

vi.mock('chokidar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('chokidar')>();
  const watch: typeof actual.watch = (paths, options) => {
    if (!scripted.active) {
      const watcher = actual.watch(paths, options);
      scripted.realWatchers.push(watcher);
      scripted.prepareNative(watcher);
      if (scripted.registrationError !== null) {
        const error = scripted.registrationError;
        scripted.registrationError = null;
        queueMicrotask(() => watcher.emit('error', error));
      }
      return watcher;
    }
    scripted.watcher = new actual.FSWatcher(options);
    return scripted.watcher;
  };
  return { ...actual, watch };
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor: condition not met within timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function arrived(event: FolderEvent, relPath: string): boolean {
  return (event.kind === 'add' || event.kind === 'change') && event.relPath === relPath;
}

async function startLiveWatcher(
  config: FolderWatcherConfig,
): Promise<Awaited<ReturnType<typeof startFolderWatcher>>> {
  const probes = new Set<string>();
  let live = false;
  const handle = await startFolderWatcher({
    ...config,
    onBatch: (batch) => {
      if (batch.some((event) => probes.has(event.relPath))) live = true;
      const own = batch.filter((event) => !probes.has(event.relPath));
      return live && own.length > 0 ? config.onBatch(own) : undefined;
    },
    onAssetTouch: (relPaths, unlinked) => {
      if (live) config.onAssetTouch(relPaths, unlinked);
    },
  });
  for (let attempt = 0; !live; attempt++) {
    if (attempt === 50) {
      await handle.close();
      throw new Error('the watcher never reported a probe write');
    }
    const probe = `watch-probe-${attempt}.md`;
    probes.add(probe);
    writeFileSync(join(config.folder, probe), 'probe');
    const deadline = Date.now() + (config.holdbackMs ?? HOLDBACK_MS) + 200;
    while (!live && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return handle;
}

const READMITTED_PROBE_ATTEMPTS = 20;

async function untilReportedLive(
  path: string,
  reported: (content: string) => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < READMITTED_PROBE_ATTEMPTS; attempt++) {
    const content = `readmitted probe ${attempt}`;
    writeFileSync(path, content);
    const deadline = Date.now() + HOLDBACK_MS + 200;
    while (Date.now() < deadline) {
      if (reported(content)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`the watcher never reported a write to ${path}`);
}

describe('startFolderWatcher', () => {
  let folder: string;
  let outside: string;
  let handles: FolderWatcherHandle[];
  let dirs: string[];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-watch-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-watchout-')));
    handles = [];
    dirs = [folder, outside];
  });

  afterEach(async () => {
    scripted.active = false;
    scripted.watcher = null;
    scripted.registrationError = null;
    for (const handle of handles) await handle.close();
    scripted.realWatchers.length = 0;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  async function start(opts?: { ignored?: FolderWatcherConfig['ignored'] }): Promise<{
    batches: FolderEvent[][];
    events: () => FolderEvent[];
    touches: string[][];
    unlinked: string[][];
  }> {
    const batches: FolderEvent[][] = [];
    const touches: string[][] = [];
    const unlinked: string[][] = [];
    const handle = await startLiveWatcher({
      folder,
      holdbackMs: HOLDBACK_MS,
      ignored: opts?.ignored,
      router: nameRouter,
      onBatch: (batch) => {
        batches.push([...batch]);
      },
      onAssetTouch: (relPaths, gone) => {
        touches.push([...relPaths]);
        unlinked.push([...gone]);
      },
    });
    handles.push(handle);
    return { batches, events: () => batches.flat(), touches, unlinked };
  }

  test.skipIf(process.platform === 'win32')(
    'a folder that disappears is let go of within the event that shows it, so no native watch is left for the runtime to re-arm, and it is reported gone',
    async () => {
      const nativeWatches = () =>
        process.getActiveResourcesInfo().filter((name) => name === 'FSEventWrap').length;
      const before = nativeWatches();
      const atEvent: { closed: boolean; watched: number }[] = [];
      scripted.prepareNative = (watcher) => {
        queueMicrotask(() =>
          watcher.on('raw', () => {
            if (!existsSync(folder))
              atEvent.push({
                closed: watcher.closed,
                watched: Object.keys(watcher.getWatched()).length,
              });
          }),
        );
      };
      try {
        let gone = 0;
        const handle = await startLiveWatcher({
          folder,
          holdbackMs: HOLDBACK_MS,
          router: nameRouter,
          onBatch: () => {},
          onAssetTouch: () => {},
          onFolderGone: () => {
            gone += 1;
          },
        });
        handles.push(handle);
        expect(nativeWatches()).toBeGreaterThan(before);
        const away = `${folder}-away`;
        dirs.push(away);
        renameSync(folder, away);
        writeFileSync(join(away, 'watch-probe-0.md'), 'written after the folder moved away');
        await waitFor(() => gone === 1);
        expect(atEvent[0]).toEqual({ closed: true, watched: 0 });
        await waitFor(() => nativeWatches() === before);
        expect(gone).toBe(1);
      } finally {
        scripted.prepareNative = () => {};
      }
    },
  );

  test('a new file is delivered in a batch carrying its content', async () => {
    const { events } = await start();
    writeFileSync(join(folder, 'note.md'), '# Hello');
    await waitFor(() => events().some((e) => arrived(e, 'note.md')));
    expect(events().find((e) => arrived(e, 'note.md'))).toMatchObject({
      relPath: 'note.md',
      content: '# Hello',
    });
  });

  test('a new file the system reports as an add and then a change in one window is delivered as the change, carrying its content', async () => {
    const { events } = await start();
    const native = scripted.realWatchers.at(-1);
    native?.once('add', (path) => {
      native.emit('change', path);
    });
    writeFileSync(join(folder, 'split.md'), '# Split');
    await waitFor(() => events().some((e) => arrived(e, 'split.md')));
    expect(events().find((e) => e.relPath === 'split.md')).toMatchObject({
      kind: 'change',
      relPath: 'split.md',
      content: '# Split',
    });
  });

  test('registration prunes ignored trees and refresh restores subsequent watcher edits', async () => {
    for (let index = 0; index < 24; index++) {
      mkdirSync(join(folder, `ignored/branch-${index}`), { recursive: true });
      writeFileSync(join(folder, `ignored/branch-${index}/note.md`), '# Excluded');
    }
    mkdirSync(join(folder, '.next/cache'), { recursive: true });
    mkdirSync(join(folder, 'nested/.openknowledge'), { recursive: true });
    writeFileSync(join(folder, 'nested/.openknowledge/config.yml'), 'version: 1\n');
    writeFileSync(join(folder, '.gitignore'), 'ignored/\n');
    const scope = createFolderScope(folder);
    const batches: FolderEvent[][] = [];
    let rescans = 0;
    const handle = await startFolderWatcher({
      folder,
      holdbackMs: HOLDBACK_MS,
      router: scopedRouter(nameRouter, scope),
      createIgnored: () => {
        const snapshot = scope.createDiscoverySnapshot();
        return (path, _absolute, directory) =>
          scope.watcherExcluded(path) || (directory === true && snapshot.isDirExcluded(path));
      },
      onRescan: () => {
        rescans++;
      },
      onBatch: (batch) => {
        batches.push([...batch]);
      },
      onAssetTouch: () => {},
    });
    handles.push(handle);
    const hasRegistrations = (path: string) => {
      const watcher = scripted.realWatchers.at(-1);
      if (watcher === undefined) throw new Error('no real watcher was registered');
      return Object.keys(watcher.getWatched()).some(
        (registered) =>
          registered === join(folder, path) || registered.startsWith(`${join(folder, path)}/`),
      );
    };
    for (const excluded of ['ignored', '.next', 'nested'])
      expect(hasRegistrations(excluded)).toBe(false);
    writeFileSync(join(folder, '.gitignore'), '');
    expect(await handle.refresh()).toBe(true);
    expect(hasRegistrations('ignored')).toBe(true);
    expect(rescans).toBe(1);
    await untilReportedLive(join(folder, 'ignored/branch-0/note.md'), (content) =>
      batches.flat().some((event) => 'content' in event && event.content === content),
    );
    for (const content of ['# First admitted edit', '# Second admitted edit']) {
      writeFileSync(join(folder, 'ignored/branch-0/note.md'), content);
      await waitFor(() =>
        batches.flat().some((event) => 'content' in event && event.content === content),
      );
    }
    writeFileSync(join(folder, '.gitignore'), 'ignored/\n');
    expect(await handle.refresh()).toBe(true);
    expect(hasRegistrations('ignored')).toBe(false);
    expect(rescans).toBe(2);
    writeFileSync(join(folder, 'ignored/branch-0/note.md'), '# Excluded again');
    writeFileSync(join(folder, 'control.md'), '# Registration control');
    await waitFor(() => batches.flat().some((event) => event.relPath === 'control.md'));
    expect(
      batches.flat().some((event) => 'content' in event && event.content === '# Excluded again'),
    ).toBe(false);
  });

  test('periodic registration refresh readmits a subtree without receiving a policy-file event', async () => {
    mkdirSync(join(folder, 'generated'));
    writeFileSync(join(folder, 'generated/note.md'), '# Initially excluded');
    let excluded = true;
    let rescans = 0;
    const batches: FolderEvent[][] = [];
    const handle = await startFolderWatcher({
      folder,
      router: nameRouter,
      refreshIntervalMs: 20,
      createIgnored: () => {
        const snapshot = excluded;
        return (path, _absolute, directory) =>
          directory === true && path === 'generated' && snapshot;
      },
      onBatch: (batch) => {
        batches.push([...batch]);
      },
      onAssetTouch: () => {},
      onRescan: () => {
        rescans++;
      },
    });
    handles.push(handle);
    expect(scripted.realWatchers).toHaveLength(1);
    excluded = false;
    await waitFor(() => rescans === 1);
    expect(scripted.realWatchers).toHaveLength(2);
    await untilReportedLive(join(folder, 'generated/note.md'), (content) =>
      batches.flat().some((event) => 'content' in event && event.content === content),
    );
    writeFileSync(join(folder, 'generated/note.md'), '# Admitted by periodic refresh');
    await waitFor(() =>
      batches
        .flat()
        .some((event) => 'content' in event && event.content === '# Admitted by periodic refresh'),
    );
  });

  test('a saved ignore-file event readmits a subtree before the periodic fallback', async () => {
    mkdirSync(join(folder, 'generated'));
    writeFileSync(join(folder, 'generated/note.md'), '# Initially excluded');
    writeFileSync(join(folder, '.gitignore'), 'generated/\n');
    const scope = createFolderScope(folder);
    const batches: FolderEvent[][] = [];
    let rescans = 0;
    const handle = await startLiveWatcher({
      folder,
      router: scopedRouter(nameRouter, scope),
      refreshIntervalMs: 60_000,
      createIgnored: () => {
        const snapshot = scope.createDiscoverySnapshot();
        return (path, _absolute, directory) =>
          scope.watcherExcluded(path) || (directory === true && snapshot.isDirExcluded(path));
      },
      onBatch: (batch) => {
        batches.push([...batch]);
      },
      onAssetTouch: () => {},
      onRescan: () => {
        rescans++;
      },
    });
    handles.push(handle);
    writeFileSync(join(folder, '.gitignore'), '');
    await waitFor(() => rescans === 1);
    await untilReportedLive(join(folder, 'generated/note.md'), (content) =>
      batches.flat().some((event) => 'content' in event && event.content === content),
    );
    writeFileSync(join(folder, 'generated/note.md'), '# Readmitted by saved policy');
    await waitFor(() =>
      batches
        .flat()
        .some((event) => 'content' in event && event.content === '# Readmitted by saved policy'),
    );
    expect(rescans).toBe(1);
    expect(batches.flat()).toContainEqual(
      expect.objectContaining({ content: '# Readmitted by saved policy' }),
    );
  });

  test.for(['explicit', 'ignore-file', 'periodic'] as const)(
    'a failed %s policy refresh keeps the healthy watcher and delivers admitted edits',
    async (trigger) => {
      const policy = join(outside, 'policy');
      writeFileSync(policy, 'excluded');
      mkdirSync(join(folder, 'excluded'));
      writeFileSync(join(folder, 'excluded/note.md'), '# Withheld');
      const batches: FolderEvent[][] = [];
      const errors: unknown[] = [];
      const logs: string[] = [];
      const handle = await startLiveWatcher({
        folder,
        router: nameRouter,
        holdbackMs: HOLDBACK_MS,
        refreshIntervalMs: trigger === 'periodic' ? 20 : 60_000,
        createIgnored: () => {
          const excluded = readFileSync(policy, 'utf8');
          return (path, _absolute, directory) => directory === true && path === excluded;
        },
        onBatch: (batch) => {
          batches.push([...batch]);
        },
        onAssetTouch: () => {},
        onError: (error) => errors.push(error),
        logger: createDaemonLogger('watch-registration-test', {
          level: 'warn',
          destination: {
            write: (line: string) => {
              logs.push(line);
            },
          },
        }),
      });
      handles.push(handle);
      rmSync(policy);
      symlinkSync('policy', policy);
      if (trigger === 'explicit') await expect(handle.refresh()).resolves.toBe(false);
      if (trigger === 'ignore-file') writeFileSync(join(folder, '.gitignore'), 'excluded/\n');
      writeFileSync(join(folder, 'control.md'), '# Admitted during policy failure');
      await waitFor(() => logs.some((line) => line.includes('folder.registration-unavailable')));
      await waitFor(() => batches.flat().some((event) => event.relPath === 'control.md'));
      expect(errors).toEqual([]);
      expect(logs.filter((line) => line.includes('folder.registration-unavailable'))).toHaveLength(
        1,
      );
      expect(logs.join('')).not.toContain(outside);
      expect(logs.join('')).not.toContain(policy);
      await handle.close();
    },
  );

  test('a replacement watcher error preserves the active registration and retries readmission', async () => {
    mkdirSync(join(folder, 'generated'));
    writeFileSync(join(folder, 'generated/note.md'), '# Withheld');
    let excluded = true;
    let rescans = 0;
    const batches: FolderEvent[][] = [];
    const errors: unknown[] = [];
    const logs: string[] = [];
    const handle = await startLiveWatcher({
      folder,
      router: nameRouter,
      refreshIntervalMs: 60_000,
      createIgnored: () => {
        const snapshot = excluded;
        return (path, _absolute, directory) =>
          directory === true && path === 'generated' && snapshot;
      },
      onBatch: (batch) => {
        batches.push([...batch]);
      },
      onAssetTouch: () => {},
      onRescan: () => {
        rescans++;
      },
      onError: (error) => errors.push(error),
      logger: createDaemonLogger('replacement-registration-test', {
        level: 'warn',
        destination: {
          write: (line: string) => {
            logs.push(line);
          },
        },
      }),
    });
    handles.push(handle);
    excluded = false;
    scripted.registrationError = Object.assign(new Error('SYNTHETIC-PRIVATE /private/watch'), {
      code: 'EMFILE',
    });
    await expect(handle.refresh()).resolves.toBe(false);
    expect(errors).toEqual([]);
    expect(scripted.realWatchers[0]?.closed).toBe(false);
    expect(scripted.realWatchers[1]?.closed).toBe(true);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0] ?? '')).toMatchObject({
      event: 'folder.registration-unavailable',
      cause: 'EMFILE',
    });
    expect(logs.join('')).not.toContain('SYNTHETIC-PRIVATE');
    writeFileSync(join(folder, 'control.md'), '# Healthy registration');
    await waitFor(() => batches.flat().some((event) => event.relPath === 'control.md'));
    await expect(handle.refresh()).resolves.toBe(true);
    expect(rescans).toBe(1);
    await untilReportedLive(join(folder, 'generated/note.md'), (content) =>
      batches.flat().some((event) => 'content' in event && event.content === content),
    );
    writeFileSync(join(folder, 'generated/note.md'), '# Readmitted after registration retry');
    await waitFor(() =>
      batches
        .flat()
        .some(
          (event) =>
            'content' in event && event.content === '# Readmitted after registration retry',
        ),
    );
    expect(scripted.realWatchers[0]?.closed).toBe(true);
  });

  describe('registration refresh forgets removed directories and preserves surviving excluded boundaries', () => {
    let restorations: Array<() => void>;
    let statWork: Promise<unknown>[];
    let releaseStat: () => void;

    beforeEach(() => {
      restorations = [];
      statWork = [];
      releaseStat = () => {};
    });

    afterEach(async () => {
      for (const restore of restorations.toReversed()) restore();
      releaseStat();
      await Promise.allSettled(statWork);
    });

    test.for(['natural', 'stat-before-removal', 'stat-after-removal'] as const)(
      '%s schedule',
      async (schedule, { signal }) => {
        const waitForGate = (promise: Promise<void>, premise: string): Promise<void> =>
          new Promise((resolve, reject) => {
            const abort = () => {
              console.error(`Forced ${schedule} schedule cancelled while waiting for ${premise}`);
              reject(signal.reason);
            };
            if (signal.aborted) {
              abort();
              return;
            }
            signal.addEventListener('abort', abort, { once: true });
            void promise.then(
              () => {
                signal.removeEventListener('abort', abort);
                resolve();
              },
              (error: unknown) => {
                signal.removeEventListener('abort', abort);
                reject(error);
              },
            );
          });
        const removed = ['admitted-0', 'admitted-1', 'admitted-2', 'excluded-removed'];
        const excluded = new Set(['excluded-removed', 'excluded-surviving']);
        for (const path of [...removed, 'excluded-surviving']) {
          mkdirSync(join(folder, path));
          writeFileSync(join(folder, path, 'note.md'), '# Synthetic directory churn');
        }
        const registrationMaps = new Set<Map<unknown, unknown>>();
        const set = Map.prototype.set;
        Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
          if (
            (typeof key === 'string' &&
              resolve(key) === join(folder, 'excluded-removed') &&
              value === 'excluded-removed') ||
            (typeof key === 'string' &&
              resolve(key) === join(folder, 'excluded-surviving') &&
              value === 'excluded-surviving')
          )
            registrationMaps.add(this);
          return set.call(this, key, value);
        };
        restorations.push(() => {
          Map.prototype.set = set;
        });

        const batches: FolderEvent[][] = [];
        const handle = await startLiveWatcher({
          folder,
          router: nameRouter,
          createIgnored: () => {
            const ownExcluded = new Set(excluded);
            return (path, _absolute, directory) => {
              return directory === true && ownExcluded.has(path);
            };
          },
          onBatch: (batch) => {
            batches.push([...batch]);
          },
          onAssetTouch: () => {},
        });
        handles.push(handle);
        Map.prototype.set = set;
        expect(registrationMaps.size).toBe(1);
        const [cache] = registrationMaps;
        if (cache === undefined) throw new Error('the exclusion registration was not observed');
        expect(cache.size).toBe(2);
        const cachedPath = (path: string) =>
          [...cache.keys()].find((key) => typeof key === 'string' && resolve(key) === path);
        for (const path of excluded) expect(cache.get(cachedPath(join(folder, path)))).toBe(path);
        const watcher = scripted.realWatchers.at(-1);
        if (watcher === undefined) throw new Error('the native watcher was not created');
        for (const path of ['admitted-0', 'admitted-1', 'admitted-2']) {
          expect(
            [...watcher._closers.keys()].some((key) => resolve(key) === join(folder, path)),
          ).toBe(true);
          expect(
            [...watcher._closers.keys()].some(
              (key) => resolve(key) === join(folder, path, 'note.md'),
            ),
          ).toBe(true);
        }

        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const removedByContinuation = Promise.withResolvers<void>();
        let statReleased = false;
        const heldDirectory = join(folder, 'admitted-2');
        const heldFile = join(heldDirectory, 'note.md');
        if (schedule !== 'natural') {
          releaseStat = release.resolve;
          const stat = fsPromises.stat;
          const observedStat = vi.spyOn(fsPromises, 'stat').mockImplementation((...args) => {
            const work = (async () => {
              try {
                return await stat(...args);
              } catch (error) {
                if (
                  typeof args[0] === 'string' &&
                  resolve(args[0]) === heldFile &&
                  error instanceof Error &&
                  'code' in error &&
                  error.code === 'ENOENT'
                ) {
                  held.resolve();
                  await release.promise;
                }
                throw error;
              }
            })();
            statWork.push(work);
            return work;
          });
          syncBuiltinESMExports();
          restorations.push(() => {
            observedStat.mockRestore();
            syncBuiltinESMExports();
          });
          const remove = watcher._remove.bind(watcher);
          const observedRemove = vi
            .spyOn(watcher, '_remove')
            .mockImplementation((directory, item, isDirectory) => {
              const result = remove(directory, item, isDirectory);
              if (resolve(directory) === heldDirectory && item === 'note.md' && statReleased)
                removedByContinuation.resolve();
              return result;
            });
          restorations.push(() => observedRemove.mockRestore());
          rmSync(heldFile);
          await waitForGate(held.promise, 'the held file stat to reject with ENOENT');
          if (schedule === 'stat-before-removal') {
            statReleased = true;
            release.resolve();
            await waitForGate(
              removedByContinuation.promise,
              'the released stat removal continuation',
            );
            await Promise.allSettled(statWork);
          }
        }
        for (const path of removed) rmSync(join(folder, path), { recursive: true });
        await waitFor(
          () => batches.flat().filter((event) => event.kind === 'unlinkDir').length >= 3,
        );
        if (schedule === 'stat-after-removal') {
          await waitFor(
            () =>
              ![...(watcher._throttled.get('remove')?.keys() ?? [])].some(
                (key) => resolve(key) === heldFile,
              ),
          );
          statReleased = true;
          release.resolve();
          await waitForGate(
            removedByContinuation.promise,
            'the released stat removal continuation',
          );
          expect(
            Object.keys(watcher.getWatched()).some((key) => resolve(key) === heldDirectory),
            'late stat must recreate the removed parent metadata key',
          ).toBe(true);
        }
        expect(await handle.refresh()).toBe(false);
        for (const path of removed) {
          const directory = join(folder, path);
          const active = scripted.realWatchers.flatMap((native) =>
            [...native._closers.keys()].filter(
              (registered) =>
                resolve(registered) === directory ||
                resolve(registered).startsWith(`${directory}${sep}`),
            ),
          );
          expect(active, `native subscription premise for removed ${path}`).toEqual([]);
          expect(cachedPath(directory) !== undefined).toBe(false);
        }
        expect(cache.get(cachedPath(join(folder, 'excluded-surviving')))).toBe(
          'excluded-surviving',
        );
        excluded.delete('excluded-surviving');
        expect(await handle.refresh()).toBe(true);
        await untilReportedLive(join(folder, 'excluded-surviving/note.md'), (content) =>
          batches.flat().some((event) => 'content' in event && event.content === content),
        );
        writeFileSync(
          join(folder, 'excluded-surviving/note.md'),
          '# Surviving boundary readmitted',
        );
        await waitFor(() =>
          batches
            .flat()
            .some(
              (event) => 'content' in event && event.content === '# Surviving boundary readmitted',
            ),
        );
      },
    );
  });

  test('an asset path goes to the asset hook on add and delete, and neither it nor an out-of-scope neighbour becomes a folder event', async () => {
    const { events, touches } = await start();
    writeFileSync(join(folder, 'photo.png'), Buffer.from([0x89, 0x50, 0xff, 0xfe]));
    writeFileSync(join(folder, '.envrc'), 'export TOKEN=abc\n');
    writeFileSync(join(folder, 'note.md'), '# Beside');
    await waitFor(() => events().some((e) => e.relPath === 'note.md') && touches.length > 0);
    rmSync(join(folder, 'photo.png'));
    await waitFor(() => touches.length > 1);

    expect(touches).toEqual([['photo.png'], ['photo.png']]);
    expect([...new Set(events().map((e) => e.relPath))]).toEqual(['note.md']);
  });

  test('a deleted asset is reported as unlinked, while one an editor saves by renaming a new file over it is only touched', async () => {
    const { touches, unlinked } = await start();
    writeFileSync(join(folder, 'saved.png'), 'A');
    writeFileSync(join(folder, 'deleted.png'), 'A');
    await waitFor(() => ['saved.png', 'deleted.png'].every((p) => touches.flat().includes(p)));
    const seeded = touches.length;

    writeFileSync(join(outside, 'saved.png'), 'B');
    renameSync(join(outside, 'saved.png'), join(folder, 'saved.png'));
    await waitFor(() => touches.slice(seeded).flat().includes('saved.png'));
    rmSync(join(folder, 'deleted.png'));
    await waitFor(() => touches.slice(seeded).flat().includes('deleted.png'));

    expect(unlinked.flat()).toEqual(['deleted.png']);
  });

  test('an asset deleted and then put back within one batch is touched but not reported as unlinked', async () => {
    scripted.active = true;
    const touches: Array<{ relPaths: string[]; unlinked: string[] }> = [];
    const started = startFolderWatcher({
      folder,
      holdbackMs: HOLDBACK_MS,
      router: nameRouter,
      onBatch: () => {},
      onAssetTouch: (relPaths, unlinked) => {
        touches.push({ relPaths: [...relPaths], unlinked: [...unlinked] });
      },
    });
    const watcher = scripted.watcher;
    if (watcher === null) throw new Error('the watcher was not created through chokidar');
    watcher.emit('ready');
    handles.push(await started);

    watcher.emit('unlink', join(folder, 'shot.png'));
    watcher.emit('add', join(folder, 'shot.png'));
    watcher.emit('unlink', join(folder, 'gone.png'));
    await waitFor(() => touches.length > 0);

    expect(touches).toEqual([{ relPaths: ['shot.png', 'gone.png'], unlinked: ['gone.png'] }]);
  });

  test('a decision recorder hears each event the watcher dispatches or drops, and why, and a link inside the folder is dropped before its target is resolved', async () => {
    scripted.active = true;
    writeFileSync(join(folder, 'note.md'), '# Note');
    writeFileSync(join(outside, 'secret.md'), '# Secret');
    symlinkSync(join(outside, 'secret.md'), join(folder, 'escape.md'));
    symlinkSync('note.md', join(folder, 'alias.md'));
    const decisions: Array<[string, string, string]> = [];
    const dispatched: string[] = [];
    const started = startFolderWatcher({
      folder,
      holdbackMs: HOLDBACK_MS,
      router: nameRouter,
      onBatch: (batch) => {
        for (const event of batch) dispatched.push(event.relPath);
      },
      onAssetTouch: (relPaths) => dispatched.push(...relPaths),
      onDecision: (decision, kind, path) => decisions.push([decision, kind, path]),
    });
    const watcher = scripted.watcher;
    if (watcher === null) throw new Error('the watcher was not created through chokidar');
    watcher.emit('ready');
    handles.push(await started);

    watcher.emit('add', join(folder, 'note.md'));
    watcher.emit('add', join(folder, 'photo.png'));
    watcher.emit('add', join(folder, '.env'));
    watcher.emit('add', join(folder, 'escape.md'));
    watcher.emit('add', join(folder, 'alias.md'));
    watcher.emit('change', join(folder, 'vanished.md'));
    watcher.emit('addDir', join(folder, 'drafts'));
    await waitFor(() => decisions.length === 7);

    expect(decisions).toEqual([
      ['dispatched', 'add', join(folder, 'note.md')],
      ['dispatched', 'add', join(folder, 'photo.png')],
      ['drop-filter-excluded', 'add', join(folder, '.env')],
      ['drop-symlink-escape', 'add', join(folder, 'escape.md')],
      ['drop-link', 'add', join(folder, 'alias.md')],
      ['drop-read-failed', 'change', join(folder, 'vanished.md')],
      ['dispatched', 'addDir', join(folder, 'drafts')],
    ]);
    expect(dispatched).toContain('note.md');
    expect(dispatched).not.toContain('alias.md');
  });

  async function scriptedDecisions(
    readDocument?: FolderWatcherConfig['readDocument'],
  ): Promise<{ watcher: FSWatcher; decisions: Array<[string, string, string]> }> {
    scripted.active = true;
    const decisions: Array<[string, string, string]> = [];
    const started = startFolderWatcher({
      folder,
      holdbackMs: HOLDBACK_MS,
      router: nameRouter,
      onBatch: () => {},
      onAssetTouch: () => {},
      onDecision: (decision, kind, path) => decisions.push([decision, kind, path]),
      ...(readDocument === undefined ? {} : { readDocument }),
    });
    const watcher = scripted.watcher;
    if (watcher === null) throw new Error('the watcher was not created through chokidar');
    watcher.emit('ready');
    handles.push(await started);
    return { watcher, decisions };
  }

  test('a path whose resolution fails, such as a symlink cycle, is recorded as a stat failure', async () => {
    symlinkSync(join(folder, 'loop-b.md'), join(folder, 'loop-a.md'));
    symlinkSync(join(folder, 'loop-a.md'), join(folder, 'loop-b.md'));
    const { watcher, decisions } = await scriptedDecisions();

    watcher.emit('change', join(folder, 'loop-a.md'));
    await waitFor(() => decisions.length === 1);

    expect(decisions).toEqual([['drop-stat-failed', 'change', join(folder, 'loop-a.md')]]);
  });

  test('a refused read is recorded as a stat failure for a non-file or cycle, else as an escape', async () => {
    const refusals: Record<string, ReadRefusal> = {
      'directory.md': 'not-a-file',
      'cycle.md': 'symlink-cycle',
      'alias.md': 'symlink-alias',
    };
    const { watcher, decisions } = await scriptedDecisions(async (relPath) => {
      const refusal = refusals[relPath];
      if (refusal === undefined) throw new Error(`unexpected read of ${relPath}`);
      return { target: { kind: 'refused', refusal } };
    });

    for (const relPath of Object.keys(refusals)) watcher.emit('add', join(folder, relPath));
    await waitFor(() => decisions.length === 3);

    expect(decisions).toEqual([
      ['drop-stat-failed', 'add', join(folder, 'directory.md')],
      ['drop-stat-failed', 'add', join(folder, 'cycle.md')],
      ['drop-symlink-escape', 'add', join(folder, 'alias.md')],
    ]);
  });

  test.each(['routing', 'reading', 'undetermined'] as const)(
    'an unavailable policy during %s withholds its entry and delivers healthy watcher siblings',
    async (stage) => {
      scripted.active = true;
      mkdirSync(join(folder, 'private'));
      writeFileSync(join(folder, 'private/note.md'), 'SYNTHETIC-PRIVATE-WATCHER');
      writeFileSync(join(folder, 'control.md'), 'SYNTHETIC-CONTROL-WATCHER');
      writeFileSync(join(folder, 'control.png'), 'SYNTHETIC-ASSET-WATCHER');
      const scope = createFolderScope(folder);
      const discovery = scope.createDiscoverySnapshot();
      const router = scopedRouter(createFolderRouter(folder, discovery), discovery);
      if (stage !== 'routing') expect(router.route('private/note.md').lane).toBe('document');
      else mkdirSync(join(folder, 'private/.gitignore'));
      const batches: FolderEvent[][] = [];
      const touches: string[] = [];
      const errors: unknown[] = [];
      const readBodies: string[] = [];
      const started = startFolderWatcher({
        folder,
        holdbackMs: HOLDBACK_MS,
        router,
        createDiscoveryRouter: () => {
          if (batches.length === 0) return router;
          const next = scope.createDiscoverySnapshot();
          return scopedRouter(createFolderRouter(folder, next), next);
        },
        readDocument: async (relPath) => {
          if (stage !== 'routing' && relPath === 'private/note.md' && batches.length === 0)
            mkdirSync(join(folder, 'private/.gitignore'), { recursive: true });
          const admission = scope.documentAdmission(relPath);
          if (admission.kind === 'unavailable') {
            if (stage === 'undetermined')
              return { target: { kind: 'undetermined', cause: admission.error } };
            throw admission.error;
          }
          if (admission.kind === 'excluded') throw new Error('The path is excluded');
          readBodies.push(relPath);
          return { target: await resolveDocTarget(folder, relPath) };
        },
        onBatch: (batch) => {
          batches.push([...batch]);
        },
        onAssetTouch: (paths) => {
          touches.push(...paths);
        },
        onEntryError: (error) => {
          errors.push(error);
        },
      });
      const watcher = scripted.watcher;
      if (watcher === null) throw new Error('the watcher was not created through chokidar');
      watcher.emit('ready');
      handles.push(await started);
      for (const path of ['private/note.md', 'control.md', 'control.png'])
        watcher.emit('change', join(folder, path));
      await waitFor(() => batches.length > 0 && touches.length > 0);
      expect(batches.flat()).toMatchObject([
        { relPath: 'control.md', content: 'SYNTHETIC-CONTROL-WATCHER' },
      ]);
      expect(touches).toEqual(['control.png']);
      expect(readBodies).toEqual(['control.md']);
      expect(errors).toHaveLength(1);
      rmSync(join(folder, 'private/.gitignore'), { recursive: true });
      watcher.emit('change', join(folder, 'private/note.md'));
      await waitFor(() => batches.flat().some((event) => event.relPath === 'private/note.md'));
      expect(batches.flat()).toMatchObject([
        { relPath: 'control.md' },
        { relPath: 'private/note.md', content: 'SYNTHETIC-PRIVATE-WATCHER' },
      ]);
    },
  );

  test('an unreadable entry stays off the legacy fatal-error callback and recovers after a bounded warning', async () => {
    scripted.active = true;
    writeFileSync(join(folder, 'private.md'), '# Synthetic private entry');
    writeFileSync(join(folder, 'control.md'), '# Healthy sibling');
    let unreadable = true;
    let serialized = '';
    const errors: unknown[] = [];
    const batches: FolderEvent[][] = [];
    const started = startFolderWatcher({
      folder,
      holdbackMs: HOLDBACK_MS,
      router: nameRouter,
      readDocument: async (relPath) => ({
        target:
          unreadable && relPath === 'private.md'
            ? {
                kind: 'undetermined',
                cause: Object.assign(new Error(`SYNTHETIC-PRIVATE ${folder}/private.md`), {
                  code: 'EMFILE',
                }),
              }
            : await resolveDocTarget(folder, relPath),
      }),
      onBatch: (batch) => {
        batches.push([...batch]);
      },
      onAssetTouch: () => {},
      onError: (error) => errors.push(error),
      logger: createDaemonLogger('watcher-entry-test', {
        level: 'warn',
        destination: {
          write: (chunk: string) => {
            serialized += chunk;
          },
        },
      }),
    });
    const watcher = scripted.watcher;
    if (watcher === null) throw new Error('the watcher was not created through chokidar');
    watcher.emit('ready');
    handles.push(await started);
    watcher.emit('change', join(folder, 'private.md'));
    watcher.emit('change', join(folder, 'private.md'));
    watcher.emit('change', join(folder, 'control.md'));
    await waitFor(() => batches.length > 0);
    expect(errors).toEqual([]);
    expect(batches.flat()).toMatchObject([{ relPath: 'control.md' }]);
    expect(serialized).not.toContain('SYNTHETIC-PRIVATE');
    expect(serialized).not.toContain(folder);
    expect(
      serialized
        .trim()
        .split('\n')
        .map((row) => JSON.parse(row)),
    ).toMatchObject([{ event: 'folder.entry-unavailable', cause: 'EMFILE' }]);
    unreadable = false;
    watcher.emit('change', join(folder, 'private.md'));
    await waitFor(() => batches.flat().some((event) => event.relPath === 'private.md'));
    expect(errors).toEqual([]);
  });

  test('rapid changes in one window arrive as a single batch, not one callback per event', async () => {
    const { batches, events } = await start();
    writeFileSync(join(folder, 'a.md'), 'A');
    writeFileSync(join(folder, 'b.md'), 'B');
    writeFileSync(join(folder, 'c.md'), 'C');
    const names = ['a.md', 'b.md', 'c.md'];
    await waitFor(() => names.every((name) => events().some((e) => arrived(e, name))));
    const arrivals = batches.map((batch) =>
      names.filter((name) => batch.some((e) => arrived(e, name))),
    );
    const adds = batches.map((batch) =>
      batch.filter((e) => e.kind === 'add').map((e) => e.relPath),
    );
    expect(arrivals[0]).toEqual(names);
    expect(adds.slice(1).flat()).toEqual([]);
    expect(new Set(events().map((e) => e.relPath))).toEqual(new Set(['a.md', 'b.md', 'c.md']));
  });

  test('a rename delivers the unlink and add in the same batch so they are pairable', async () => {
    const { batches, events } = await start();
    const oldPath = join(folder, 'old.md');
    writeFileSync(oldPath, 'BODY');
    await waitFor(() => events().some((e) => arrived(e, 'old.md')));
    const afterSeed = batches.length;

    renameSync(oldPath, join(folder, 'new.md'));
    const isRenameBatch = (batch: FolderEvent[]): boolean =>
      batch.some((e) => e.kind === 'unlink' && e.relPath === 'old.md') &&
      batch.some((e) => arrived(e, 'new.md'));
    await waitFor(() => batches.slice(afterSeed).some(isRenameBatch));
    expect(batches.slice(afterSeed).some(isRenameBatch)).toBe(true);
  });

  test('a symlink escaping the folder is refused and its content never read', async () => {
    const secret = join(outside, 'secret.md');
    writeFileSync(secret, 'SECRET-EXTERNAL');
    const { events } = await start();

    symlinkSync(secret, join(folder, 'evil.md'));
    writeFileSync(join(folder, 'safe.md'), 'safe body');
    await waitFor(() => events().some((e) => arrived(e, 'safe.md')));

    expect(events().some((e) => e.relPath === 'evil.md')).toBe(false);
    expect(events().some((e) => 'content' in e && e.content.includes('SECRET'))).toBe(false);
  });

  test('paths excluded by the ignore predicate produce no events', async () => {
    const { events } = await start({ ignored: (rel) => rel === 'skip.md' });
    writeFileSync(join(folder, 'skip.md'), 'ignored');
    writeFileSync(join(folder, 'keep.md'), 'kept');
    await waitFor(() => events().some((e) => arrived(e, 'keep.md')));
    expect(events().some((e) => e.relPath === 'skip.md')).toBe(false);
  });

  test('a throwing batch handler is reported to onError and the watch survives it', async () => {
    const reported: Array<{ err: unknown; context: string }> = [];
    const seen: string[] = [];
    let failNext = true;
    const handle = await startLiveWatcher({
      folder,
      holdbackMs: HOLDBACK_MS,
      router: nameRouter,
      onAssetTouch: () => {},
      onBatch: (batch) => {
        if (failNext) {
          failNext = false;
          throw new Error('settlement blew up');
        }
        for (const event of batch) seen.push(event.relPath);
      },
      onError: (err, context) => {
        reported.push({ err, context });
      },
    });
    handles.push(handle);

    writeFileSync(join(folder, 'boom.md'), 'first');
    await waitFor(() => reported.length === 1);
    expect(reported[0]?.context).toBe('batch-handler');
    expect((reported[0]?.err as Error | undefined)?.message).toBe('settlement blew up');

    writeFileSync(join(folder, 'after.md'), 'second');
    await waitFor(() => seen.includes('after.md'));
  });

  test('a parked asset is a lane path: it surfaces as an asset touch, not as a filtered temp', async () => {
    const { touches } = await start();
    const parked = parkingPath(
      'photo.png' as RelPath,
      'fc7eafdf-d0e5-425d-9597-baad8629afd4' as AssetId,
    );
    writeFileSync(join(folder, parked), 'PARKED');
    await waitFor(() => touches.flat().includes(parked));
    expect(touches.flat()).toEqual([parked]);
  });

  test("the daemon's own atomic-write tmp files never surface as events", async () => {
    const { events } = await start();
    writeFileSync(join(folder, `note.md.tmp.${crypto.randomUUID()}`), 'TMP CONTENT');
    writeFileSync(join(folder, 'real.md'), 'real');
    await waitFor(() => events().some((e) => arrived(e, 'real.md')));
    expect(events().some((e) => e.relPath.includes('.tmp.'))).toBe(false);
  });

  interface RecordingIntake extends WatcherIntake {
    readonly signalled: Array<{ kind: RawEventKind; relPath: string; token: RelevanceToken }>;
    readonly settled: Array<{ token: RelevanceToken; verdict: 'relevant' | 'irrelevant' }>;
    overflows: number;
  }

  function recordingIntake(): RecordingIntake {
    let next = 0;
    const intake: RecordingIntake = {
      signalled: [],
      settled: [],
      overflows: 0,
      signal(kind, relPath) {
        next += 1;
        const token: RelevanceToken = { generation: next, observedAtMs: next };
        intake.signalled.push({ kind, relPath, token });
        return token;
      },
      settle(signals, verdict) {
        for (const token of signals) intake.settled.push({ token, verdict });
      },
      overflow() {
        intake.overflows += 1;
      },
    };
    return intake;
  }

  async function scriptedIntake(options: {
    readonly intake: RecordingIntake;
    readonly onBatch?: FolderWatcherConfig['onBatch'];
    readonly onAssetTouch?: FolderWatcherConfig['onAssetTouch'];
    readonly maxPendingPaths?: number;
  }): Promise<{ watcher: FSWatcher; handle: FolderWatcherHandle }> {
    scripted.active = true;
    const started = startFolderWatcher({
      folder,
      holdbackMs: HOLDBACK_MS,
      router: nameRouter,
      onBatch: options.onBatch ?? (() => {}),
      onAssetTouch: options.onAssetTouch ?? (() => {}),
      intake: options.intake,
      ...(options.maxPendingPaths === undefined
        ? {}
        : { maxPendingPaths: options.maxPendingPaths }),
    });
    const watcher = scripted.watcher;
    if (watcher === null) throw new Error('the watcher was not created through chokidar');
    watcher.emit('ready');
    const handle = await started;
    handles.push(handle);
    return { watcher, handle };
  }

  test('signals a batch handler leaves unresolved are settled as relevant once it returns, so none can leak', async () => {
    const intake = recordingIntake();
    const { watcher } = await scriptedIntake({ intake, onBatch: () => {} });
    watcher.emit('unlink', join(folder, 'dropped.md'));
    const token = intake.signalled[0]?.token;
    await waitFor(() => intake.settled.length === 1);
    expect(intake.settled).toEqual([{ token, verdict: 'relevant' }]);
  });

  test('every raw event signals the intake synchronously, before any read or batch', async () => {
    const intake = recordingIntake();
    const batches: FolderEvent[][] = [];
    writeFileSync(join(folder, 'note.md'), '# Note');
    const { watcher } = await scriptedIntake({
      intake,
      onBatch: (batch) => {
        batches.push([...batch]);
      },
    });
    watcher.emit('add', join(folder, 'note.md'));
    watcher.emit('addDir', join(folder, 'drafts'));
    expect(intake.signalled.map(({ kind, relPath }) => `${kind}:${relPath}`)).toEqual([
      'add:note.md',
      'addDir:drafts',
    ]);
    expect(batches).toEqual([]);
    await waitFor(() => batches.length === 1);
    const delivered = batches[0] ?? [];
    expect(delivered.find((event) => event.relPath === 'note.md')?.signals).toEqual([
      intake.signalled[0]?.token,
    ]);
    expect(delivered.find((event) => event.relPath === 'drafts')?.signals).toEqual([
      intake.signalled[1]?.token,
    ]);
  });

  test('excluded paths settle irrelevant, unreadable ones settle relevant, and assets hand their signals on', async () => {
    const intake = recordingIntake();
    writeFileSync(join(outside, 'secret.md'), '# Secret');
    symlinkSync(join(outside, 'secret.md'), join(folder, 'escape.md'));
    const touched: AssetTouchSignals[] = [];
    const { watcher } = await scriptedIntake({
      intake,
      onAssetTouch: (_relPaths, _unlinked, signals) => {
        if (signals !== undefined) touched.push(signals);
      },
    });
    watcher.emit('add', join(folder, '._setup.exe'));
    watcher.emit('add', join(folder, 'escape.md'));
    watcher.emit('change', join(folder, 'vanished.md'));
    watcher.emit('add', join(folder, 'photo.png'));
    await waitFor(() => intake.settled.length === 4 && touched.length === 1);
    const verdictOf = (relPath: string) => {
      const token = intake.signalled.find((entry) => entry.relPath === relPath)?.token;
      return intake.settled.find((entry) => entry.token === token)?.verdict;
    };
    expect(verdictOf('._setup.exe')).toBe('irrelevant');
    expect(verdictOf('escape.md')).toBe('irrelevant');
    expect(verdictOf('vanished.md')).toBe('relevant');
    expect(verdictOf('photo.png')).toBe('relevant');
    expect(touched[0]?.get('photo.png' as RelPath)).toEqual([
      intake.signalled.find((entry) => entry.relPath === 'photo.png')?.token,
    ]);
  });

  test('repeated events for one path coalesce into one delivered event that carries every signal', async () => {
    const intake = recordingIntake();
    const batches: FolderEvent[][] = [];
    writeFileSync(join(folder, 'busy.md'), 'v3');
    const { watcher } = await scriptedIntake({
      intake,
      onBatch: (batch) => {
        batches.push([...batch]);
      },
    });
    watcher.emit('add', join(folder, 'busy.md'));
    watcher.emit('change', join(folder, 'busy.md'));
    watcher.emit('change', join(folder, 'busy.md'));
    await waitFor(() => batches.length === 1);
    expect(batches[0]?.map((event) => `${event.kind}:${event.relPath}`)).toEqual([
      'change:busy.md',
    ]);
    expect(batches[0]?.[0]?.signals).toHaveLength(3);
  });

  test.each(['file', 'directory'])(
    'an edit survives a coalesced public change notification from a watched %s',
    async (watched) => {
      const intake = recordingIntake();
      const batches: FolderEvent[][] = [];
      const note = join(folder, 'note.md');
      writeFileSync(note, '# First');
      const { watcher } = await scriptedIntake({
        intake,
        onBatch: (batch) => {
          batches.push([...batch]);
        },
      });

      watcher.emit('change', note);
      await waitFor(() =>
        batches.flat().some((event) => 'content' in event && event.content === '# First'),
      );

      writeFileSync(note, '# Second');
      watcher.emit('raw', 'change', 'note.md', {
        watchedPath: watched === 'file' ? note : folder,
      });
      await waitFor(() =>
        batches.flat().some((event) => 'content' in event && event.content === '# Second'),
      );

      expect(batches.flat().at(-1)).toMatchObject({
        kind: 'change',
        relPath: 'note.md',
        content: '# Second',
      });
    },
  );

  test.each(['file', 'directory'])(
    'a rename invalidation delivers an edit from a watched %s',
    async (watched) => {
      const intake = recordingIntake();
      const batches: FolderEvent[][] = [];
      const note = join(folder, 'note.md');
      writeFileSync(note, '# First');
      const { watcher } = await scriptedIntake({
        intake,
        onBatch: (batch) => {
          batches.push([...batch]);
        },
      });
      watcher.emit('change', note);
      await waitFor(() =>
        batches.flat().some((event) => 'content' in event && event.content === '# First'),
      );
      writeFileSync(note, '# Second');
      watcher.emit('raw', 'rename', 'note.md', {
        watchedPath: watched === 'file' ? note : folder,
      });
      await waitFor(() =>
        batches.flat().some((event) => 'content' in event && event.content === '# Second'),
      );
      expect(batches.flat().at(-1)).toMatchObject({
        kind: 'change',
        relPath: 'note.md',
        content: '# Second',
      });
    },
  );

  test.each(['file', 'directory'])(
    'a moved file creates no activity from a raw rename on its watched %s',
    async (watched) => {
      const intake = recordingIntake();
      const note = join(folder, 'note.md');
      const moved = join(folder, 'moved.md');
      writeFileSync(note, '# Before move');
      const { watcher } = await scriptedIntake({ intake });
      const details = { watchedPath: watched === 'file' ? note : folder };

      watcher.emit('change', note);
      watcher.emit('raw', 'rename', 'note.md', details);
      expect(intake.signalled.map(({ kind, relPath }) => `${kind}:${relPath}`)).toEqual([
        'change:note.md',
        'change:note.md',
      ]);

      renameSync(note, moved);
      expect(await resolveDocTarget(folder, 'note.md')).toMatchObject({ kind: 'absent' });
      expect(readFileSync(moved, 'utf8')).toBe('# Before move');
      watcher.emit('raw', 'rename', 'note.md', details);

      expect(intake.signalled.map(({ kind, relPath }) => `${kind}:${relPath}`)).toEqual([
        'change:note.md',
        'change:note.md',
      ]);
    },
  );

  test.each(['file', 'directory'])(
    'native %s invalidations deliver an edit while public changes are held',
    async (watched) => {
      const note = join(folder, 'note.md');
      writeFileSync(note, '# Before');
      const { events } = await start();
      writeFileSync(note, '# First');
      await waitFor(() =>
        events().some((event) => 'content' in event && event.content === '# First'),
      );
      expect(events().at(-1)).toMatchObject({ kind: 'change', content: '# First' });

      const owned = scripted.realWatchers.at(-1);
      if (owned === undefined) throw new Error('the native watcher was not created');
      const originalEmit = owned.emit;
      const watchedPath = watched === 'file' ? note : folder;
      let heldChanges = 0;
      let rawFrames = 0;
      const nativeFrames: unknown[][] = [];
      owned.emit = new Proxy(originalEmit, {
        apply(target, receiver, args) {
          if (args[0] === 'change') {
            heldChanges++;
            return false;
          }
          if (args[0] === 'raw') {
            const details: unknown = args[3];
            if (
              typeof details !== 'object' ||
              details === null ||
              !('watchedPath' in details) ||
              typeof details.watchedPath !== 'string' ||
              resolve(details.watchedPath) !== watchedPath
            )
              return false;
            rawFrames++;
            nativeFrames.push(args.slice(1));
          }
          return Reflect.apply(target, receiver, args);
        },
      });
      try {
        expect(owned.emit('change', note)).toBe(false);
        expect(heldChanges).toBe(1);
        writeFileSync(note, '# Second delivered through native input');
        await waitFor(() =>
          events().some(
            (event) =>
              'content' in event && event.content === '# Second delivered through native input',
          ),
        );
        expect(rawFrames).toBeGreaterThan(0);
        expect(events().at(-1)).toMatchObject({
          kind: 'change',
          relPath: 'note.md',
          content: '# Second delivered through native input',
        });
      } catch (cause) {
        throw new Error(`Native ${watched} events: ${JSON.stringify(nativeFrames)}`, { cause });
      } finally {
        owned.emit = originalEmit;
      }
    },
  );

  test('pending raw paths are bounded: past the bound they collapse into one overflow and settle relevant', async () => {
    const intake = recordingIntake();
    const batches: FolderEvent[][] = [];
    const { watcher } = await scriptedIntake({
      intake,
      maxPendingPaths: 3,
      onBatch: (batch) => {
        batches.push([...batch]);
      },
    });
    for (const name of ['a', 'b', 'c', 'd', 'e'])
      watcher.emit('unlink', join(folder, `${name}.md`));
    expect(intake.overflows).toBe(1);
    const dropped = intake.signalled.slice(0, 3).map((entry) => entry.token);
    expect(intake.settled).toEqual(dropped.map((token) => ({ token, verdict: 'relevant' })));
    await waitFor(() => batches.length === 1);
    expect(batches[0]?.map((event) => event.relPath)).toEqual(['d.md', 'e.md']);
  });

  test('raw paths held by a slow batch handler count against the bound, and closing settles what was still pending', async () => {
    const intake = recordingIntake();
    const release = Promise.withResolvers<void>();
    const seen: string[] = [];
    const { watcher, handle } = await scriptedIntake({
      intake,
      maxPendingPaths: 3,
      onBatch: async (batch) => {
        seen.push(...batch.map((event) => event.relPath));
        await release.promise;
      },
    });
    watcher.emit('unlink', join(folder, 'first.md'));
    watcher.emit('unlink', join(folder, 'second.md'));
    await waitFor(() => seen.length === 2);
    watcher.emit('unlink', join(folder, 'third.md'));
    expect(intake.overflows).toBe(0);
    watcher.emit('unlink', join(folder, 'fourth.md'));
    expect(intake.overflows).toBe(1);
    const fourth = intake.signalled.at(-1)?.token;
    release.resolve();
    await handle.close();
    expect(intake.settled).toContainEqual({ token: fourth, verdict: 'relevant' });
  });

  describe('close drainage', () => {
    let releases: Array<() => void>;
    let work: Promise<unknown>[];
    let restorations: Array<() => void>;
    let failureHandles: FolderWatcherHandle[];
    let nativeClosures: Array<() => Promise<void>>;

    beforeEach(({ onTestFinished }) => {
      releases = [];
      work = [];
      restorations = [];
      failureHandles = [];
      nativeClosures = [];
      onTestFinished(() => {
        for (const restore of restorations) restore();
      });
    });

    afterEach(async () => {
      for (const release of releases) release();
      await Promise.allSettled(work);
      await nextTurn();
      for (const handle of failureHandles) await observeClose(handle).done;
      for (const close of nativeClosures) await close();
    });

    function hold() {
      const deferred = Promise.withResolvers<void>();
      releases.push(deferred.resolve);
      return deferred;
    }

    function track<T>(promise: Promise<T>): Promise<T> {
      work.push(promise);
      return promise;
    }

    async function startHeldWatcher(
      config: Pick<FolderWatcherConfig, 'onBatch'> &
        Partial<Pick<FolderWatcherConfig, 'readDocument' | 'onError' | 'onEntryError' | 'logger'>>,
    ) {
      scripted.active = true;
      const started = startFolderWatcher({
        folder,
        router: nameRouter,
        onAssetTouch: () => {},
        ...config,
      });
      const watcher = scripted.watcher;
      if (watcher === null) throw new Error('the watcher was not created through chokidar');
      watcher.emit('ready');
      const handle = await started;
      handles.push(handle);
      return { watcher, handle };
    }

    async function startOwnedNativeWatcher(config: FolderWatcherConfig, controlEvents = true) {
      scripted.active = false;
      const emitters = new Map<FSWatcher, (path: string) => boolean>();
      if (controlEvents) {
        const prepareNative = scripted.prepareNative;
        restorations.push(() => {
          scripted.prepareNative = prepareNative;
        });
        scripted.prepareNative = (owned) => {
          const originalEmit = owned.emit;
          const emit = originalEmit.bind(owned);
          emitters.set(owned, (path) => emit('change', path));
          owned.emit = new Proxy(originalEmit, {
            apply(target, receiver, args) {
              if (['add', 'change', 'unlink', 'addDir', 'unlinkDir'].includes(args[0]))
                return false;
              return Reflect.apply(target, receiver, args);
            },
          });
          restorations.push(() => {
            owned.emit = originalEmit;
          });
        };
      }
      const started = startFolderWatcher(config);
      const watcher = scripted.realWatchers.at(-1);
      if (watcher === undefined) throw new Error('the native watcher was not created');
      const close = watcher.close;
      nativeClosures.push(async () => {
        for (const owned of scripted.realWatchers) await close.call(owned);
      });
      const handle = await started;
      failureHandles.push(handle);
      return {
        watcher,
        handle,
        emitChange: (path: string) => {
          const emit = emitters.get(watcher);
          if (emit === undefined) throw new Error('controlled native input was not installed');
          return emit(path);
        },
      };
    }

    function observeClose(handle: FolderWatcherHandle) {
      const state: { settled: boolean; errors: unknown[] } = { settled: false, errors: [] };
      const done = handle.close().then(
        () => {
          state.settled = true;
        },
        (error: unknown) => {
          state.errors.push(error);
          state.settled = true;
        },
      );
      return { state, done };
    }

    async function startFailureWatcher(config: Parameters<typeof startHeldWatcher>[0]) {
      const started = await startHeldWatcher(config);
      handles = handles.filter((handle) => handle !== started.handle);
      failureHandles.push(started.handle);
      return started;
    }

    function observeUnhandled() {
      const errors: unknown[] = [];
      const onUnhandled = (error: unknown) => {
        errors.push(error);
      };
      process.on('unhandledRejection', onUnhandled);
      restorations.push(() => process.removeListener('unhandledRejection', onUnhandled));
      return errors;
    }

    function errorCauses(error: unknown): unknown[] {
      if (error instanceof AggregateError) {
        const nested: unknown[] = error.errors;
        return [error, ...nested.flatMap(errorCauses)];
      }
      if (error instanceof Error && error.cause !== undefined) {
        return [error, ...errorCauses(error.cause)];
      }
      return [error];
    }

    test('waits for an active document read before resolving close', async () => {
      writeFileSync(join(folder, 'note.md'), '# Held read');
      const release = hold();
      let entered = false;
      const batches: FolderEvent[][] = [];
      const { watcher, handle } = await startHeldWatcher({
        readDocument: (relPath) =>
          track(
            (async () => {
              entered = true;
              await release.promise;
              return { target: await resolveDocTarget(folder, relPath) };
            })(),
          ),
        onBatch: (batch) => {
          batches.push([...batch]);
        },
      });
      watcher.emit('change', join(folder, 'note.md'));
      await waitFor(() => entered);
      const closing = observeClose(handle);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      release.resolve();
      await waitFor(() => batches.length === 1);
      await closing.done;
      expect(closing.state.errors).toEqual([]);
      expect(batches.flat()).toMatchObject([
        { kind: 'change', relPath: 'note.md', content: '# Held read' },
      ]);
    });

    test('waits for an active batch callback before resolving close', async () => {
      writeFileSync(join(folder, 'note.md'), '# Held callback');
      const release = hold();
      let entered = false;
      const delivered: string[] = [];
      const { watcher, handle } = await startHeldWatcher({
        onBatch: (batch) =>
          track(
            (async () => {
              entered = true;
              await release.promise;
              delivered.push(...batch.map((event) => event.relPath));
            })(),
          ),
      });
      watcher.emit('change', join(folder, 'note.md'));
      await waitFor(() => entered);
      const closing = observeClose(handle);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      release.resolve();
      await Promise.allSettled(work);
      await closing.done;
      expect(closing.state.errors).toEqual([]);
      expect(delivered).toEqual(['note.md']);
    });

    test('waits for an earlier batch after a later batch has completed', async () => {
      writeFileSync(join(folder, 'first.md'), '# First');
      writeFileSync(join(folder, 'second.md'), '# Second');
      const first = hold();
      let firstPending = false;
      const delivered: FolderEvent[] = [];
      const { watcher, handle } = await startHeldWatcher({
        readDocument: (relPath) =>
          track(
            (async () => {
              if (relPath === 'first.md') {
                firstPending = true;
                await first.promise;
                firstPending = false;
              }
              return { target: await resolveDocTarget(folder, relPath) };
            })(),
          ),
        onBatch: (batch) => {
          delivered.push(...batch);
        },
      });
      watcher.emit('change', join(folder, 'first.md'));
      await waitFor(() => firstPending);
      watcher.emit('change', join(folder, 'second.md'));
      await waitFor(() => delivered.some((event) => event.relPath === 'second.md'));
      await nextTurn();
      expect(firstPending).toBe(true);
      expect(delivered).toMatchObject([
        { kind: 'change', relPath: 'second.md', content: '# Second' },
      ]);
      const closing = observeClose(handle);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      first.resolve();
      await waitFor(() => delivered.some((event) => event.relPath === 'first.md'));
      await closing.done;
      expect(closing.state.errors).toEqual([]);
      expect(delivered).toMatchObject([
        { kind: 'change', relPath: 'second.md', content: '# Second' },
        { kind: 'change', relPath: 'first.md', content: '# First' },
      ]);
    });

    test('waits for every overlapping batch after one callback fails', async () => {
      writeFileSync(join(folder, 'first.md'), '# First');
      writeFileSync(join(folder, 'second.md'), '# Second');
      const first = hold();
      const second = hold();
      let firstEntered = false;
      let secondEntered = false;
      let originalError: unknown;
      const reported: unknown[] = [];
      const delivered: string[] = [];
      const { watcher, handle } = await startHeldWatcher({
        onBatch: (batch) =>
          track(
            (async () => {
              if (batch.some((event) => event.relPath === 'first.md')) {
                firstEntered = true;
                await first.promise;
                try {
                  await readFile(join(folder, 'missing.md'), 'utf8');
                } catch (error) {
                  originalError = error;
                  throw error;
                }
              } else {
                secondEntered = true;
                await second.promise;
                delivered.push(...batch.map((event) => event.relPath));
              }
            })(),
          ),
        onError: (error) => {
          reported.push(error);
        },
      });
      watcher.emit('change', join(folder, 'first.md'));
      await waitFor(() => firstEntered);
      watcher.emit('change', join(folder, 'second.md'));
      await waitFor(() => secondEntered);
      const firstClose = observeClose(handle);
      const secondClose = observeClose(handle);
      await nextTurn();
      expect.soft([firstClose.state.settled, secondClose.state.settled]).toEqual([false, false]);
      first.resolve();
      await waitFor(() => reported.length === 1);
      await nextTurn();
      expect.soft([firstClose.state.settled, secondClose.state.settled]).toEqual([false, false]);
      second.resolve();
      await Promise.allSettled(work);
      await Promise.all([firstClose.done, secondClose.done]);
      expect(originalError).toMatchObject({ code: 'ENOENT' });
      expect(reported).toEqual([originalError]);
      expect(delivered).toEqual(['second.md']);
    });

    test('accounts for a held admission rejection before close settles', async () => {
      writeFileSync(join(folder, 'note.md'), '# Held admission');
      const release = hold();
      const originalError = Object.assign(new Error('document admission was denied'), {
        code: 'EACCES',
      });
      const reported: unknown[] = [];
      const unhandled: unknown[] = [];
      const onUnhandled = (error: unknown) => {
        if (error === originalError) unhandled.push(error);
      };
      process.on('unhandledRejection', onUnhandled);
      restorations.push(() => process.removeListener('unhandledRejection', onUnhandled));
      let entered = false;
      const { watcher, handle } = await startHeldWatcher({
        readDocument: () =>
          track(
            (async () => {
              entered = true;
              await release.promise;
              throw originalError;
            })(),
          ),
        onBatch: () => {},
        onEntryError: (error) => {
          reported.push(error);
        },
      });
      watcher.emit('change', join(folder, 'note.md'));
      await waitFor(() => entered);
      const closing = observeClose(handle);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      release.resolve();
      await Promise.allSettled(work);
      await closing.done;
      await nextTurn();
      expect.soft([...reported, ...closing.state.errors]).toContain(originalError);
      expect(unhandled).toEqual([]);
    });

    test('reports admission failures that settle before close starts', async () => {
      writeFileSync(join(folder, 'note.md'), '# Early admission');
      const release = hold();
      const originalError = Object.assign(new Error('document admission was denied'), {
        code: 'EACCES',
      });
      const reported: unknown[] = [];
      const unhandled = observeUnhandled();
      let entered = false;
      const { watcher, handle } = await startFailureWatcher({
        readDocument: () =>
          track(
            (async () => {
              entered = true;
              await release.promise;
              throw originalError;
            })(),
          ),
        onBatch: () => {},
        onEntryError: (error) => {
          reported.push(error);
        },
      });
      watcher.emit('change', join(folder, 'note.md'));
      await waitFor(() => entered);
      release.resolve();
      await Promise.allSettled(work);
      await nextTurn();
      expect.soft(reported).toEqual([originalError]);
      expect.soft(unhandled).toEqual([]);
      await observeClose(handle).done;
    });

    test('drains a healthy batch after default entry reporting', async () => {
      writeFileSync(join(folder, 'denied.md'), '# Denied');
      writeFileSync(join(folder, 'healthy.md'), '# Healthy');
      const denied = hold();
      const healthy = hold();
      const originalError = Object.assign(new Error('document admission was denied'), {
        code: 'EACCES',
      });
      const unhandled = observeUnhandled();
      const logs: string[] = [];
      let deniedEntered = false;
      let healthyEntered = false;
      let deniedSettled = false;
      const delivered: string[] = [];
      const { watcher, handle } = await startFailureWatcher({
        logger: createDaemonLogger('watcher-drain-default-entry', {
          level: 'warn',
          destination: {
            write: (line: string) => {
              logs.push(line);
            },
          },
        }),
        readDocument: (relPath) =>
          track(
            (async () => {
              if (relPath === 'denied.md') {
                deniedEntered = true;
                await denied.promise;
                deniedSettled = true;
                throw originalError;
              }
              healthyEntered = true;
              await healthy.promise;
              return { target: await resolveDocTarget(folder, relPath) };
            })(),
          ),
        onBatch: (batch) => {
          delivered.push(...batch.map((event) => event.relPath));
        },
      });
      watcher.emit('change', join(folder, 'denied.md'));
      await waitFor(() => deniedEntered);
      watcher.emit('change', join(folder, 'healthy.md'));
      await waitFor(() => healthyEntered);
      const firstClose = observeClose(handle);
      const secondClose = observeClose(handle);
      denied.resolve();
      await waitFor(() => deniedSettled);
      await nextTurn();
      expect.soft([firstClose.state.settled, secondClose.state.settled]).toEqual([false, false]);
      healthy.resolve();
      await waitFor(() => delivered.length === 1);
      await Promise.all([firstClose.done, secondClose.done]);
      expect.soft(firstClose.state.errors).toEqual([]);
      expect.soft(secondClose.state.errors).toEqual([]);
      expect(logs.map((line) => JSON.parse(line))).toMatchObject([
        { event: 'folder.entry-unavailable', cause: 'EACCES' },
      ]);
      expect(delivered).toEqual(['healthy.md']);
      expect(unhandled).toEqual([]);
    });

    test('preserves batch and reporter failures until remaining work drains', async () => {
      writeFileSync(join(folder, 'first.md'), '# First');
      writeFileSync(join(folder, 'second.md'), '# Second');
      const first = hold();
      const second = hold();
      const unhandled = observeUnhandled();
      let firstEntered = false;
      let secondEntered = false;
      let batchError: unknown;
      let reporterError: unknown;
      const reported: unknown[] = [];
      const delivered: string[] = [];
      const { watcher, handle } = await startFailureWatcher({
        onBatch: (batch) =>
          track(
            (async () => {
              if (batch.some((event) => event.relPath === 'first.md')) {
                firstEntered = true;
                await first.promise;
                try {
                  await readFile(join(folder, 'batch-missing.md'), 'utf8');
                } catch (error) {
                  batchError = error;
                  throw error;
                }
              } else {
                secondEntered = true;
                await second.promise;
                delivered.push(...batch.map((event) => event.relPath));
              }
            })(),
          ),
        onError: (error) => {
          reported.push(error);
          try {
            readFileSync(join(folder, 'reporter-missing.md'), 'utf8');
          } catch (failure) {
            reporterError = failure;
            throw failure;
          }
        },
      });
      watcher.emit('change', join(folder, 'first.md'));
      await waitFor(() => firstEntered);
      watcher.emit('change', join(folder, 'second.md'));
      await waitFor(() => secondEntered);
      const closing = observeClose(handle);
      first.resolve();
      await waitFor(() => reporterError !== undefined);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      second.resolve();
      await Promise.allSettled(work);
      await closing.done;
      expect(batchError).toMatchObject({ code: 'ENOENT' });
      expect(reporterError).toMatchObject({ code: 'ENOENT' });
      expect(reported).toEqual([batchError]);
      expect.soft(closing.state.errors.flatMap(errorCauses)).toContain(batchError);
      expect.soft(closing.state.errors.flatMap(errorCauses)).toContain(reporterError);
      expect(delivered).toEqual(['second.md']);
      expect(unhandled).toEqual([]);
    });

    test('reports admission and reporter failures that settled before close once', async () => {
      writeFileSync(join(folder, 'note.md'), '# Settled admission');
      const release = hold();
      const originalError = Object.assign(new Error('document admission was denied'), {
        code: 'EACCES',
      });
      const unhandled = observeUnhandled();
      const reported: unknown[] = [];
      let reporterError: unknown;
      let entered = false;
      const { watcher, handle } = await startFailureWatcher({
        readDocument: () =>
          track(
            (async () => {
              entered = true;
              await release.promise;
              throw originalError;
            })(),
          ),
        onBatch: () => {},
        onEntryError: (error) => {
          reported.push(error);
          try {
            readFileSync(join(folder, 'entry-reporter-missing.md'), 'utf8');
          } catch (failure) {
            reporterError = failure;
            throw failure;
          }
        },
      });
      watcher.emit('change', join(folder, 'note.md'));
      await waitFor(() => entered);
      release.resolve();
      await Promise.allSettled(work);
      await nextTurn();
      expect(reporterError).toMatchObject({ code: 'ENOENT' });
      expect(reported).toEqual([originalError]);
      expect.soft(unhandled).toEqual([]);
      const closing = observeClose(handle);
      await closing.done;
      expect.soft(closing.state.errors.flatMap(errorCauses)).toContain(originalError);
      expect.soft(closing.state.errors.flatMap(errorCauses)).toContain(reporterError);
      const later = observeClose(handle);
      await later.done;
      expect(later.state.errors).toEqual([]);
      await nextTurn();
      expect(unhandled).toEqual([]);
    });

    test('waits for a started rescan that refreshes the watcher', async () => {
      mkdirSync(join(folder, 'generated'));
      writeFileSync(join(folder, 'generated/note.md'), '# Rescan');
      const release = hold();
      const unhandled = observeUnhandled();
      let excluded = true;
      let entered = false;
      let refreshed = false;
      let completed = false;
      const { handle } = await startOwnedNativeWatcher({
        folder,
        router: nameRouter,
        createIgnored: () => {
          const snapshot = excluded;
          return (path, _absolute, directory) =>
            directory === true && path === 'generated' && snapshot;
        },
        onBatch: () => {},
        onAssetTouch: () => {},
        onRescan: () =>
          track(
            (async () => {
              entered = true;
              await handle.refresh();
              refreshed = true;
              await release.promise;
              completed = true;
            })(),
          ),
      });
      excluded = false;
      expect(await handle.refresh()).toBe(true);
      await waitFor(() => refreshed);
      expect(entered).toBe(true);
      expect(completed).toBe(false);
      const closing = observeClose(handle);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      release.resolve();
      await Promise.allSettled(work);
      await closing.done;
      expect(completed).toBe(true);
      expect(closing.state.errors).toEqual([]);
      await nextTurn();
      expect(unhandled).toEqual([]);
    });

    test('owns rescan and reporter failures until close settles', async () => {
      mkdirSync(join(folder, 'generated'));
      const release = hold();
      const unhandled = observeUnhandled();
      const reported: unknown[] = [];
      let excluded = true;
      let entered = false;
      let rescanError: unknown;
      let reporterError: unknown;
      const { handle } = await startOwnedNativeWatcher({
        folder,
        router: nameRouter,
        createIgnored: () => {
          const snapshot = excluded;
          return (path, _absolute, directory) =>
            directory === true && path === 'generated' && snapshot;
        },
        onBatch: () => {},
        onAssetTouch: () => {},
        onRescan: () =>
          track(
            (async () => {
              entered = true;
              await release.promise;
              try {
                await readFile(join(folder, 'rescan-missing.md'), 'utf8');
              } catch (error) {
                rescanError = error;
                throw error;
              }
            })(),
          ),
        onError: (error) => {
          reported.push(error);
          try {
            readFileSync(join(folder, 'rescan-reporter-missing.md'), 'utf8');
          } catch (failure) {
            reporterError = failure;
            throw failure;
          }
        },
      });
      excluded = false;
      expect(await handle.refresh()).toBe(true);
      await waitFor(() => entered);
      const closing = observeClose(handle);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      release.resolve();
      await Promise.allSettled(work);
      await closing.done;
      await nextTurn();
      expect(rescanError).toMatchObject({ code: 'ENOENT' });
      expect(reporterError).toMatchObject({ code: 'ENOENT' });
      expect(reported).toEqual([rescanError]);
      expect.soft(closing.state.errors.flatMap(errorCauses)).toContain(rescanError);
      expect.soft(closing.state.errors.flatMap(errorCauses)).toContain(reporterError);
      expect(unhandled).toEqual([]);
    });

    test('closes a failed native registration on a later explicit close', async () => {
      writeFileSync(join(folder, 'note.md'), '# Native close');
      const release = hold();
      const unhandled = observeUnhandled();
      const delivered: string[] = [];
      let entered = false;
      let nativeRejected = false;
      const nativeFailure = await readFile(join(folder, 'native-close-missing.md'), 'utf8').then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(nativeFailure).toMatchObject({ code: 'ENOENT' });
      const { watcher, handle, emitChange } = await startOwnedNativeWatcher(
        {
          folder,
          router: nameRouter,
          onAssetTouch: () => {},
          onBatch: (batch) =>
            track(
              (async () => {
                entered = true;
                await release.promise;
                delivered.push(...batch.map((event) => event.relPath));
              })(),
            ),
        },
        true,
      );
      expect(watcher.getWatched()[folder]).toContain('note.md');
      const closes = vi.spyOn(watcher, 'close').mockImplementationOnce(() => {
        nativeRejected = true;
        return Promise.reject(nativeFailure);
      });
      restorations.push(() => closes.mockRestore());
      emitChange(join(folder, 'note.md'));
      await waitFor(() => entered);
      const first = observeClose(handle);
      const second = observeClose(handle);
      await waitFor(() => nativeRejected);
      await nextTurn();
      expect.soft([first.state.settled, second.state.settled]).toEqual([false, false]);
      release.resolve();
      await Promise.allSettled(work);
      await Promise.all([first.done, second.done]);
      expect(first.state.errors.flatMap(errorCauses)).toContain(nativeFailure);
      expect(second.state.errors.flatMap(errorCauses)).toContain(nativeFailure);
      expect(delivered).toEqual(['note.md']);
      expect(watcher.closed).toBe(false);
      const later = observeClose(handle);
      await later.done;
      expect.soft(later.state.errors).toEqual([]);
      expect.soft(watcher.closed).toBe(true);
      await nextTurn();
      expect(unhandled).toEqual([]);
    });

    test('settles a later close after native and reporter failures were reported', async () => {
      writeFileSync(join(folder, 'note.md'), '# Native and reporter close');
      const unhandled = observeUnhandled();
      const reported: unknown[] = [];
      let batchError: unknown;
      let reporterError: unknown;
      let nativeRejected = false;
      const nativeFailure = await readFile(join(folder, 'native-close-missing.md'), 'utf8').then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(nativeFailure).toMatchObject({ code: 'ENOENT' });
      const { watcher, handle, emitChange } = await startOwnedNativeWatcher(
        {
          folder,
          router: nameRouter,
          onAssetTouch: () => {},
          onBatch: async () => {
            try {
              await readFile(join(folder, 'batch-missing.md'), 'utf8');
            } catch (error) {
              batchError = error;
              throw error;
            }
          },
          onError: (error) => {
            reported.push(error);
            try {
              readFileSync(join(folder, 'reporter-missing.md'), 'utf8');
            } catch (failure) {
              reporterError = failure;
              throw failure;
            }
          },
        },
        true,
      );
      expect(watcher.getWatched()[folder]).toContain('note.md');
      const closes = vi.spyOn(watcher, 'close').mockImplementationOnce(() => {
        nativeRejected = true;
        return Promise.reject(nativeFailure);
      });
      restorations.push(() => closes.mockRestore());
      emitChange(join(folder, 'note.md'));
      await waitFor(() => reporterError !== undefined);
      const first = observeClose(handle);
      await first.done;
      expect(nativeRejected).toBe(true);
      expect(batchError).toMatchObject({ code: 'ENOENT' });
      expect(reporterError).toMatchObject({ code: 'ENOENT' });
      expect(reported).toEqual([batchError]);
      expect(first.state.errors.flatMap(errorCauses)).toEqual(
        expect.arrayContaining([batchError, reporterError, nativeFailure]),
      );
      expect(watcher.closed).toBe(false);
      const later = observeClose(handle);
      await later.done;
      expect(later.state.errors).toEqual([]);
      expect(watcher.closed).toBe(true);
      await nextTurn();
      expect(unhandled).toEqual([]);
    });

    test('drains a batch waiting for refresh before admission', async () => {
      mkdirSync(join(folder, 'generated'));
      writeFileSync(join(folder, '.gitignore'), '');
      writeFileSync(join(folder, 'note.md'), '# Refresh prefix');
      const retirement = hold();
      const admission = hold();
      const delivered: FolderEvent[] = [];
      const unhandled = observeUnhandled();
      let excluded = true;
      let retirementEntered = false;
      let readEntered = false;
      const { watcher, handle, emitChange } = await startOwnedNativeWatcher(
        {
          folder,
          router: nameRouter,
          createIgnored: () => {
            const snapshot = excluded;
            return (path, _absolute, directory) =>
              directory === true && path === 'generated' && snapshot;
          },
          onAssetTouch: () => {},
          onBatch: (batch) => {
            delivered.push(...batch);
          },
          readDocument: (relPath) =>
            track(
              (async () => {
                if (relPath === 'note.md') {
                  readEntered = true;
                  await admission.promise;
                }
                return { target: await resolveDocTarget(folder, relPath) };
              })(),
            ),
        },
        true,
      );
      expect(watcher.getWatched()[folder]).toEqual(
        expect.arrayContaining(['.gitignore', 'note.md']),
      );
      const nativeClose = watcher.close.bind(watcher);
      const closes = vi.spyOn(watcher, 'close').mockImplementation(() =>
        track(
          (async () => {
            retirementEntered = true;
            await retirement.promise;
            await nativeClose();
          })(),
        ),
      );
      restorations.push(() => closes.mockRestore());
      excluded = false;
      emitChange(join(folder, '.gitignore'));
      emitChange(join(folder, 'note.md'));
      await waitFor(() => retirementEntered);
      const closing = observeClose(handle);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      retirement.resolve();
      await waitFor(() => readEntered);
      await nextTurn();
      expect.soft(closing.state.settled).toBe(false);
      admission.resolve();
      await waitFor(() => delivered.some((event) => event.relPath === 'note.md'));
      await closing.done;
      expect(closing.state.errors).toEqual([]);
      expect(delivered).toHaveLength(2);
      expect(delivered).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'change', relPath: '.gitignore', content: '' }),
          expect.objectContaining({
            kind: 'change',
            relPath: 'note.md',
            content: '# Refresh prefix',
          }),
        ]),
      );
      await nextTurn();
      expect(unhandled).toEqual([]);
    });
  });
});
