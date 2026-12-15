import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FSWatcher } from 'chokidar';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { subscribeCoreFolderChanges } from './folder-core-watcher.ts';
import {
  type FolderEvent,
  type FolderWatcherHandle,
  startFolderWatcher,
  startFolderWatcherWithBackend,
} from './folder-watcher.ts';
import { nameRouter } from './lane.ts';
import { ownedWait } from './owned-wait.test-helper.ts';

const boundary = vi.hoisted(() => ({ legacy: [] as FSWatcher[] }));

vi.mock('chokidar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('chokidar')>();
  const watch: typeof actual.watch = (_paths, options) => {
    const watcher = new actual.FSWatcher(options);
    boundary.legacy.push(watcher);
    queueMicrotask(() => watcher.emit('ready'));
    return watcher;
  };
  return { ...actual, watch };
});

describe('folder watcher recovery capability admission', () => {
  let folder: string;
  let handles: FolderWatcherHandle[];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-watcher-admission-')));
    handles = [];
    boundary.legacy = [];
  });

  afterEach(async () => {
    await Promise.all(handles.map((handle) => handle.close()));
    rmSync(folder, { recursive: true, force: true });
  });

  test('a legacy caller without a rescan handler retains precise updates through its supported backend', async ({
    signal,
  }) => {
    writeFileSync(join(folder, 'note.md'), 'current bytes');
    const batches: FolderEvent[][] = [];
    const delivered = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const handle = await startFolderWatcher({
      folder,
      router: nameRouter,
      ignored: () => false,
      holdbackMs: 0,
      onBatch: (batch) => {
        batches.push([...batch]);
        delivered.resolve();
      },
      onAssetTouch: () => {},
      onError: (error) => errors.push(error),
    });
    handles.push(handle);
    expect(boundary.legacy).toHaveLength(1);
    const watcher = boundary.legacy[0];
    if (watcher === undefined) throw new Error('legacy subscription is missing');
    watcher.emit('change', join(folder, 'note.md'));
    await ownedWait(delivered.promise, signal);
    await handle.close();
    expect(batches.flat()).toMatchObject([
      { kind: 'change', relPath: 'note.md', content: 'current bytes' },
    ]);
    expect(errors).toEqual([]);
  });

  test('the recovery-capable default admits live changes through its platform backend', async ({
    signal,
  }) => {
    writeFileSync(join(folder, 'note.md'), 'before');
    const batches: FolderEvent[][] = [];
    const delivered = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const handle = await startFolderWatcher({
      folder,
      router: nameRouter,
      holdbackMs: 0,
      createIgnored: () => () => false,
      onRescan: () => {},
      onBatch: (batch) => {
        batches.push([...batch]);
        delivered.resolve();
      },
      onAssetTouch: () => {},
      onError: (error) => errors.push(error),
    });
    handles.push(handle);
    expect(boundary.legacy).toHaveLength(process.platform === 'win32' ? 0 : 1);
    writeFileSync(join(folder, 'note.md'), 'current bytes');
    if (process.platform !== 'win32') {
      const watcher = boundary.legacy[0];
      if (watcher === undefined) throw new Error('legacy subscription is missing');
      watcher.emit('change', join(folder, 'note.md'));
    }
    await ownedWait(delivered.promise, signal);
    await handle.close();
    expect(batches.flat()).toContainEqual(
      expect.objectContaining({ kind: 'change', relPath: 'note.md', content: 'current bytes' }),
    );
    expect(errors).toEqual([]);
  });

  test('an explicit native request without recovery is refused before any backend is opened', async () => {
    let nativeSubscriptions = 0;
    await expect(
      startFolderWatcherWithBackend(
        {
          folder,
          router: nameRouter,
          ignored: () => false,
          onBatch: () => {},
          onAssetTouch: () => {},
        },
        {
          kind: 'native',
          subscribe: async () => {
            nativeSubscriptions++;
            return { close: async () => {} };
          },
        },
      ),
    ).rejects.toThrow('The native folder watcher requires an authoritative rescan handler.');
    expect(nativeSubscriptions).toBe(0);
    expect(boundary.legacy).toEqual([]);
  });

  test('an explicit recovery handler admits the requested backend and receives coverage loss', async ({
    signal,
  }) => {
    const recovered = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    let subscribed: Parameters<typeof subscribeCoreFolderChanges>[0] | undefined;
    let rescans = 0;
    let closes = 0;
    const handle = await startFolderWatcherWithBackend(
      {
        folder,
        router: nameRouter,
        createIgnored: () => () => false,
        onRescan: () => {
          rescans++;
          recovered.resolve();
        },
        onBatch: () => {},
        onAssetTouch: () => {},
        onError: (error) => errors.push(error),
      },
      {
        kind: 'native',
        subscribe: async (options) => {
          subscribed = options;
          return {
            close: async () => {
              closes++;
            },
          };
        },
      },
    );
    handles.push(handle);
    if (subscribed === undefined) throw new Error('recovery-capable subscription is missing');
    expect(boundary.legacy).toEqual([]);
    subscribed.onRescan();
    await ownedWait(recovered.promise, signal);
    await handle.close();
    expect(rescans).toBe(1);
    expect(closes).toBe(1);
    expect(errors).toEqual([]);
  });
});
