import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  type FolderEvent,
  type FolderWatcherHandle,
  startFolderWatcher,
} from './folder-watcher.ts';
import { nameRouter } from './lane.ts';
import { ownedWait } from './owned-wait.test-helper.ts';

const resources: { folder: string; handle?: FolderWatcherHandle }[] = [];

const nativeWatches = () =>
  process.getActiveResourcesInfo().filter((name) => name === 'FSEventWrap').length;

afterEach(async () => {
  for (const resource of resources.splice(0)) {
    await resource.handle?.close();
    rmSync(resource.folder, { recursive: true, force: true });
  }
});

test('a folder can move after an observed nested edit while its watcher is live, and the watcher then lets go of it and reports it gone', async ({
  signal,
}) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ok-watched-folder-move-')));
  const resource: { folder: string; handle?: FolderWatcherHandle } = { folder: scratch };
  resources.push(resource);
  const folder = join(scratch, 'brain');
  const moved = join(scratch, 'moved-brain');
  mkdirSync(join(folder, 'nested'), { recursive: true });
  writeFileSync(join(folder, 'nested', 'note.md'), 'before');
  const identity = statSync(folder).ino;
  const errors: unknown[] = [];
  const observed = Promise.withResolvers<FolderEvent>();
  const gone = Promise.withResolvers<void>();
  let reportedGone = 0;
  const watchesBefore = nativeWatches();
  resource.handle = await startFolderWatcher({
    folder,
    router: nameRouter,
    createIgnored: () => () => false,
    onRescan: () => {},
    onBatch: (batch) => {
      const edit = batch.find(
        (event) =>
          event.kind === 'change' &&
          event.relPath === 'nested/note.md' &&
          event.content === 'after',
      );
      if (edit !== undefined) observed.resolve(edit);
    },
    onAssetTouch: () => {},
    onError: (error) => {
      errors.push(error);
      observed.reject(error);
    },
    onFolderGone: () => {
      reportedGone++;
      gone.resolve();
    },
  });
  writeFileSync(join(folder, 'nested', 'note.md'), 'after');
  expect(await observed.promise).toMatchObject({
    kind: 'change',
    relPath: 'nested/note.md',
    content: 'after',
  });
  renameSync(folder, moved);
  expect(statSync(moved).ino).toBe(identity);
  expect(readFileSync(join(moved, 'nested', 'note.md'), 'utf8')).toBe('after');
  writeFileSync(join(moved, 'watch-probe.md'), 'written after the folder moved');
  await ownedWait(gone.promise, signal);
  await vi.waitFor(() => expect(nativeWatches()).toBe(watchesBefore), { timeout: 4_000 });
  await resource.handle.close();
  resource.handle = undefined;
  expect({ reportedGone, errors }).toEqual({ reportedGone: 1, errors: [] });
});

test('a live folder that is deleted is let go of and reported gone, with no watcher error', async ({
  signal,
}) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ok-watched-folder-delete-')));
  const resource: { folder: string; handle?: FolderWatcherHandle } = { folder: scratch };
  resources.push(resource);
  const folder = join(scratch, 'brain');
  mkdirSync(join(folder, 'nested'), { recursive: true });
  writeFileSync(join(folder, 'nested', 'note.md'), 'kept');
  const errors: unknown[] = [];
  const gone = Promise.withResolvers<void>();
  let reportedGone = 0;
  const watchesBefore = nativeWatches();
  resource.handle = await startFolderWatcher({
    folder,
    router: nameRouter,
    createIgnored: () => () => false,
    onRescan: () => {},
    onBatch: () => {},
    onAssetTouch: () => {},
    onError: (error) => {
      errors.push(error);
    },
    onFolderGone: () => {
      reportedGone++;
      gone.resolve();
    },
  });
  expect(nativeWatches()).toBeGreaterThan(watchesBefore);
  rmSync(folder, { recursive: true });
  await ownedWait(gone.promise, signal);
  await vi.waitFor(() => expect(nativeWatches()).toBe(watchesBefore), { timeout: 4_000 });
  await resource.handle.close();
  resource.handle = undefined;
  expect({ reportedGone, errors }).toEqual({ reportedGone: 1, errors: [] });
});
