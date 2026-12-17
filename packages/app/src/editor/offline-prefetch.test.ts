import { publicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { symlinkRow } from '@/lib/brain-listing.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import {
  offlineAssetsOfListing,
  offlinePagesOfListing,
  startOfflinePrefetch,
  withinScope,
} from './offline-prefetch';

type CacheResult = 'cached' | 'skipped' | 'deferred' | 'failed' | 'redirected';

interface Page {
  documentPath: string;
  modified: string;
  revision?: string;
}

function page(documentPath: string, minute: number, revision = `epoch:${minute}`): Page {
  return {
    documentPath,
    modified: `2026-09-30T10:${String(minute).padStart(2, '0')}:00.000Z`,
    revision,
  };
}

function harness(options: {
  pages: Page[];
  local?: string[];
  revisions?: Record<string, string>;
  results?: Record<string, CacheResult>;
  storageRoom?: () => boolean;
  loadPages?: () => Promise<Page[]>;
}) {
  const local = new Set(options.local ?? []);
  const state = {
    online: true,
    revisions: { ...options.revisions },
    cached: [] as string[],
    pages: options.pages,
    results: { ...options.results },
    pageLoads: 0,
  };
  let announce: ((documentPaths: readonly string[] | undefined) => void) | null = null;
  let canRunChanged: (() => void) | null = null;
  const stop = startOfflinePrefetch({
    target: {
      listLocalCopies: async () => new Set(local),
      cacheDocumentForOffline: async (documentPath) => {
        state.cached.push(documentPath);
        const result = state.results[documentPath] ?? 'cached';
        if (result === 'cached') local.add(documentPath);
        return result;
      },
    },
    loadPages:
      options.loadPages ??
      (async () => {
        state.pageLoads += 1;
        return state.pages;
      }),
    readRevisions: async () => ({ ...state.revisions }),
    writeRevisions: async (revisions) => {
      state.revisions = revisions;
    },
    canRun: () => state.online,
    subscribeCanRun: (listener) => {
      canRunChanged = listener;
      return () => {
        canRunChanged = null;
      };
    },
    hasStorageRoom: async () => options.storageRoom?.() ?? true,
    exclusive: (run) => run(),
    startDelayMs: 1_000,
    betweenDocumentsMs: 10,
    rerunMs: 60_000,
    maxConsecutiveFailures: 2,
    storageCheckEvery: 2,
    subscribeChanges: (listener) => {
      announce = listener;
      return () => {
        announce = null;
      };
    },
    changeDelayMs: 500,
  });
  const announceChanged = (documentPaths?: readonly string[]) => announce?.(documentPaths);
  const announceCanRun = () => canRunChanged?.();
  return { state, stop, local, announceChanged, announceCanRun };
}

const stops: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a run whose listing stopped because its brain is no longer shown ends without a warning', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  let listings = 0;
  const { state, stop } = harness({
    pages: [page('kept', 1)],
    loadPages: async () => {
      listings += 1;
      throw publicApiScopeEnded(new DOMException('The brain is no longer shown.', 'AbortError'));
    },
  });
  stops.push(stop);

  await vi.advanceTimersByTimeAsync(1_000);

  expect(listings).toBe(1);
  expect(state.cached).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
});

test('downloads the most recently changed documents first', async () => {
  const { state, stop } = harness({
    pages: [page('old', 1), page('newest', 30), page('middle', 15), page('oldest', 0)],
  });
  stops.push(stop);

  await vi.advanceTimersByTimeAsync(999);
  expect(state.cached).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);

  expect(state.cached).toEqual(['newest', 'middle', 'old', 'oldest']);
  expect(state.revisions).toEqual({
    newest: 'epoch:30',
    middle: 'epoch:15',
    old: 'epoch:1',
    oldest: 'epoch:0',
  });
});

