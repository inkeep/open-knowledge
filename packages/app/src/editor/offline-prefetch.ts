import { isPublicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { assetViewShowsBytes, listedAssetView } from '@/lib/asset-view';
import { indexedDbAvailable } from '@/lib/browser-storage/indexed-db';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import {
  type AssetVersionHost,
  currentAssetVersionHost,
  listedAssetVersion,
} from '@/lib/listed-asset-version';
import {
  forgetOfflineAsset,
  type ListedAsset,
  listOfflineAssets,
  normalizeAssetPath,
  offlineAssetHasTransport,
  saveOfflineAsset,
} from '@/lib/offline-assets';
import {
  offlineListingDatabaseName,
  readOfflineListing,
  writeOfflineListing,
} from '@/lib/offline-listing-store';
import {
  presentedPendingBrain,
  subscribePresentedPendingBrain,
} from '@/lib/pending-brain-presentation';
import {
  type BrainRequestScope,
  endedScopeInFlight,
  refuseEndedScope,
  takeBrainRequestScope,
} from '@/lib/public-api-client';
import { subscribeServerContentChanges } from '@/lib/server-content-changes';
import { compareTimes } from '@/lib/time';

type CacheResult = 'cached' | 'skipped' | 'deferred' | 'failed' | 'redirected';
type RunOutcome = 'complete' | 'incomplete' | 'deferred';

interface OfflinePrefetchTarget {
  listLocalCopies(): Promise<Set<string>>;
  cacheDocumentForOffline(documentPath: string): Promise<CacheResult>;
}

interface OfflineAssetTarget {
  list(): Promise<ListedAsset[]>;
  saved(): Promise<Map<string, string>>;
  save(asset: ListedAsset): Promise<'cached' | 'skipped' | 'failed'>;
  forget(path: string): Promise<void>;
}

interface PrefetchPage {
  documentPath: string;
  modified: string;
  revision?: string | undefined;
}

interface OfflinePrefetchOptions {
  target: OfflinePrefetchTarget;
  assets?: OfflineAssetTarget;
  maxAssetBytes?: number;
  loadPages: () => Promise<PrefetchPage[]>;
  readRevisions: () => Promise<Record<string, string>>;
  writeRevisions: (revisions: Record<string, string>) => Promise<void>;
  canRun: () => boolean;
  subscribeCanRun?: (listener: () => void) => () => void;
  hasStorageRoom: () => Promise<boolean>;
  exclusive: (run: () => Promise<RunOutcome>) => Promise<RunOutcome>;
  startDelayMs: number;
  betweenDocumentsMs: number;
  rerunMs: number;
  maxConsecutiveFailures: number;
  storageCheckEvery: number;
  subscribeChanges?: (
    listener: (documentPaths: readonly string[] | undefined) => void,
  ) => () => void;
  changeDelayMs?: number;
}

const REVISIONS_KEY = 'prefetched-revisions';
const START_DELAY_MS = 15_000;
const BETWEEN_DOCUMENTS_MS = 250;
const RERUN_MS = 30 * 60_000;
const CHANGE_DELAY_MS = 5_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const STORAGE_CHECK_EVERY = 20;
const MAX_STORAGE_SHARE = 0.8;
const MAX_ASSET_BYTES = 100 * 1024 * 1024;

function pageMarker(page: PrefetchPage): string {
  return page.revision ?? page.modified;
}

function newestFirst(a: PrefetchPage, b: PrefetchPage): number {
  return compareTimes(b.modified, a.modified) || a.documentPath.localeCompare(b.documentPath);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export function startOfflinePrefetch(options: OfflinePrefetchOptions): () => void {
  let disposed = false;
  let running = false;
  let runPending = false;
  let incomplete = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const changed = new Set<string>();
  const failedDocs = new Set<string>();
  const failedAssets = new Set<string>();
  let deferred = false;
  let everythingChanged = false;
  let changeTimer: ReturnType<typeof setTimeout> | null = null;

  const prefetchOnce = async (): Promise<RunOutcome> => {
    if (!options.canRun()) return 'incomplete';
    const pages = await options.loadPages();
    const local = await options.target.listLocalCopies();
    const stored = await options.readRevisions();
    const listed = new Set(pages.map((page) => page.documentPath));
    const revisions: Record<string, string> = {};
    for (const [documentPath, marker] of Object.entries(stored)) {
      if (listed.has(documentPath) && local.has(documentPath)) revisions[documentPath] = marker;
    }
    let revisionsChanged = Object.keys(revisions).length !== Object.keys(stored).length;
    const queue = [...pages]
      .sort(newestFirst)
      .filter(
        (page) =>
          !local.has(page.documentPath) || revisions[page.documentPath] !== pageMarker(page),
      )
      .sort(
        (a, b) => Number(failedDocs.has(a.documentPath)) - Number(failedDocs.has(b.documentPath)),
      );
    const outcome = await drain(queue, async (page) => {
      const result = await options.target.cacheDocumentForOffline(page.documentPath);
      if (result === 'failed') failedDocs.add(page.documentPath);
      else failedDocs.delete(page.documentPath);
      if (result === 'cached') {
        revisions[page.documentPath] = pageMarker(page);
        revisionsChanged = false;
        await options.writeRevisions({ ...revisions });
      }
      return result;
    });
    if (revisionsChanged) await options.writeRevisions({ ...revisions });
    if (outcome !== 'complete' || options.assets === undefined || disposed) return outcome;
    return prefetchAssets(options.assets);
  };

  const drain = async <T>(
    queue: readonly T[],
    cacheOne: (item: T) => Promise<CacheResult>,
    storageCheckEvery = options.storageCheckEvery,
  ): Promise<RunOutcome> => {
    const failed: T[] = [];
    for (const [index, item] of queue.entries()) {
      if (disposed || !options.canRun()) return 'incomplete';
      if (index % storageCheckEvery === 0 && !(await options.hasStorageRoom())) {
        console.warn('[offline] download paused: storage nearly full');
        return 'incomplete';
      }
      const result = await cacheOne(item);
      if (result === 'deferred') return 'deferred';
      if (result === 'failed') {
        failed.push(item);
        if (failed.length >= options.maxConsecutiveFailures) {
          console.warn('[offline] download paused after repeated failures', failed);
          return 'incomplete';
        }
      } else if (result === 'cached') {
        failed.length = 0;
      }
      await delay(options.betweenDocumentsMs);
    }
    return 'complete';
  };

  const prefetchAssets = async (assets: OfflineAssetTarget): Promise<RunOutcome> => {
    const listed = await assets.list();
    const saved = await assets.saved();
    const listedPaths = new Set(listed.map((asset) => normalizeAssetPath(asset.path)));
    for (const path of saved.keys()) if (!listedPaths.has(path)) await assets.forget(path);
    const maxBytes = options.maxAssetBytes ?? Number.POSITIVE_INFINITY;
    const queue = listed
      .filter(
        (asset) =>
          offlineAssetHasTransport(asset) &&
          (asset.size === null || asset.size <= maxBytes) &&
          saved.get(normalizeAssetPath(asset.path)) !== asset.version,
      )
      .sort(
        (a, b) =>
          Number(failedAssets.has(normalizeAssetPath(a.path))) -
          Number(failedAssets.has(normalizeAssetPath(b.path))),
      );
    return drain(
      queue,
      async (asset) => {
        const result = await assets.save(asset);
        if (result === 'failed') failedAssets.add(normalizeAssetPath(asset.path));
        else failedAssets.delete(normalizeAssetPath(asset.path));
        return result;
      },
      1,
    );
  };

  const schedule = (delayMs: number) => {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, delayMs);
  };

  const run = async () => {
    if (disposed) return;
    if (running) {
      runPending = true;
      return;
    }
    running = true;
    let outcome: RunOutcome = 'incomplete';
    try {
      outcome = await options.exclusive(prefetchOnce);
    } catch (error) {
      if (!isPublicApiScopeEnded(error)) console.warn('[offline] project download stopped', error);
      outcome = 'incomplete';
    } finally {
      running = false;
    }
    if (disposed) return;
    incomplete = outcome === 'incomplete';
    deferred = outcome === 'deferred';
    schedule(deferred && pageVisible() ? options.startDelayMs : options.rerunMs);
  };

  const armChangeRefresh = () => {
    if (disposed || changeTimer !== null) return;
    changeTimer = setTimeout(() => {
      changeTimer = null;
      void refreshChanged();
    }, options.changeDelayMs ?? CHANGE_DELAY_MS);
  };

  const refreshChanged = async () => {
    if (disposed) return;
    if (running) {
      armChangeRefresh();
      return;
    }
    if (everythingChanged) {
      everythingChanged = false;
      changed.clear();
      await run();
      return;
    }
    const documentPaths = [...changed];
    changed.clear();
    if (documentPaths.length === 0) return;
    running = true;
    let outcome: RunOutcome = 'incomplete';
    try {
      outcome = await options
        .exclusive(() =>
          drain(documentPaths, (documentPath) =>
            options.target.cacheDocumentForOffline(documentPath),
          ),
        )
        .catch((error: unknown): RunOutcome => {
          console.warn('[offline] change refresh stopped', error);
          return 'incomplete';
        });
    } finally {
      running = false;
    }
    if (outcome === 'incomplete') incomplete = true;
    if (outcome === 'deferred') {
      for (const documentPath of documentPaths) changed.add(documentPath);
      armChangeRefresh();
    }
    if (runPending) {
      runPending = false;
      await run();
    }
  };

  const noteChanged = (documentPaths: readonly string[] | undefined) => {
    if (disposed) return;
    if (documentPaths === undefined) everythingChanged = true;
    else for (const documentPath of documentPaths) changed.add(documentPath);
    armChangeRefresh();
  };

  const resume = () => {
    if (incomplete && !running) schedule(options.startDelayMs);
  };
  const resumeVisible = () => {
    if (deferred && pageVisible() && !running) schedule(options.startDelayMs);
  };

  if (typeof window !== 'undefined') window.addEventListener('online', resume);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', resumeVisible);
  const stopChanges = options.subscribeChanges?.(noteChanged);
  const stopCanRun = options.subscribeCanRun?.(resume);
  schedule(options.startDelayMs);

  return () => {
    disposed = true;
    stopChanges?.();
    stopCanRun?.();
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (changeTimer !== null) clearTimeout(changeTimer);
    changeTimer = null;
    if (typeof window !== 'undefined') window.removeEventListener('online', resume);
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', resumeVisible);
  };
}

async function loadPrefetchPages(scope: BrainRequestScope): Promise<PrefetchPage[]> {
  const { entries } = await fetchDocumentListShared({ scope });
  return offlinePagesOfListing(entries);
}

export function offlinePagesOfListing(entries: readonly DocumentListEntry[]): PrefetchPage[] {
  const pages: PrefetchPage[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'document' || entry.isSymlink) continue;
    if (typeof entry.documentPath !== 'string' || entry.documentPath.length === 0) continue;
    pages.push({
      documentPath: entry.documentPath,
      modified: entry.modified ?? '',
      revision: entry.revision,
    });
  }
  return pages;
}

