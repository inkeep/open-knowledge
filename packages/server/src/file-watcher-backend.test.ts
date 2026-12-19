import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createContentFilter, IgnoreFileReadError } from './content-filter.ts';
import {
  CHOKIDAR_BATCH_WINDOW_MS,
  type DiskEvent,
  lastKnownHash,
  startWatcher,
  type WatcherHandle,
} from './file-watcher.ts';
import { createManualClock } from './watcher-clock.test-helper.ts';
import { createWatcherDouble } from './watcher-double.test-helper.ts';

async function until(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function createsOf(events: readonly DiskEvent[], documentPath: string): DiskEvent[] {
  return events.filter((event) => event.kind === 'create' && event.documentPath === documentPath);
}

function liveFilter(root: string) {
  return createContentFilter({
    projectDir: root,
    contentDir: root,
    includeGitExcludes: false,
    includeAssets: false,
    liveIgnoreFiles: true,
  });
}

describe('file watcher with an injected backend', () => {
  let tmpDir: string;
  let contentDir: string;
  let handle: WatcherHandle | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ok-watcher-backend-'));
    contentDir = join(tmpDir, 'content');
    mkdirSync(contentDir, { recursive: true });
    lastKnownHash.clear();
  });

  afterEach(async () => {
    await handle?.unsubscribe();
    handle = undefined;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test.skipIf(process.platform === 'win32')(
    'a backslash in a folder or alias stays literal during indexing and pruning',
    async () => {
      const folder = 'team\\notes';
      const alias = 'team\\link';
      const ignore = join(contentDir, '.gitignore');
      mkdirSync(join(contentDir, folder));
      writeFileSync(join(contentDir, folder, 'page.md'), '# Page');
      symlinkSync(join(contentDir, folder), join(contentDir, alias), 'dir');
      writeFileSync(ignore, 'team/\n');
      const filter = createContentFilter({
        projectDir: contentDir,
        contentDir,
        includeGitExcludes: false,
      });
      handle = await startWatcher(contentDir, async () => {}, filter, {
        nativeBackend: createWatcherDouble().backend,
      });
      expect(handle.getFolderIndex().has(folder)).toBe(true);
      expect(handle.getFolderAliasIndex().get(alias)).toBe(folder);
      expect(handle.getFileIndex().has(join(folder, 'page.md'))).toBe(true);
      writeFileSync(ignore, 'team\\\\notes/\nteam\\\\link\n');
      expect((await filter.rebuildIgnorePatterns()).ok).toBe(true);
      expect(handle.pruneFolderIndexNowExcluded()).toBe(1);
      expect(handle.pruneFileIndexNowExcluded()).toBe(1);
      expect(handle.getFolderAliasIndex().has(alias)).toBe(false);
    },
  );

  test('live folder events and pruning keep directory exceptions from restoring ignored aliases', async () => {
    const double = createWatcherDouble();
    const root = realpathSync(contentDir);
    const target = join(root, 'target');
    const ignore = join(root, '.gitignore');
    mkdirSync(target);
    writeFileSync(ignore, 'hidden\n!hidden/\n');
    const filter = createContentFilter({
      projectDir: root,
      contentDir: root,
      includeGitExcludes: false,
    });
    const created: string[] = [];
    handle = await startWatcher(
      root,
      async (event) => {
        if (event.kind === 'folder-create') created.push(event.relativePath);
      },
      filter,
      { nativeBackend: double.backend },
    );
    const paths = ['hidden', 'visible'].map((name) => join(root, name));
    for (const path of paths) symlinkSync(target, path, 'dir');
    double.subscriptionFor(root).deliver(paths.map((path) => ({ type: 'create', path })));
    await until(() => created.includes('visible'), 'the visible alias to reach the callback');
    expect.soft(created).toEqual(['visible']);
    expect.soft(handle.getFolderIndex().has('hidden')).toBe(false);
    expect(handle.getFolderIndex().has('visible')).toBe(true);
    writeFileSync(ignore, 'visible\n!visible/\n');
    expect((await filter.rebuildIgnorePatterns()).ok).toBe(true);
    handle.pruneFolderIndexNowExcluded();
    expect(handle.getFolderIndex().has('visible')).toBe(false);
  });

  test('recovery removes folders and aliases excluded after the walk during dispatch', async () => {
    const root = realpathSync(contentDir);
    mkdirSync(join(root, 'target'));
    mkdirSync(join(root, 'drafts'));
    symlinkSync(join(root, 'target'), join(root, 'alias'), 'dir');
    handle = await startWatcher(
      root,
      async (event) => {
        if (event.kind === 'create')
          writeFileSync(join(root, '.gitignore'), 'alias\n!alias/\ndrafts/\n');
      },
      liveFilter(root),
      { nativeBackend: createWatcherDouble().backend },
    );
    expect(handle.getFolderAliasIndex().get('alias')).toBe('target');
    expect(handle.getFolderIndex().has('drafts')).toBe(true);
    writeFileSync(join(root, 'trigger.md'), '# Trigger');
    expect((await handle.recheck()).status).toBe('completed');
    expect.soft(handle.getFolderAliasIndex().has('alias')).toBe(false);
    expect(handle.getFolderIndex().has('drafts')).toBe(false);
  });

  test('recovery fails if ignore rules become unreadable while refreshing a new parent alias', async () => {
    const root = realpathSync(contentDir);
    const target = join(root, 'target');
    mkdirSync(target);
    const filter = liveFilter(root);
    const policy = join(root, '.gitignore');
    handle = await startWatcher(
      root,
      async (event) => {
        if (event.kind !== 'create') return;
        symlinkSync(target, join(root, 'alias'), 'dir');
        const path = join(root, 'alias', 'new.md');
        writeFileSync(path, '# New');
        handle?.mutateFileIndex({
          kind: 'create',
          path,
          documentPath: 'alias/new.md',
          content: '# New',
        });
      },
      {
        ...filter,
        isDirExcluded(path, options) {
          if (path === 'alias' && options?.symbolicLink) mkdirSync(policy, { recursive: true });
          return filter.isDirExcluded(path, options);
        },
      },
      { nativeBackend: createWatcherDouble().backend },
    );
    writeFileSync(join(root, 'trigger.md'), '# Trigger');
    const result = await handle.recheck();
    expect(() => filter.isDirExcluded('alias', { symbolicLink: true })).toThrow(
      IgnoreFileReadError,
    );
    expect(result.status).toBe('failed');
  });

  test('the backend is subscribed on the content directory and its events reach the disk-event callback', async () => {
    const double = createWatcherDouble();
    const events: DiskEvent[] = [];
    handle = await startWatcher(
      contentDir,
      async (event) => {
        events.push(event);
      },
      undefined,
      { nativeBackend: double.backend },
    );
    const canonicalDir = realpathSync(contentDir);
    const subscription = double.subscriptionFor(canonicalDir);
    expect(subscription.closed).toBe(false);

    const file = join(canonicalDir, 'delivered.md');
    writeFileSync(file, '# Delivered\n');
    subscription.deliver([{ type: 'create', path: file }]);
    await until(
      () => createsOf(events, 'delivered.md').length > 0,
      'the delivered create to reach the callback',
    );
    expect(handle.getFileIndex().has('delivered.md')).toBe(true);

    await handle.unsubscribe();
    handle = undefined;
    expect(subscription.closed).toBe(true);
  });

  test('a re-check finds and applies a write the backend never delivered, and reports what it found', async () => {
    const double = createWatcherDouble();
    const events: DiskEvent[] = [];
    handle = await startWatcher(
      contentDir,
      async (event) => {
        events.push(event);
      },
      undefined,
      { nativeBackend: double.backend },
    );
    const canonicalDir = realpathSync(contentDir);
    writeFileSync(join(canonicalDir, 'silent.md'), '# Silent\n');

    const before = events.length;
    const result = await handle.recheck();
    const pass = events.slice(before);
    expect(result.status).toBe('completed');
    expect(result.candidates).toBeGreaterThanOrEqual(1);
    expect(result.dispatched).toBeGreaterThanOrEqual(1);
    expect(pass.filter((event) => event.kind === 'create')).toHaveLength(result.dispatched);
    expect(createsOf(pass, 'silent.md')).toHaveLength(1);
    expect(handle.getFileIndex().has('silent.md')).toBe(true);

    const again = await handle.recheck();
    expect(again).toEqual({ status: 'completed', candidates: 0, dispatched: 0 });
  });

  test('concurrent re-check requests coalesce into one pass', async () => {
    const double = createWatcherDouble();
    handle = await startWatcher(contentDir, async () => {}, undefined, {
      nativeBackend: double.backend,
    });
    writeFileSync(join(realpathSync(contentDir), 'once.md'), '# Once\n');
    const first = handle.recheck();
    const second = handle.recheck();
    expect(second).toBe(first);
    const result = await first;
    expect(result.status).toBe('completed');
    expect(result.candidates).toBeGreaterThanOrEqual(1);
  });

  test('a backend error does not stop a later re-check', async () => {
    const double = createWatcherDouble();
    const events: DiskEvent[] = [];
    handle = await startWatcher(
      contentDir,
      async (event) => {
        events.push(event);
      },
      undefined,
      { nativeBackend: double.backend },
    );
    const canonicalDir = realpathSync(contentDir);
    double.subscriptionFor(canonicalDir).fail(new Error('boom'));
    writeFileSync(join(canonicalDir, 'after-error.md'), '# After\n');
    const result = await handle.recheck();
    expect(result.status).toBe('completed');
    expect(createsOf(events, 'after-error.md')).toHaveLength(1);
  });

  test('a rescan notice from the backend runs a recovery that finds undelivered writes', async () => {
    const double = createWatcherDouble();
    const events: DiskEvent[] = [];
    handle = await startWatcher(
      contentDir,
      async (event) => {
        events.push(event);
      },
      undefined,
      { nativeBackend: double.backend },
    );
    const canonicalDir = realpathSync(contentDir);
    writeFileSync(join(canonicalDir, 'rescanned.md'), '# Rescanned\n');
    double.subscriptionFor(canonicalDir).rescan();
    await until(
      () => createsOf(events, 'rescanned.md').length > 0,
      'the rescan recovery to deliver the create',
    );
    expect(handle.getFileIndex().has('rescanned.md')).toBe(true);
  });
});

describe('file watcher re-check on the chokidar backend', () => {
  let tmpDir: string;
  let contentDir: string;
  let handle: WatcherHandle | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ok-watcher-chokidar-'));
    contentDir = join(tmpDir, 'content');
    mkdirSync(contentDir, { recursive: true });
    lastKnownHash.clear();
  });

  afterEach(async () => {
    await handle?.unsubscribe();
    handle = undefined;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('a write the re-check applied before the chokidar batch fired is created once', async () => {
    const clock = createManualClock();
    const events: DiskEvent[] = [];
    const rawBatches: (readonly string[])[] = [];
    handle = await startWatcher(
      contentDir,
      async (event) => {
        events.push(event);
      },
      undefined,
      {
        forceBackend: 'chokidar',
        clock,
        onRawBatch: (paths) => {
          rawBatches.push(paths);
        },
      },
    );
    const baseline = clock.pendingTimers();
    const file = join(realpathSync(contentDir), 'chokidar.md');
    writeFileSync(file, '# Chokidar\n');
    await until(
      () => clock.pendingTimers() > baseline,
      'chokidar to park its batch timer on the manual clock',
    );
    expect(clock.pendingTimers()).toBe(baseline + 1);

    const result = await handle.recheck();
    expect(result.status).toBe('completed');
    expect(result.dispatched).toBe(1);
    expect(createsOf(events, 'chokidar.md')).toHaveLength(1);

    rawBatches.length = 0;
    clock.advance(CHOKIDAR_BATCH_WINDOW_MS);
    await until(
      () => rawBatches.some((paths) => paths.includes(file)),
      'the parked chokidar batch to start',
    );

    const again = await handle.recheck();
    expect(again.status).toBe('completed');
    expect(again.candidates).toBe(0);
    expect(createsOf(events, 'chokidar.md')).toHaveLength(1);
  });
});