test('skips documents already saved at the same revision and refreshes changed ones', async () => {
  const { state, stop } = harness({
    pages: [page('same', 5), page('changed', 6, 'epoch:99'), page('lost', 7)],
    local: ['same', 'changed'],
    revisions: { same: 'epoch:5', changed: 'epoch:6', lost: 'epoch:7', deleted: 'epoch:1' },
  });
  stops.push(stop);

  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['lost', 'changed']);
  expect(state.revisions).toEqual({ same: 'epoch:5', changed: 'epoch:99', lost: 'epoch:7' });
});

test('runs again later and picks up documents changed since the last run', async () => {
  const { state, stop } = harness({ pages: [page('a', 1)] });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.cached).toEqual(['a']);

  state.pages = [page('a', 2, 'epoch:2'), page('b', 1)];
  await vi.advanceTimersByTimeAsync(59_000);
  expect(state.cached).toEqual(['a']);
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'a', 'b']);
});

test('gives up after repeated failures and resumes when the connection comes back', async () => {
  const { state, stop } = harness({
    pages: [page('a', 3), page('b', 2), page('c', 1)],
    results: { a: 'failed', b: 'failed' },
  });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.cached).toEqual(['a', 'b']);
  expect(state.revisions).toEqual({});

  state.results = {};
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'b', 'c', 'a', 'b']);
  expect(Object.keys(state.revisions).sort()).toEqual(['a', 'b', 'c']);
});

test('documents that keep failing do not stop the rest from downloading', async () => {
  const { state, stop } = harness({
    pages: [page('a', 3), page('b', 2), page('c', 1)],
    results: { a: 'failed', b: 'failed' },
  });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.advanceTimersByTimeAsync(60_000);

  expect(state.cached).toContain('c');
  expect(state.revisions).toEqual({ c: 'epoch:1' });
});

test('documents the server redirected to a new name do not count as failures', async () => {
  const { state, stop } = harness({
    pages: [page('a', 4), page('b', 3), page('c', 2), page('d', 1)],
    results: { a: 'redirected', b: 'redirected', c: 'redirected' },
  });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'b', 'c', 'd']);
  expect(state.revisions).toEqual({ d: 'epoch:1' });
});

test('a document that fails between successes does not end the run', async () => {
  const { state, stop } = harness({
    pages: [page('a', 4), page('b', 3), page('c', 2), page('d', 1)],
    results: { a: 'failed', c: 'failed' },
  });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'b', 'c', 'd']);
  expect(Object.keys(state.revisions).sort()).toEqual(['b', 'd']);
});

test('pauses while offline and continues where it left off', async () => {
  const { state, stop } = harness({ pages: [page('a', 1), page('b', 2)] });
  stops.push(stop);
  state.online = false;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.cached).toEqual([]);

  state.online = true;
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['b', 'a']);
});

test('a download held back from starting begins soon after it is told it can run, not at the next run', async () => {
  const { state, stop, announceCanRun } = harness({ pages: [page('a', 1)] });
  stops.push(stop);
  state.online = false;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.pageLoads).toBe(0);

  state.online = true;
  announceCanRun();
  await vi.advanceTimersByTimeAsync(999);
  expect(state.cached).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.cached).toEqual(['a']);
});

test('a document open in the editor is not counted as downloaded', async () => {
  const { state, stop } = harness({ pages: [page('open', 1)], results: { open: 'skipped' } });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['open']);
  expect(state.revisions).toEqual({});
});

test('a pass the pool has to put off runs again soon instead of counting as done', async () => {
  const { state, stop } = harness({
    pages: [page('a', 2), page('b', 1)],
    results: { a: 'deferred' },
  });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(state.cached).toEqual(['a']);
  expect(state.revisions).toEqual({});

  state.results = {};
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'a', 'b']);
  expect(Object.keys(state.revisions).sort()).toEqual(['a', 'b']);
});

test('stopping cancels the pending run', async () => {
  const { state, stop } = harness({ pages: [page('a', 1)] });
  stop();
  await vi.advanceTimersByTimeAsync(120_000);

  expect(state.cached).toEqual([]);
});

