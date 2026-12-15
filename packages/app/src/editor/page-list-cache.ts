/**
 * Subscribers receive the snapshot on invocation so they don't need a separate getPageListCache()
 * call. - DEV-only `window.__okPageListCache` write (gated on import.meta.env?.DEV per the repo's
 * DEV-gated test-hook convention — precedent #e2e-test-conventions(dev-gated-test-hooks)).
 */

import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { StoredFileReason } from '@inkeep/openknowledge-core/schemas/api';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { brainDirectoryScope } from '../lib/brain-directory-scope';
import {
  type DocumentIndex,
  documentIndexesEqual,
  documentIndexOf,
  UNLISTED_DOCUMENT_INDEX,
} from './document-index';

export { buildPagesByBasenameIndex, buildPagesBySlugIndex };

export interface PageListCacheSnapshot {
  readonly pages: ReadonlySet<string>;
  readonly folderPaths: ReadonlySet<string>;
  readonly assetPaths?: ReadonlySet<string>;
  readonly filePaths?: ReadonlySet<string>;
  readonly pageIcons?: ReadonlyMap<string, string>;
  readonly pageTitles?: ReadonlyMap<string, string>;
  readonly pageExtensions?: ReadonlyMap<string, string>;
  readonly assetSizes?: ReadonlyMap<string, number>;
  readonly assetClasses?: ReadonlyMap<string, string>;
  readonly storedFileReasons?: ReadonlyMap<string, StoredFileReason>;
  readonly documentIndex?: DocumentIndex;
  readonly scope?: string;
  readonly confirmed?: boolean;

  readonly pagesBySlug: ReadonlyMap<string, string>;

  readonly pagesByBasename?: ReadonlyMap<string, string>;
}

type CacheListener = (snapshot: PageListCacheSnapshot | null) => void;

export interface PageListRefresh {
  readonly generation: number;
  readonly snapshot: PageListCacheSnapshot;
}

type PageListRefreshOutcome = 'failed' | 'superseded';

export interface PageListRefreshOutcomeEvent {
  readonly attemptId: number;
  readonly outcome: PageListRefreshOutcome;
}

type RefreshListener = (refresh: PageListRefresh) => void;
type RefreshOutcomeListener = (event: PageListRefreshOutcomeEvent) => void;

let currentSnapshot: PageListCacheSnapshot | null = null;
// precedent #project-scope-as-one-unit app-wide: a refresh counter its readers compare, so it must only grow across switches.
let refreshGeneration = 0;
// precedent #project-scope-as-one-unit app-wide: numbers refresh attempts across projects, so outcome events retain ordering after a switch.
let nextRefreshAttemptId = 0;
let activeRefreshAttemptId: number | null = null;
let refreshScheduled = false;
let listedRefreshAttempt = 0;
// precedent #project-scope-as-one-unit app-wide: keyed by snapshot identity, recording the directory scope each snapshot was read for.
const snapshotScopes = new WeakMap<PageListCacheSnapshot, string>();
const listeners = new Set<CacheListener>();
const refreshListeners = new Set<RefreshListener>();
const refreshOutcomeListeners = new Set<RefreshOutcomeListener>();
const documentIndexListeners = new Set<() => void>();
let soleDocumentIndex: DocumentIndex | null = null;
let testPageListCacheSnapshot: PageListCacheSnapshot | null = null;

registerBrainScopeReset(() => {
  currentSnapshot = null;
  testPageListCacheSnapshot = null;
  activeRefreshAttemptId = null;
  refreshScheduled = false;
  listedRefreshAttempt = 0;
  soleDocumentIndex = null;
});

export function setsEqual<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function snapshotsEqual(
  prev: PageListCacheSnapshot | null,
  next: PageListCacheSnapshot,
): boolean {
  if (prev === null) return false;
  if (prev === next) return true;
  return (
    setsEqual(prev.pages, next.pages) &&
    setsEqual(prev.folderPaths, next.folderPaths) &&
    setsEqual(prev.assetPaths ?? new Set(), next.assetPaths ?? new Set()) &&
    setsEqual(prev.filePaths ?? new Set(), next.filePaths ?? new Set()) &&
    mapsEqual(prev.pageIcons, next.pageIcons) &&
    mapsEqual(prev.pageTitles, next.pageTitles) &&
    mapsEqual(prev.pageExtensions, next.pageExtensions) &&
    mapsEqual(prev.assetSizes, next.assetSizes) &&
    mapsEqual(prev.assetClasses, next.assetClasses) &&
    mapsEqual(prev.storedFileReasons, next.storedFileReasons) &&
    documentIndexesEqual(
      prev.documentIndex ?? UNLISTED_DOCUMENT_INDEX,
      next.documentIndex ?? UNLISTED_DOCUMENT_INDEX,
    ) &&
    prev.scope === next.scope &&
    (prev.confirmed === true) === (next.confirmed === true)
  );
}

