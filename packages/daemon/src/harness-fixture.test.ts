import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FSWatcher } from 'chokidar';
import { afterEach, expect, test, vi } from 'vitest';
import { type FolderEvent, startFolderWatcher } from './folder-watcher.ts';
import { watcherNotifications } from './harness-fixture.test-helper.ts';
import { nameRouter } from './lane.ts';

const scripted = vi.hoisted(() => ({ active: false, watcher: null as FSWatcher | null }));

vi.mock('chokidar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('chokidar')>();
  const watch: typeof actual.watch = (paths, options) => {
    if (!scripted.active) return actual.watch(paths, options);
    scripted.watcher = new actual.FSWatcher(options);
    return scripted.watcher;
  };
  return { ...actual, watch };
});

const directories: string[] = [];
const closers: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  scripted.active = false;
  scripted.watcher = null;
  for (const close of closers.splice(0)) await close();
  for (const folder of directories.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'ok-watcher-fixture-')));
  directories.push(path);
  return path;
}

test('overlapping watcher fixtures keep native add delegation and independent notification targets', async () => {
  const firstFolder = folder();
  const first = watcherNotifications(firstFolder);
  const firstWatcher = new FSWatcher({ ignoreInitial: true });
  closers.push(() => firstWatcher.close());
  firstWatcher.add(firstFolder);
  await once(firstWatcher, 'ready', { signal: AbortSignal.timeout(10_000) });
  const firstChange = vi.fn();
  firstWatcher.on('change', firstChange);

  const secondFolder = folder();
  const second = watcherNotifications(secondFolder);
  const secondWatcher = new FSWatcher({ ignoreInitial: true });
  closers.push(() => secondWatcher.close());
  try {
    secondWatcher.add(secondFolder);
    await once(secondWatcher, 'ready', { signal: AbortSignal.timeout(10_000) });
    const secondChange = vi.fn();
    secondWatcher.on('change', secondChange);
    const firstPath = join(firstFolder, 'first.md');
    const secondPath = join(secondFolder, 'second.md');
    expect(first.tracks('first.md')).toBe(false);
    expect(second.tracks('first.md')).toBe(false);
    writeFileSync(firstPath, '# First\n');
    await vi.waitFor(() => expect(first.tracks('first.md')).toBe(true), { timeout: 10_000 });
    expect(second.tracks('first.md')).toBe(false);
    first.notify('change', firstPath);
    second.notify('change', secondPath);
    expect(firstChange.mock.calls).toEqual([[firstPath]]);
    expect(secondChange.mock.calls).toEqual([[secondPath]]);
  } finally {
    second.restore();
    first.restore();
  }
});

test('an add coalesced after a change still delivers the exact content-bearing snapshot', async () => {
  const path = folder();
  const file = join(path, 'note.md');
  const content = '# Acknowledged\n\nunchanged bytes\n';
  writeFileSync(file, content);
  scripted.active = true;
  const batches: FolderEvent[][] = [];
  const starting = startFolderWatcher({
    folder: path,
    router: nameRouter,
    holdbackMs: 25,
    onBatch: (batch) => {
      batches.push([...batch]);
    },
    onAssetTouch: () => {},
  });
  const emitter = scripted.watcher;
  if (emitter === null) throw new Error('Scripted watcher was not created');
  emitter.emit('ready');
  const watcher = await starting;
  closers.push(() => watcher.close());
  emitter.emit('change', file);
  emitter.emit('add', file);
  await vi.waitFor(() => expect(batches).toHaveLength(1), { timeout: 10_000 });
  expect(batches[0]).toEqual([{ kind: 'add', relPath: 'note.md', absPath: file, content }]);
});