test('another window already downloading means this one does nothing', async () => {
  const cached: string[] = [];
  stops.push(
    startOfflinePrefetch({
      target: {
        listLocalCopies: async () => new Set(),
        cacheDocumentForOffline: async (documentPath) => {
          cached.push(documentPath);
          return 'cached';
        },
      },
      loadPages: async () => [page('a', 1)],
      readRevisions: async () => ({}),
      writeRevisions: async () => {},
      canRun: () => true,
      hasStorageRoom: async () => true,
      exclusive: async () => 'complete',
      startDelayMs: 1_000,
      betweenDocumentsMs: 10,
      rerunMs: 60_000,
      maxConsecutiveFailures: 2,
      storageCheckEvery: 2,
    }),
  );
  await vi.advanceTimersByTimeAsync(2_000);

  expect(cached).toEqual([]);
});

test('downloads every document in the brain', async () => {
  const pages = Array.from({ length: 30 }, (_, index) => page(`doc-${index}`, index));
  const { state, stop } = harness({ pages });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(5_000);

  expect(state.cached).toHaveLength(30);
});

test('stops before the device runs short of storage and resumes on the next run', async () => {
  let room = true;
  const pages = Array.from({ length: 6 }, (_, index) => page(`doc-${index}`, index));
  const { state, stop } = harness({ pages, storageRoom: () => room });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.advanceTimersByTimeAsync(15);
  room = false;
  await vi.advanceTimersByTimeAsync(5_000);

  expect(state.cached.length).toBeGreaterThan(0);
  expect(state.cached.length).toBeLessThan(6);

  room = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(new Set(state.cached)).toEqual(new Set(pages.map((entry) => entry.documentPath)));
});

test('after the documents, saves new and changed assets, skips oversized ones and drops deleted ones', async () => {
  const saved = new Map([
    ['images/same.png', 'v1'],
    ['images/changed.png', 'v1'],
    ['images/deleted.png', 'v1'],
  ]);
  const order: string[] = [];
  stops.push(
    startOfflinePrefetch({
      target: {
        listLocalCopies: async () => new Set(),
        cacheDocumentForOffline: async (documentPath) => {
          order.push(`doc:${documentPath}`);
          return 'cached';
        },
      },
      assets: {
        list: async () => [
          { path: 'images/same.png', version: 'v1', size: 10 },
          { path: 'images/changed.png', version: 'v2', size: 10 },
          { path: 'images/new.png', version: 'v1', size: 10 },
          { path: 'videos/huge.mp4', version: 'v1', size: 5_000 },
        ],
        saved: async () => new Map(saved),
        save: async (asset) => {
          order.push(`asset:${asset.path}`);
          saved.set(asset.path, asset.version);
          return 'cached';
        },
        forget: async (path) => {
          order.push(`forget:${path}`);
          saved.delete(path);
        },
      },
      maxAssetBytes: 1_000,
      loadPages: async () => [page('a', 1)],
      readRevisions: async () => ({}),
      writeRevisions: async () => {},
      canRun: () => true,
      hasStorageRoom: async () => true,
      exclusive: (run) => run(),
      startDelayMs: 1_000,
      betweenDocumentsMs: 10,
      rerunMs: 60_000,
      maxConsecutiveFailures: 2,
      storageCheckEvery: 2,
    }),
  );
  await vi.advanceTimersByTimeAsync(2_000);

  expect(order).toEqual([
    'doc:a',
    'forget:images/deleted.png',
    'asset:images/changed.png',
    'asset:images/new.png',
  ]);
  expect(saved).toEqual(
    new Map([
      ['images/same.png', 'v1'],
      ['images/changed.png', 'v2'],
      ['images/new.png', 'v1'],
    ]),
  );
});