function mapsEqual<V>(
  a: ReadonlyMap<string, V> | undefined,
  b: ReadonlyMap<string, V> | undefined,
): boolean {
  if (a === b) return true;
  const aSize = a?.size ?? 0;
  const bSize = b?.size ?? 0;
  if (aSize !== bSize) return false;
  if (aSize === 0) return true;
  for (const [key, value] of a as ReadonlyMap<string, V>) {
    if ((b as ReadonlyMap<string, V>).get(key) !== value) return false;
  }
  return true;
}

export function buildPageIconsIndex(
  pageMeta: ReadonlyMap<string, { icon?: string }>,
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const [docName, meta] of pageMeta) {
    const raw = meta.icon;
    if (typeof raw === 'string' && raw.trim() !== '') {
      index.set(docName, raw);
    }
  }
  return index;
}

export function getPageListCache(): PageListCacheSnapshot | null {
  if (currentSnapshot === null) return null;
  return snapshotScopes.get(currentSnapshot) === brainDirectoryScope() ? currentSnapshot : null;
}

export function currentDocumentIndex(): DocumentIndex {
  return getPageListCache()?.documentIndex ?? soleDocumentIndex ?? UNLISTED_DOCUMENT_INDEX;
}

export function shownSoleDocument(): DocumentIndex | null {
  return soleDocumentIndex;
}

export function showSoleDocument(docName: string, path: DocumentPath): () => void {
  const index = documentIndexOf(new Map([[docName, path]]), true);
  soleDocumentIndex = index;
  notifyDocumentIndex();
  return () => {
    if (soleDocumentIndex !== index) return;
    soleDocumentIndex = null;
    notifyDocumentIndex();
  };
}

export function subscribeDocumentIndex(listener: () => void): () => void {
  documentIndexListeners.add(listener);
  return () => {
    documentIndexListeners.delete(listener);
  };
}

function notifyDocumentIndex(): void {
  for (const listener of Array.from(documentIndexListeners)) listener();
}

export function pageListRefreshGeneration(): number {
  return refreshGeneration;
}

export function schedulePageListRefresh(): void {
  refreshScheduled = true;
}

const refreshRequesters = new Set<() => void>();

export function onPageListRefreshRequested(requester: () => void): () => void {
  refreshRequesters.add(requester);
  return () => {
    refreshRequesters.delete(requester);
  };
}

export function requestPageListRefresh(): void {
  schedulePageListRefresh();
  for (const requester of Array.from(refreshRequesters)) requester();
}

export function cancelScheduledPageListRefresh(): void {
  if (!refreshScheduled) return;
  refreshScheduled = false;
  notifyDocumentIndex();
}

export function pageListRefreshPending(): boolean {
  return activeRefreshAttemptId !== null || refreshScheduled;
}

export function beginPageListRefresh(): number {
  refreshScheduled = false;
  nextRefreshAttemptId += 1;
  activeRefreshAttemptId = nextRefreshAttemptId;
  return nextRefreshAttemptId;
}

export function pageListRefreshAttempt(): number {
  return nextRefreshAttemptId;
}

export function pageListRefreshInFlightAttempt(): number | null {
  return activeRefreshAttemptId;
}

export function owedPageListRefreshAttempt(): number | null {
  return refreshScheduled ? nextRefreshAttemptId + 1 : activeRefreshAttemptId;
}

export function pageListListedRefreshAttempt(): number {
  return listedRefreshAttempt;
}

export function endPageListRefresh(attemptId: number): void {
  if (activeRefreshAttemptId !== attemptId) return;
  activeRefreshAttemptId = null;
  notifyDocumentIndex();
}

