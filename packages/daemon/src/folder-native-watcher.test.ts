import fs, {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  type WatchEventType,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { atomicTempPath } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { subscribeCoreFolderChanges } from './folder-core-watcher.ts';
import { openNativeFolderWatcher, type RegisteredFolderWatcher } from './folder-native-watcher.ts';
import { createFolderScope } from './folder-scope.ts';
import type { RawEventKind } from './folder-watcher.ts';

describe('native folder event admission', () => {
  let folder: string;
  let handles: RegisteredFolderWatcher[];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-native-folder-admission-')));
    handles = [];
  });

  afterEach(async () => {
    await Promise.all(handles.map((handle) => handle.close()));
    rmSync(folder, { recursive: true, force: true });
  });

  async function start(
    options: {
      ignored?: (relPath: string, directory: boolean | null) => boolean;
      maxPendingPaths?: number;
      excludedDirectories?: Map<string, string>;
      duringSubscribe?: (notify: (event: WatchEventType, filename: string | null) => void) => void;
      close?: () => Promise<void>;
    } = {},
  ) {
    const events: { kind: RawEventKind; relPath: string }[] = [];
    const errors: unknown[] = [];
    const excluded = options.excludedDirectories ?? new Map<string, string>();
    let recoveries = 0;
    let rootGones = 0;
    let send: (event: WatchEventType, filename: string | null) => void = () => {
      throw new Error('subscription is not registered');
    };
    let rescan: () => void = () => {
      throw new Error('subscription is not registered');
    };
    const subscribe: typeof subscribeCoreFolderChanges = async (coreOptions) => {
      send = coreOptions.onEvent;
      rescan = coreOptions.onRescan;
      options.duringSubscribe?.(send);
      return { close: options.close ?? (async () => {}) };
    };
    const handle = await openNativeFolderWatcher({
      folder,
      maxPendingPaths: options.maxPendingPaths ?? 16,
      excludedDirectories: excluded,
      ignored: (path, stats) => {
        const relPath = relative(folder, path).split('\\').join('/');
        const ignored = options.ignored?.(relPath, stats?.isDirectory() ?? null) ?? false;
        if (stats?.isDirectory()) {
          if (ignored) excluded.set(path, relPath);
          else excluded.delete(path);
        }
        return ignored;
      },
      onEvent: (kind, path) =>
        events.push({ kind, relPath: relative(folder, path).split('\\').join('/') }),
      onRecovery: () => {
        recoveries++;
      },
      onRootGone: () => {
        rootGones++;
      },
      onError: (error) => errors.push(error),
      subscribe,
    });
    handles.push(handle);
    return {
      handle,
      events,
      errors,
      excluded,
      send,
      rescan,
      recoveries: () => recoveries,
      rootGones: () => rootGones,
    };
  }

  test('known nested deletion keeps file and directory classifications after disk removal', async () => {
    mkdirSync(join(folder, 'nested', 'child'), { recursive: true });
    writeFileSync(join(folder, 'nested', 'child', 'note.md'), 'before');
    const fixture = await start();
    fixture.handle.activate?.();
    writeFileSync(join(folder, 'nested', 'child', 'note.md'), 'after');
    fixture.send('change', join('nested', 'child', 'note.md'));
    rmSync(join(folder, 'nested'), { recursive: true });
    fixture.send('rename', join('nested'));
    expect(fixture.events).toEqual([
      { kind: 'change', relPath: 'nested/child/note.md' },
      { kind: 'unlink', relPath: 'nested/child/note.md' },
      { kind: 'unlinkDir', relPath: 'nested/child' },
      { kind: 'unlinkDir', relPath: 'nested' },
    ]);
    expect(fixture.handle.getWatched()).toEqual({ [folder]: [] });
    expect(fixture.recoveries()).toBe(0);
    expect(fixture.errors).toEqual([]);
  });

  test('deleting one subtree preserves unrelated admitted and excluded boundaries', async () => {
    for (const path of ['removed/child', 'surviving/child', 'private[copy]/child']) {
      mkdirSync(join(folder, path), { recursive: true });
      writeFileSync(join(folder, path, 'note.md'), path);
    }
    const fixture = await start({
      ignored: (rel, directory) => directory === true && rel === 'private[copy]',
    });
    fixture.handle.activate?.();
    rmSync(join(folder, 'removed'), { recursive: true });
    fixture.send('rename', 'removed');
    expect(fixture.events).toEqual([
      { kind: 'unlink', relPath: 'removed/child/note.md' },
      { kind: 'unlinkDir', relPath: 'removed/child' },
      { kind: 'unlinkDir', relPath: 'removed' },
    ]);
    expect(fixture.handle.getWatched()).toEqual({
      [folder]: ['surviving'],
      [join(folder, 'surviving')]: ['child'],
      [join(folder, 'surviving/child')]: ['note.md'],
    });
    expect(fixture.excluded).toEqual(new Map([[join(folder, 'private[copy]'), 'private[copy]']]));
    fixture.send('change', join('surviving/child/note.md'));
    expect(fixture.events.at(-1)).toEqual({ kind: 'change', relPath: 'surviving/child/note.md' });
    expect(fixture.recoveries()).toBe(0);
    expect(fixture.errors).toEqual([]);
  });

  test('a child admitted before its parent notification is forgotten before authoritative recovery', async () => {
    const fixture = await start();
    fixture.handle.activate?.();
    mkdirSync(join(folder, 'late/child'), { recursive: true });
    writeFileSync(join(folder, 'late/child/note.md'), 'first');
    fixture.send('rename', join('late/child/note.md'));
    rmSync(join(folder, 'late'), { recursive: true });
    fixture.send('rename', 'late');
    expect(fixture.events).toEqual([{ kind: 'add', relPath: 'late/child/note.md' }]);
    expect(fixture.recoveries()).toBe(1);
    expect(fixture.handle.getWatched()).toEqual({ [folder]: [] });
    mkdirSync(join(folder, 'late/child'), { recursive: true });
    writeFileSync(join(folder, 'late/child/new.md'), 'second');
    fixture.send('rename', 'late');
    fixture.send('rename', join('late/child'));
    fixture.send('rename', join('late/child/new.md'));
    rmSync(join(folder, 'late'), { recursive: true });
    fixture.send('rename', 'late');
    expect(fixture.events.slice(-3)).toEqual([
      { kind: 'unlink', relPath: 'late/child/new.md' },
      { kind: 'unlinkDir', relPath: 'late/child' },
      { kind: 'unlinkDir', relPath: 'late' },
    ]);
    expect(fixture.handle.getWatched()).toEqual({ [folder]: [] });
    expect(fixture.recoveries()).toBe(1);
    expect(fixture.errors).toEqual([]);
  });

  test('one file deletion does not enumerate the excluded directory map used by policy refresh', async () => {
    const excluded = new Map<string, string>();
    for (let index = 0; index < 128; index++) mkdirSync(join(folder, `ignored-${index}`));
    writeFileSync(join(folder, 'removed.md'), 'removed');
    writeFileSync(join(folder, 'control.md'), 'control');
    const fixture = await start({
      excludedDirectories: excluded,
      ignored: (rel, directory) => directory === true && rel.startsWith('ignored-'),
    });
    fixture.handle.activate?.();
    let visited = 0;
    const keys = excluded.keys.bind(excluded);
    const observingKeys = vi.spyOn(excluded, 'keys').mockImplementation(() => {
      const iterator = keys();
      const next = iterator.next.bind(iterator);
      iterator.next = () => {
        const result = next();
        if (!result.done) visited++;
        return result;
      };
      return iterator;
    });
    onTestFinished(() => observingKeys.mockRestore());
    rmSync(join(folder, 'removed.md'));
    fixture.send('rename', 'removed.md');
    const visitedDuringDeletion = visited;
    expect(fixture.events).toEqual([{ kind: 'unlink', relPath: 'removed.md' }]);
    expect(excluded.size).toBe(128);
    expect(fixture.handle.getWatched()).toEqual({ [folder]: ['control.md'] });
    expect(visitedDuringDeletion).toBe(0);
    expect(fixture.recoveries()).toBe(0);
    expect(fixture.errors).toEqual([]);
  });

  test('ignored ancestors exclude descendants before event admission, including literal glob characters', async () => {
    for (const name of ['private', 'private[copy]']) {
      mkdirSync(join(folder, name, 'nested'), { recursive: true });
      writeFileSync(join(folder, name, 'nested', 'secret.md'), 'private bytes');
    }
    writeFileSync(join(folder, 'public.md'), 'public bytes');
    const fixture = await start({
      ignored: (rel, directory) => directory === true && ['private', 'private[copy]'].includes(rel),
    });
    fixture.handle.activate?.();
    for (const name of ['private', 'private[copy]']) {
      fixture.send('change', join(name, 'nested', 'secret.md'));
      rmSync(join(folder, name), { recursive: true });
      fixture.send('rename', join(name, 'nested', 'secret.md'));
    }
    fixture.send('change', join('public.md'));
    expect(fixture.events).toEqual([{ kind: 'change', relPath: 'public.md' }]);
    expect(fixture.excluded).toEqual(
      new Map([
        [join(folder, 'private'), 'private'],
        [join(folder, 'private[copy]'), 'private[copy]'],
      ]),
    );
    expect(Object.keys(fixture.handle.getWatched())).toEqual([folder]);
    expect(fixture.recoveries()).toBe(0);
  });

  test('cached excluded descendants avoid filesystem reads and follow the current ignore policy', async () => {
    mkdirSync(join(folder, 'private', 'nested'), { recursive: true });
    writeFileSync(join(folder, 'private', 'nested', 'note.md'), 'private bytes');
    let excluded = true;
    const fixture = await start({
      ignored: (rel, directory) => excluded && directory === true && rel === 'private',
    });
    fixture.handle.activate?.();
    const reads = vi.spyOn(fs, 'lstatSync');
    syncBuiltinESMExports();
    try {
      fixture.send('change', join('private', 'nested', 'note.md'));
      expect(fixture.events).toEqual([]);
      expect(fixture.recoveries()).toBe(0);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      syncBuiltinESMExports();
    }
    excluded = false;
    fixture.send('change', join('private', 'nested', 'note.md'));
    expect(fixture.events).toEqual([{ kind: 'change', relPath: 'private/nested/note.md' }]);
    expect(fixture.errors).toEqual([]);
  });

  test('unchanged directory invalidations keep precise child updates without declaring coverage lost', async () => {
    mkdirSync(join(folder, 'nested'));
    writeFileSync(join(folder, 'nested', 'note.md'), 'before');
    const fixture = await start();
    fixture.handle.activate?.();
    fixture.send('change', 'nested');
    writeFileSync(join(folder, 'nested', 'note.md'), 'after');
    fixture.send('change', join('nested', 'note.md'));
    fixture.send('rename', 'nested');
    expect(fixture.events).toEqual([{ kind: 'change', relPath: 'nested/note.md' }]);
    expect(fixture.recoveries()).toBe(0);
    expect(fixture.errors).toEqual([]);
  });

  test('a directory replaced at the same name still requests authoritative recovery', async () => {
    const path = join(folder, 'nested');
    mkdirSync(path);
    writeFileSync(join(path, 'note.md'), 'previous bytes');
    const before = lstatSync(path);
    const fixture = await start();
    fixture.handle.activate?.();
    renameSync(path, join(folder, 'held-previous-directory'));
    mkdirSync(path);
    const after = lstatSync(path);
    expect({ dev: after.dev, ino: after.ino }).not.toEqual({ dev: before.dev, ino: before.ino });
    fixture.send('change', 'nested');
    expect(fixture.recoveries()).toBe(1);
    expect(fixture.events).toEqual([]);
    expect(fixture.errors).toEqual([]);
  });

  test.for(['after', 'before'] as const)(
    'an event read failing for a reason other than permission %s activation reports the failure and recovers the tree',
    async (arrival) => {
      const looped = join(folder, 'looped');
      mkdirSync(looped);
      writeFileSync(join(looped, 'note.md'), 'readable bytes');
      const fixture = await start();
      if (arrival === 'before') fixture.send('change', join('looped', 'note.md'));
      else fixture.handle.activate?.();
      expect(fixture.recoveries()).toBe(0);
      rmSync(looped, { recursive: true });
      symlinkSync('looped', looped);
      if (arrival === 'before') fixture.handle.activate?.();
      else fixture.send('change', join('looped', 'note.md'));
      expect(fixture.errors).toEqual([expect.objectContaining({ code: 'ELOOP' })]);
      expect(fixture.recoveries()).toBe(1);
    },
  );

  test('unknown deleted entries and backend rescan requests recover without inventing a file kind', async () => {
    writeFileSync(join(folder, 'known.md'), 'known');
    const fixture = await start();
    fixture.handle.activate?.();
    fixture.send('change', join('known.md'));
    fixture.send('rename', join('unknown'));
    fixture.send('change', null);
    fixture.rescan();
    expect(fixture.events).toEqual([{ kind: 'change', relPath: 'known.md' }]);
    expect(fixture.recoveries()).toBe(3);
  });

  test('a late own temporary-path notification still requests recovery under the actual scope policy', async () => {
    const scope = createFolderScope(folder);
    const snapshot = scope.createDiscoverySnapshot();
    const fixture = await start({
      ignored: (rel, directory) =>
        scope.watcherExcluded(rel) || (directory === true && snapshot.isDirExcluded(rel)),
    });
    fixture.handle.activate?.();
    const destination = join(folder, 'note.md');
    const stage = atomicTempPath(destination);
    writeFileSync(stage, 'owned bytes');
    renameSync(stage, destination);
    const stageName = relative(folder, stage);
    expect(scope.watcherExcluded(stageName)).toBe(false);
    fixture.send('rename', stageName);
    expect(fixture.events).toEqual([]);
    expect(fixture.recoveries()).toBe(1);
    fixture.send('rename', 'note.md');
    expect(fixture.events).toEqual([{ kind: 'add', relPath: 'note.md' }]);
    expect(fixture.errors).toEqual([]);
  });

  test('known excluded deletion forgets its cache and later unknown loss still requests recovery', async () => {
    writeFileSync(join(folder, 'public.md'), 'control');
    const fixture = await start({
      ignored: (rel, directory) => directory === true && rel === 'generated',
    });
    fixture.handle.activate?.();
    mkdirSync(join(folder, 'generated'));
    fixture.send('rename', join('generated'));
    expect(fixture.excluded.has(join(folder, 'generated'))).toBe(true);
    rmSync(join(folder, 'generated'), { recursive: true });
    fixture.send('rename', join('generated'));
    expect(fixture.excluded.has(join(folder, 'generated'))).toBe(false);
    expect(fixture.recoveries()).toBe(0);
    fixture.send('change', join('generated', 'missing.md'));
    fixture.send('change', join('public.md'));
    expect(fixture.events).toEqual([{ kind: 'change', relPath: 'public.md' }]);
    expect(fixture.recoveries()).toBe(1);
  });

  test('a rename naming the watched root before activation reports the root gone once on activation, not a recovery', async () => {
    const fixture = await start({
      duringSubscribe: (send) => {
        send('rename', folder);
      },
    });
    expect(fixture.rootGones()).toBe(0);
    fixture.handle.activate?.();
    expect({
      rootGones: fixture.rootGones(),
      recoveries: fixture.recoveries(),
      errors: fixture.errors,
    }).toEqual({ rootGones: 1, recoveries: 0, errors: [] });
  });

  test('startup overflow requests recovery on activation and late callbacks cannot escape close', async () => {
    for (const name of ['one.md', 'two.md']) writeFileSync(join(folder, name), name);
    const fixture = await start({
      maxPendingPaths: 1,
      duringSubscribe: (send) => {
        send('change', 'one.md');
        send('change', 'two.md');
      },
    });
    expect(fixture.events).toEqual([]);
    expect(fixture.recoveries()).toBe(0);
    fixture.handle.activate?.();
    expect(fixture.events).toEqual([{ kind: 'change', relPath: 'two.md' }]);
    expect(fixture.recoveries()).toBe(1);
    await fixture.handle.close();
    fixture.send('change', 'one.md');
    fixture.send('change', null);
    fixture.rescan();
    expect(fixture.events).toEqual([{ kind: 'change', relPath: 'two.md' }]);
    expect(fixture.recoveries()).toBe(1);
  });
});