test('assets that keep failing move behind the rest on the next run', async () => {
  const order: string[] = [];
  stops.push(
    startOfflinePrefetch({
      target: {
        listLocalCopies: async () => new Set(),
        cacheDocumentForOffline: async () => 'cached',
      },
      assets: {
        list: async () => [
          { path: 'broken-1.png', version: 'v1', size: 10 },
          { path: 'broken-2.png', version: 'v1', size: 10 },
          { path: 'fine.png', version: 'v1', size: 10 },
        ],
        saved: async () => new Map(),
        save: async (asset) => {
          order.push(asset.path);
          return asset.path.startsWith('broken') ? 'failed' : 'cached';
        },
        forget: async () => {},
      },
      loadPages: async () => [page('a', 1)],
      readRevisions: async () => ({}),
      writeRevisions: async () => {},
      canRun: () => true,
      hasStorageRoom: async () => true,
      exclusive: (run) => run(),
      startDelayMs: 1_000,
      betweenDocumentsMs: 10,
      rerunMs: 60_000,
      maxConsecutiveFailures: 2,
      storageCheckEvery: 2,
    }),
  );
  await vi.advanceTimersByTimeAsync(2_000);
  expect(order).toEqual(['broken-1.png', 'broken-2.png']);

  await vi.advanceTimersByTimeAsync(60_000);

  expect(order.slice(2, 3)).toEqual(['fine.png']);
});

function prefetchScopedSaves(save: (path: string) => Promise<'cached' | 'failed'>) {
  const scope = takeBrainRequestScope();
  return startOfflinePrefetch({
    target: {
      listLocalCopies: async () => new Set(),
      cacheDocumentForOffline: async () => 'cached',
    },
    assets: {
      list: async () => [
        { path: 'broken-1.png', version: 'v1', size: 10 },
        { path: 'broken-2.png', version: 'v1', size: 10 },
        { path: 'last.png', version: 'v1', size: 10 },
      ],
      saved: async () => new Map(),
      save: withinScope(scope, (asset: { path: string }) => save(asset.path)),
      forget: async () => {},
    },
    loadPages: async () => [page('a', 1)],
    readRevisions: async () => ({}),
    writeRevisions: async () => {},
    canRun: () => true,
    hasStorageRoom: async () => true,
    exclusive: (run) => run(),
    startDelayMs: 1_000,
    betweenDocumentsMs: 10,
    rerunMs: 60_000,
    maxConsecutiveFailures: 3,
    storageCheckEvery: 2,
  });
}

test('a file download cut short by a brain switch ends the pass quietly, even after earlier files failed', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  switchBrainScope({ brainPath: null });
  const tried: string[] = [];
  stops.push(
    prefetchScopedSaves(async (path) => {
      tried.push(path);
      if (path === 'last.png') switchBrainScope({ brainPath: null });
      return 'failed';
    }),
  );

  await vi.advanceTimersByTimeAsync(2_000);

  expect(tried).toEqual(['broken-1.png', 'broken-2.png', 'last.png']);
  expect(warn).not.toHaveBeenCalled();
});

test('file downloads that fail while the brain is still shown still count toward pausing the download', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  switchBrainScope({ brainPath: null });
  const tried: string[] = [];
  stops.push(
    prefetchScopedSaves(async (path) => {
      tried.push(path);
      return 'failed';
    }),
  );

  await vi.advanceTimersByTimeAsync(2_000);

  expect(tried).toEqual(['broken-1.png', 'broken-2.png', 'last.png']);
  expect(warn).toHaveBeenCalledWith('[offline] download paused after repeated failures', [
    { path: 'broken-1.png', version: 'v1', size: 10 },
    { path: 'broken-2.png', version: 'v1', size: 10 },
    { path: 'last.png', version: 'v1', size: 10 },
  ]);
});

test('documents the server announces as changed are saved again within seconds, not at the next run', async () => {
  const { state, stop, announceChanged } = harness({ pages: [page('a', 1)] });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.cached).toEqual(['a']);

  announceChanged(['a', 'b']);
  announceChanged(['a']);
  await vi.advanceTimersByTimeAsync(499);
  expect(state.cached).toEqual(['a']);
  await vi.advanceTimersByTimeAsync(100);

  expect(state.cached).toEqual(['a', 'a', 'b']);
  expect(state.pageLoads).toBe(1);
});