export function setPageListCache(
  snapshot: PageListCacheSnapshot,
  answeredRefreshAttempts: readonly number[] = [],
): void {
  const scope = snapshot.scope ?? brainDirectoryScope();
  if (scope !== brainDirectoryScope()) return;
  refreshGeneration += 1;
  listedRefreshAttempt = Math.max(listedRefreshAttempt, ...answeredRefreshAttempts);
  const current = currentSnapshot;
  if (current !== null && snapshotsEqual(current, snapshot)) {
    notifyRefresh({ generation: refreshGeneration, snapshot: current });
    return;
  }
  snapshotScopes.set(snapshot, scope);
  currentSnapshot = snapshot;
  // Debug hook — tree-shaken out of production bundles per precedent #e2e-test-conventions(dev-gated-test-hooks).
  if (typeof window !== 'undefined' && import.meta.env?.DEV) {
    (window as unknown as { __okPageListCache?: PageListCacheSnapshot }).__okPageListCache =
      snapshot;
  }
  for (const listener of Array.from(listeners)) {
    try {
      listener(snapshot);
    } catch (err) {
      console.error('[page-list-cache] subscriber threw:', err);
    }
  }
  notifyRefresh({ generation: refreshGeneration, snapshot });
}

function notifyRefresh(refresh: PageListRefresh): void {
  for (const listener of Array.from(refreshListeners)) {
    try {
      listener(refresh);
    } catch (err) {
      console.error('[page-list-cache] refresh subscriber threw:', err);
    }
  }
  notifyDocumentIndex();
}

export function invalidatePageListCache(): void {
  if (currentSnapshot === null) return;
  currentSnapshot = null;
  for (const listener of Array.from(listeners)) {
    try {
      listener(null);
    } catch (err) {
      console.error('[page-list-cache] subscriber threw:', err);
    }
  }
}

if (typeof window !== 'undefined' && import.meta.env?.DEV) {
  window.__test_pageListCache = {
    invalidate: () => {
      testPageListCacheSnapshot = currentSnapshot;
      invalidatePageListCache();
      return testPageListCacheSnapshot !== null;
    },
    beginRefresh: () => beginPageListRefresh(),
    isNull: () => getPageListCache() === null,
    republish: () => {
      if (testPageListCacheSnapshot === null) return false;
      const snapshot = testPageListCacheSnapshot;
      testPageListCacheSnapshot = null;
      const attemptId = pageListRefreshInFlightAttempt();
      setPageListCache(snapshot);
      if (attemptId !== null) endPageListRefresh(attemptId);
      return true;
    },
  };
}

export function subscribePageListCache(listener: CacheListener): () => void {
  listeners.add(listener);
  const snapshot = getPageListCache();
  if (snapshot !== null) {
    try {
      listener(snapshot);
    } catch (err) {
      console.error('[page-list-cache] subscriber threw on replay:', err);
    }
  }
  return () => {
    listeners.delete(listener);
  };
}

export function subscribePageListRefreshes(listener: RefreshListener): () => void {
  refreshListeners.add(listener);
  return () => {
    refreshListeners.delete(listener);
  };
}

export function publishPageListRefreshOutcome(event: PageListRefreshOutcomeEvent): void {
  for (const listener of Array.from(refreshOutcomeListeners)) {
    try {
      listener(event);
    } catch (err) {
      console.error('[page-list-cache] refresh outcome subscriber threw:', err);
    }
  }
  notifyDocumentIndex();
}

export function subscribePageListRefreshOutcomes(listener: RefreshOutcomeListener): () => void {
  refreshOutcomeListeners.add(listener);
  return () => {
    refreshOutcomeListeners.delete(listener);
  };
}

export function __resetPageListCacheForTests(): void {
  currentSnapshot = null;
  testPageListCacheSnapshot = null;
  nextRefreshAttemptId = 0;
  activeRefreshAttemptId = null;
  refreshScheduled = false;
  listedRefreshAttempt = 0;
  listeners.clear();
  refreshListeners.clear();
  refreshOutcomeListeners.clear();
  documentIndexListeners.clear();
  soleDocumentIndex = null;
  if (typeof window !== 'undefined' && import.meta.env?.DEV) {
    delete (window as unknown as { __okPageListCache?: PageListCacheSnapshot }).__okPageListCache;
    delete window.__test_pageListCache;
  }
}