export function offlineAssetsOfListing(
  entries: readonly object[],
  host: AssetVersionHost,
): ListedAsset[] {
  const assets: ListedAsset[] = [];
  for (const entry of entries) {
    const row: Record<string, unknown> = { ...entry };
    if (row.kind !== 'asset' && row.kind !== 'file') continue;
    if (typeof row.path !== 'string' || row.path.length === 0 || row.state !== undefined) continue;
    const version = listedAssetVersion(row, host);
    if (version === null) continue;
    const asset = {
      path: row.path,
      version,
      size: typeof row.size === 'number' ? row.size : null,
    };
    const view = listedAssetView({
      ...asset,
      extension: typeof row.extension === 'string' ? row.extension : undefined,
      assetClass:
        row.kind === 'asset' && typeof row.assetClass === 'string' ? row.assetClass : undefined,
    });
    if (assetViewShowsBytes(view)) assets.push({ ...asset, viewKind: view.kind });
  }
  return assets;
}

async function loadListedAssets(scope: BrainRequestScope): Promise<ListedAsset[]> {
  const { entries } = await fetchDocumentListShared({ scope });
  return offlineAssetsOfListing(entries, currentAssetVersionHost());
}

export function withinScope<Args extends unknown[], Result>(
  scope: BrainRequestScope,
  run: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    refuseEndedScope(scope);
    const result = await run(...args);
    if (scope.signal.aborted) throw endedScopeInFlight();
    return result;
  };
}