test('an announcement that names no documents runs the whole download early', async () => {
  const { state, stop, announceChanged } = harness({ pages: [page('a', 1)] });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);

  state.pages = [page('a', 1), page('b', 2)];
  announceChanged();
  await vi.advanceTimersByTimeAsync(1_000);

  expect(state.cached).toEqual(['a', 'b']);
  expect(state.pageLoads).toBe(2);
});

test('an announcement while offline waits for the connection, then the download catches up', async () => {
  const { state, stop, announceChanged } = harness({ pages: [page('a', 1)] });
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(2_000);

  state.online = false;
  state.pages = [page('a', 1), page('b', 2)];
  announceChanged(['b']);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.cached).toEqual(['a']);

  state.online = true;
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'b']);
});

test('stopping drops announcements that have not been handled yet', async () => {
  const { state, stop, announceChanged } = harness({ pages: [page('a', 1)] });
  await vi.advanceTimersByTimeAsync(2_000);
  announceChanged(['a']);
  stop();
  await vi.advanceTimersByTimeAsync(5_000);

  expect(state.cached).toEqual(['a']);
});

test('a full download that comes due during a change refresh runs once the refresh ends', async () => {
  const { state, stop, announceChanged } = harness({ pages: [page('a', 1)] });
  stops.push(stop);
  announceChanged(Array.from({ length: 100 }, (_, index) => `changed-${index}`));
  await vi.advanceTimersByTimeAsync(5_000);

  expect(state.pageLoads).toBe(1);
  expect(state.cached).toContain('a');
});

test('checks for storage room before every file it saves', async () => {
  let room = true;
  const savedPaths: string[] = [];
  stops.push(
    startOfflinePrefetch({
      target: {
        listLocalCopies: async () => new Set(),
        cacheDocumentForOffline: async () => 'cached',
      },
      assets: {
        list: async () => [
          { path: 'videos/first.mp4', version: 'v1', size: 10 },
          { path: 'videos/second.mp4', version: 'v1', size: 10 },
        ],
        saved: async () => new Map(),
        save: async (asset) => {
          savedPaths.push(asset.path);
          room = false;
          return 'cached';
        },
        forget: async () => {},
      },
      loadPages: async () => [],
      readRevisions: async () => ({}),
      writeRevisions: async () => {},
      canRun: () => true,
      hasStorageRoom: async () => room,
      exclusive: (run) => run(),
      startDelayMs: 1_000,
      betweenDocumentsMs: 10,
      rerunMs: 60_000,
      maxConsecutiveFailures: 2,
      storageCheckEvery: 20,
    }),
  );
  await vi.advanceTimersByTimeAsync(2_000);

  expect(savedPaths).toEqual(['videos/first.mp4']);
});

const MIB = 1024 * 1024;

function storedRow(path: string, assetClass: string | undefined, size: number, kind = 'asset') {
  const dot = path.lastIndexOf('.');
  return {
    kind,
    path,
    extension: dot > path.lastIndexOf('/') ? path.slice(dot) : '',
    sha256: `sha-${path}`,
    size,
    ...(assetClass === undefined ? {} : { assetClass }),
  };
}

test('only files the viewer shows are saved for offline reading; a file that only ever shows the download card is not', () => {
  const listing = [
    storedRow('logs/big.log', 'text', 2 * MIB),
    storedRow('logs/small.log', 'text', 600 * 1024),
    storedRow('src/big.ts', 'text', 900 * 1024),
    storedRow('notes/nul.txt', 'generic', 9_000),
    storedRow('archive.zip', 'zip', 2 * MIB),
    storedRow('images/huge.png', 'png', 50 * MIB),
    storedRow('docs/report.pdf', 'pdf', 3 * MIB),
    storedRow('media/talk.mp4', 'mp4', 80 * MIB),
    storedRow('diagrams/flow.mmd', 'text', 2 * MIB),
    storedRow('exports/dump.log', undefined, 2 * MIB, 'file'),
    storedRow('exports/readme.txt', undefined, 2_000, 'file'),
  ];

  expect(offlineAssetsOfListing(listing, 'cloud').map((asset) => asset.path)).toEqual([
    'logs/small.log',
    'src/big.ts',
    'images/huge.png',
    'docs/report.pdf',
    'media/talk.mp4',
    'exports/readme.txt',
  ]);
});

