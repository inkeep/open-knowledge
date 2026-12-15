import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { subscribeCoreFolderChanges } from './folder-core-watcher.ts';
import { openNativeFolderWatcher } from './folder-native-watcher.ts';
import { ownedWait } from './owned-wait.test-helper.ts';

const core = vi.hoisted(() => ({
  watchers: [] as Array<{
    folder: string;
    options: unknown;
    closeCalls: number;
    closeRequested: Promise<void>;
    physicalClosed: boolean;
    autoClose: boolean;
    send(event: 'rename' | 'change', filename: string | null): void;
    fail(error: Error): void;
    finishClose(): void;
  }>,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { EventEmitter } = await import('node:events');
  return {
    ...actual,
    watch: (
      folder: string,
      options: unknown,
      listener: (event: 'rename' | 'change', filename: string | null) => void,
    ) => {
      const emitter = new EventEmitter();
      const closeRequested = Promise.withResolvers<void>();
      const state = {
        folder,
        options,
        closeCalls: 0,
        closeRequested: closeRequested.promise,
        physicalClosed: false,
        autoClose: true,
        send: listener,
        fail(error: Error) {
          state.physicalClosed = true;
          emitter.emit('error', error);
        },
        finishClose() {
          emitter.emit('close');
        },
      };
      const watcher = Object.assign(emitter, {
        close() {
          state.closeCalls++;
          closeRequested.resolve();
          state.physicalClosed = true;
          if (state.autoClose) queueMicrotask(state.finishClose);
        },
      });
      core.watchers.push(state);
      return watcher;
    },
  };
});

describe('owned core folder watcher', () => {
  let folder: string;
  let closers: Array<() => Promise<void>>;

  beforeEach(() => {
    core.watchers.length = 0;
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-core-folder-watch-')));
    closers = [];
  });

  afterEach(async () => {
    for (const watcher of core.watchers) {
      watcher.autoClose = true;
      if (watcher.closeCalls > 0) watcher.finishClose();
    }
    await Promise.all(closers.map((close) => close()));
    rmSync(folder, { recursive: true, force: true });
  });

  function latest() {
    const watcher = core.watchers.at(-1);
    if (watcher === undefined) throw new Error('no core watcher was acquired');
    return watcher;
  }

  test('normal close owns the recursive watcher and rejects later callbacks', async ({
    signal,
  }) => {
    const events: Array<{ event: string; filename: string | null }> = [];
    const handle = await subscribeCoreFolderChanges({
      folder,
      onEvent: (event, filename) => events.push({ event, filename }),
      onError: (error) => {
        throw error;
      },
      onRescan: () => {},
    });
    closers.push(handle.close);
    const watcher = latest();
    expect(watcher.folder).toBe(folder);
    expect(watcher.options).toEqual({ recursive: true, encoding: 'utf8' });
    watcher.send('change', 'nested/note.md');
    expect(events).toEqual([{ event: 'change', filename: 'nested/note.md' }]);
    watcher.autoClose = false;
    let settled = false;
    const closing = handle.close().then(() => {
      settled = true;
    });
    await ownedWait(watcher.closeRequested, signal);
    expect(watcher.closeCalls).toBe(1);
    expect(settled).toBe(false);
    watcher.send('change', 'late.md');
    watcher.finishClose();
    await ownedWait(closing, signal);
    await handle.close();
    expect(watcher.closeCalls).toBe(1);
    expect(events).toEqual([{ event: 'change', filename: 'nested/note.md' }]);
  });

  test('error closes without a close event and cannot hang explicit shutdown', async ({
    signal,
  }) => {
    const errors: unknown[] = [];
    const handle = await subscribeCoreFolderChanges({
      folder,
      onEvent: () => {},
      onError: (error) => errors.push(error),
      onRescan: () => {},
    });
    closers.push(handle.close);
    const watcher = latest();
    const error = Object.assign(new Error('owned native read failed'), { code: 'EPERM' });
    watcher.fail(error);
    expect(watcher.physicalClosed).toBe(true);
    expect(errors).toEqual([error]);
    await ownedWait(handle.close(), signal);
    expect(watcher.closeCalls).toBe(0);
    expect(core.watchers).toHaveLength(1);
  });

  test('a failed generation is replaced by the existing resubscriber and late events stay retired', async ({
    signal,
  }) => {
    const events: string[] = [];
    const errors: unknown[] = [];
    const recovered = Promise.withResolvers<void>();
    const handle = await subscribeCoreFolderChanges({
      folder,
      onEvent: (_event, filename) => {
        if (filename !== null) events.push(filename);
      },
      onError: (error) => errors.push(error),
      onRescan: () => recovered.resolve(),
    });
    closers.push(handle.close);
    const previous = latest();
    previous.send('change', 'before.md');
    const failure = new Error('owned failure');
    previous.fail(failure);
    await ownedWait(recovered.promise, signal);
    expect(core.watchers).toHaveLength(2);
    previous.send('change', 'late.md');
    latest().send('change', 'after.md');
    await handle.close();
    expect(events).toEqual(['before.md', 'after.md']);
    expect(errors).toEqual([failure]);
    expect(previous.physicalClosed).toBe(true);
    expect(latest().closeCalls).toBe(1);
  });

  test('generic rename uses prior metadata and current disk state without inventing an unknown deletion', async () => {
    writeFileSync(join(folder, 'existing.png'), 'before');
    mkdirSync(join(folder, 'nested'));
    writeFileSync(join(folder, 'nested', 'note.md'), 'known child');
    const events: Array<{ kind: string; path: string }> = [];
    let recoveries = 0;
    const handle = await openNativeFolderWatcher({
      folder,
      ignored: () => false,
      excludedDirectories: new Map(),
      maxPendingPaths: 16,
      onEvent: (kind, path) => events.push({ kind, path }),
      onRecovery: () => {
        recoveries++;
      },
      onRootGone: () => {},
      onError: (error) => {
        throw error;
      },
    });
    closers.push(handle.close);
    handle.activate?.();
    const watcher = latest();
    writeFileSync(join(folder, 'existing.png'), 'replacement');
    watcher.send('rename', 'existing.png');
    writeFileSync(join(folder, 'new.md'), 'new');
    watcher.send('rename', 'new.md');
    rmSync(join(folder, 'nested'), { recursive: true });
    watcher.send('rename', 'nested');
    watcher.send('rename', 'unknown-deleted');
    expect(events).toEqual([
      { kind: 'change', path: join(folder, 'existing.png') },
      { kind: 'add', path: join(folder, 'new.md') },
      { kind: 'unlink', path: join(folder, 'nested', 'note.md') },
      { kind: 'unlinkDir', path: join(folder, 'nested') },
    ]);
    expect(recoveries).toBe(1);
  });

  test('missing filenames and admitted directory changes recover while ignored changes stay outside admission', async () => {
    mkdirSync(join(folder, 'private'));
    writeFileSync(join(folder, 'private', 'secret.md'), 'withheld');
    mkdirSync(join(folder, 'public'));
    writeFileSync(join(folder, 'public', 'note.md'), 'public');
    const events: Array<{ kind: string; path: string }> = [];
    let recoveries = 0;
    let rootGones = 0;
    const handle = await openNativeFolderWatcher({
      folder,
      ignored: (path, stats) => stats?.isDirectory() === true && path === join(folder, 'private'),
      excludedDirectories: new Map(),
      maxPendingPaths: 16,
      onEvent: (kind, path) => events.push({ kind, path }),
      onRecovery: () => {
        recoveries++;
      },
      onRootGone: () => {
        rootGones++;
      },
      onError: (error) => {
        throw error;
      },
    });
    closers.push(handle.close);
    handle.activate?.();
    const watcher = latest();
    watcher.send('change', 'private');
    watcher.send('change', join('private', 'secret.md'));
    expect(events).toEqual([]);
    expect(recoveries).toBe(0);
    watcher.send('change', join('public', 'note.md'));
    expect(events).toEqual([{ kind: 'change', path: join(folder, 'public', 'note.md') }]);
    watcher.send('change', 'public');
    expect(recoveries).toBe(0);
    mkdirSync(join(folder, 'untracked-directory'));
    watcher.send('change', 'untracked-directory');
    watcher.send('change', null);
    watcher.send('rename', join('..', 'outside.md'));
    expect(recoveries).toBe(3);
    expect(events).toHaveLength(1);
    expect(rootGones).toBe(0);
    watcher.send('rename', folder);
    expect({ recoveries, rootGones }).toEqual({ recoveries: 3, rootGones: 1 });
  });
});