const brainAssets = (scope: BrainRequestScope): OfflineAssetTarget => ({
  list: () => loadListedAssets(scope),
  saved: withinScope(scope, listOfflineAssets),
  save: withinScope(scope, saveOfflineAsset),
  forget: withinScope(scope, forgetOfflineAsset),
});

async function readPrefetchedRevisions(): Promise<Record<string, string>> {
  const stored = await readOfflineListing<unknown>(REVISIONS_KEY);
  const revisions: Record<string, string> = {};
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return revisions;
  for (const [documentPath, marker] of Object.entries(stored)) {
    if (typeof marker === 'string' && marker.length > 0) revisions[documentPath] = marker;
  }
  return revisions;
}

function canPrefetchNow(): boolean {
  if (presentedPendingBrain() !== null) return false;
  if (typeof navigator === 'undefined' || navigator.onLine === false) return false;
  const connection = (navigator as { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData !== true;
}

async function hasStorageRoom(): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.estimate !== 'function')
    return true;
  const estimate = await navigator.storage.estimate().catch(() => null);
  if (!estimate?.quota || estimate.usage === undefined) return true;
  return estimate.usage < estimate.quota * MAX_STORAGE_SHARE;
}

function withPrefetchLock(name: string, run: () => Promise<RunOutcome>): Promise<RunOutcome> {
  if (typeof navigator === 'undefined' || !('locks' in navigator)) return run();
  return navigator.locks.request(name, { ifAvailable: true }, (lock) =>
    lock === null ? 'complete' : run(),
  );
}