test('a brain download saves the images the viewer draws, skill-folder images included, and leaves out images the browser cannot decode', () => {
  const listing = [
    storedRow('skills/demo/LOGO.PNG', 'skillfile', 40_000),
    storedRow('skills/demo/logo.svg', 'skillfile', 2_000),
    storedRow('media/anim.png', 'apng', 90_000),
    storedRow('icons/icon.bmp', 'bmp', 9_000),
    storedRow('photos/photo.heic', 'heic', 3 * MIB),
    storedRow('photos/photo.heif', 'heif', 3 * MIB),
    storedRow('photos/disguised.png', 'heic', 3 * MIB),
    storedRow('scans/scan.tiff', 'tiff', 3 * MIB),
  ];

  expect(offlineAssetsOfListing(listing, 'cloud').map((asset) => asset.path)).toEqual([
    'skills/demo/LOGO.PNG',
    'media/anim.png',
    'icons/icon.bmp',
  ]);
});

test('a brain download never fetches a card-only file and drops one saved earlier, however long it runs', async () => {
  const listing = [
    storedRow('logs/big.log', 'text', 2 * MIB),
    storedRow('logs/small.log', 'text', 600 * 1024),
  ];
  const saved = new Map([['logs/big.log', 'sha-logs/big.log']]);
  const fetched: string[] = [];
  const forgotten: string[] = [];
  stops.push(
    startOfflinePrefetch({
      target: {
        listLocalCopies: async () => new Set(),
        cacheDocumentForOffline: async () => 'cached',
      },
      assets: {
        list: async () => offlineAssetsOfListing(listing, 'cloud'),
        saved: async () => new Map(saved),
        save: async (asset) => {
          fetched.push(asset.path);
          saved.set(asset.path, asset.version);
          return 'cached';
        },
        forget: async (path) => {
          forgotten.push(path);
          saved.delete(path);
        },
      },
      maxAssetBytes: 100 * MIB,
      loadPages: async () => [],
      readRevisions: async () => ({}),
      writeRevisions: async () => {},
      canRun: () => true,
      hasStorageRoom: async () => true,
      exclusive: (run) => run(),
      startDelayMs: 15_000,
      betweenDocumentsMs: 250,
      rerunMs: 30 * 60_000,
      maxConsecutiveFailures: 3,
      storageCheckEvery: 20,
    }),
  );

  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);

  expect({ fetched: [...new Set(fetched)], forgotten, saved: [...saved.keys()] }).toEqual({
    fetched: ['logs/small.log'],
    forgotten: ['logs/big.log'],
    saved: ['logs/small.log'],
  });
});

test('a link in the listing is prefetched as neither a page nor an asset', () => {
  const listing = [
    {
      kind: 'document',
      documentPath: 'docs/a',
      docExt: '.md',
      modified: '2026-06-24T00:00:00.000Z',
      isSymlink: false,
      targetPath: null,
    },
    storedRow('docs/notes.txt', 'text', 2_000),
    symlinkRow('notes', 'docs'),
    symlinkRow('notes.txt', 'docs/notes.txt'),
  ] as const;

  expect(offlinePagesOfListing(listing).map((page) => page.documentPath)).toEqual(['docs/a']);
  expect(offlineAssetsOfListing(listing, 'cloud').map((asset) => asset.path)).toEqual([
    'docs/notes.txt',
  ]);
});