export function startBrainOfflinePrefetch(target: OfflinePrefetchTarget): () => void {
  const listing = offlineListingDatabaseName();
  if (listing === undefined || !indexedDbAvailable()) return () => {};
  const requestScope = takeBrainRequestScope();
  return startOfflinePrefetch({
    target,
    assets: brainAssets(requestScope),
    maxAssetBytes: MAX_ASSET_BYTES,
    loadPages: () => loadPrefetchPages(requestScope),
    readRevisions: withinScope(requestScope, readPrefetchedRevisions),
    writeRevisions: withinScope(requestScope, (revisions: Record<string, string>) =>
      writeOfflineListing(REVISIONS_KEY, revisions),
    ),
    canRun: canPrefetchNow,
    subscribeCanRun: subscribePresentedPendingBrain,
    hasStorageRoom,
    exclusive: (run) => withPrefetchLock(`${listing}:prefetch`, run),
    startDelayMs: START_DELAY_MS,
    betweenDocumentsMs: BETWEEN_DOCUMENTS_MS,
    rerunMs: RERUN_MS,
    maxConsecutiveFailures: MAX_CONSECUTIVE_FAILURES,
    storageCheckEvery: STORAGE_CHECK_EVERY,
    subscribeChanges: subscribeServerContentChanges,
  });
}
