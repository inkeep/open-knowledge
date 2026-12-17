import { isDocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { isPublicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import {
  type DocumentListEntry,
  knownStoredFileReason,
  listedDocumentReferenceKind,
  type StoredFileReason,
} from '@inkeep/openknowledge-core/schemas/api';
import { listedUploadState, type UploadListingState } from '@inkeep/openknowledge-core/uploads';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import {
  asTargetNamespace,
  createTargetNamespace,
} from '@inkeep/openknowledge-core/utils/target-namespace';
import { t } from '@lingui/core/macro';
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { type DocumentIndex, documentIndexOf, listedDocumentPaths } from '@/editor/document-index';
import { listedTabItems, type TabItems } from '@/editor/editor-tabs';
import { noteDocumentListingApplied } from '@/editor/image-upload/cloud-upload-queue';
import { isAuthoritativeListing } from '@/editor/listed-file-targets';
import {
  beginPageListRefresh,
  buildPageIconsIndex,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  cancelScheduledPageListRefresh,
  currentDocumentIndex,
  endPageListRefresh,
  invalidatePageListCache,
  onPageListRefreshRequested,
  publishPageListRefreshOutcome,
  schedulePageListRefresh,
  setPageListCache,
  shownSoleDocument,
  subscribeDocumentIndex,
} from '@/editor/page-list-cache';
import {
  onArrivingAssetLinksNeedListing,
  resetArrivingAssetLinks,
  settleArrivingAssetLinks,
} from '@/lib/arriving-asset-links';
import { brainDirectoryScope, subscribeBrainDirectoryScope } from '@/lib/brain-directory-scope';
import { cloudLoadErrorMessage, isCloudNetworkError } from '@/lib/cloud-network-error';
import { createConnectivityRetry, isNetworkFailure } from '@/lib/connectivity-retry';
import { ResourceError } from '@/lib/data/resource-error';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import {
  type DocumentListing,
  fetchDocumentListShared,
  savedDocumentListing,
} from '@/lib/documents-fetch';
import {
  type DocumentTeardownObserver,
  installDocumentTeardownObserver,
} from '@/lib/install-document-teardown-observer';
import {
  type AssetVersionHost,
  currentAssetVersionHost,
  listedAssetVersion,
} from '@/lib/listed-asset-version';
import { pageExtensionOf } from '@/lib/listed-entry';
import { pageListReady } from '@/lib/perf/startup-marks';
import { createRefreshScheduler } from '@/lib/refresh-scheduler';
import { BRAIN_CHANGES, createFreshness, refreshOnReturn, stampFetch } from '@/lib/return-refresh';
import { writeSavedPageList } from '@/lib/saved-page-list';
import { deriveKnownFolderPaths } from './navigation-targets';

export const PUSH_REFRESH_COALESCE_MS = 300;

export interface PageMeta {
  size: number;
  modified: string;
  docId?: DocumentListEntry['docId'];
  docExt?: string;
  icon?: string;
}

export interface ListedPageFilenames {
  readonly byFilename: ReadonlyMap<string, DocumentPath>;
  readonly revision: number;
}

export const ListedEntriesContext = createContext<readonly DocumentListEntry[] | null | undefined>(
  undefined,
);
export const ListedPageFilenamesContext = createContext<ListedPageFilenames | undefined>(undefined);

function indexPageFilenames(
  entries: readonly DocumentListEntry[],
  revision: number,
  previous: ListedPageFilenames | undefined,
): ListedPageFilenames {
  const byFilename = new Map<string, DocumentPath>();
  for (const { kind, docExt, isSymlink, path } of entries) {
    if (kind === 'document' && !isSymlink && path && isDocExtension(docExt)) {
      byFilename.set(path, DocumentPathSchema.parse(path));
    }
  }
  if (
    previous &&
    previous.byFilename.size === byFilename.size &&
    [...byFilename.keys()].every((filename) => previous.byFilename.has(filename))
  )
    return previous;
  return { byFilename, revision };
}

interface PageListContextValue {
  pages: ReadonlySet<string>;
  pagesBySlug: ReadonlyMap<string, string>;
  pagesByBasename: ReadonlyMap<string, string>;
  pageTitles: ReadonlyMap<string, string>;
  pageMeta: ReadonlyMap<string, PageMeta>;
  pageExtensions: ReadonlyMap<string, string>;
  documentIndex: DocumentIndex;
  folderPaths: ReadonlySet<string>;
  assetPaths: ReadonlySet<string>;
  uploadStates: ReadonlyMap<string, UploadListingState>;
  assetVersions: ReadonlyMap<string, string>;
  assetSizes: ReadonlyMap<string, number>;
  assetClasses: ReadonlyMap<string, string>;
  storedFileReasons: ReadonlyMap<string, ListedStoredFileReason>;
  filePaths: ReadonlySet<string>;
  loading: boolean;
  listed: boolean;
  error: string | null;
  savedListing: boolean;
  refetch: () => Promise<ListingRefreshOutcome>;
  addPage: (documentPath: string, docExt?: string) => void;
}

export type ListedStoredFileReason = StoredFileReason;

export type ListingRefreshOutcome = 'loaded' | 'failed' | 'superseded';

const PageListContext = createContext<PageListContextValue | null>(null);

interface PageSummary extends PageMeta {
  documentPath: string;
  title: string;
}

type ListingRow = Pick<DocumentListEntry, 'kind'> &
  Partial<
    Pick<
      DocumentListEntry,
      | 'path'
      | 'documentPath'
      | 'docId'
      | 'docExt'
      | 'isSymlink'
      | 'sha256'
      | 'etag'
      | 'changeKey'
      | 'size'
      | 'modified'
      | 'title'
      | 'icon'
      | 'assetClass'
      | 'assetReason'
    >
  > & { state?: unknown };

export function mergePageSets(
  serverPages: ReadonlySet<string>,
  optimisticPages: ReadonlySet<string>,
) {
  if (optimisticPages.size === 0) return new Set(serverPages);
  const merged = new Set(serverPages);
  for (const documentPath of optimisticPages) merged.add(documentPath);
  return merged;
}

export function pruneConfirmedOptimisticPages(
  optimisticPages: ReadonlySet<string>,
  serverPages: ReadonlySet<string>,
) {
  if (optimisticPages.size === 0) return new Set<string>();
  const pending = new Set<string>();
  for (const documentPath of optimisticPages) {
    if (!serverPages.has(documentPath)) pending.add(documentPath);
  }
  return pending;
}

function pruneConfirmedOptimisticExtensions<V>(
  optimisticExtensions: ReadonlyMap<string, V>,
  serverPages: ReadonlySet<string>,
): ReadonlyMap<string, V> {
  if (![...optimisticExtensions.keys()].some((documentPath) => serverPages.has(documentPath)))
    return optimisticExtensions;
  return new Map(
    [...optimisticExtensions].filter(([documentPath]) => !serverPages.has(documentPath)),
  );
}

function withOptimisticPaths(
  serverPaths: ReadonlySet<DocumentPath>,
  optimisticPages: ReadonlySet<string>,
): ReadonlySet<DocumentPath> {
  const pending = [...optimisticPages]
    .map((path) => DocumentPathSchema.parse(path))
    .filter((path) => !serverPaths.has(path));
  return pending.length === 0 ? serverPaths : new Set([...serverPaths, ...pending]);
}

function withSoleDocument(
  paths: ReadonlySet<DocumentPath>,
  sole: DocumentIndex | null,
): ReadonlySet<DocumentPath> {
  const unlisted = [...(sole?.paths ?? [])].filter((path) => !paths.has(path));
  return unlisted.length === 0 ? paths : new Set([...paths, ...unlisted]);
}

function mergePageTitles(
  serverTitles: ReadonlyMap<string, string>,
  optimisticPages: ReadonlySet<string>,
) {
  const merged = new Map(serverTitles);
  for (const documentPath of optimisticPages) {
    if (!merged.has(documentPath)) {
      merged.set(documentPath, documentPath);
    }
  }
  return merged;
}

interface BrainListingSummary {
  pages: PageSummary[];
  assetPaths: string[];
  uploadStates: [string, UploadListingState][];
  assetVersions: [string, string][];
  assetSizes: [string, number][];
  assetClasses: [string, string][];
  storedFileReasons: [string, ListedStoredFileReason][];
  folderPaths: string[];
  filePaths: string[];
  documentPaths: string[];
  tabItems: TabItems;
  listedPaths: ReturnType<typeof listedDocumentPaths>;
  request: number;
}

function listsAsAssetOrFile(entry: ListingRow): boolean {
  const kind = listedDocumentReferenceKind(entry.kind);
  return kind === 'asset' || kind === 'file';
}

function uploadStatesOf(entries: readonly ListingRow[]): [string, UploadListingState][] {
  const states: [string, UploadListingState][] = [];
  for (const entry of entries) {
    if (entry.kind !== 'asset' || typeof entry.path !== 'string' || entry.path.length === 0)
      continue;
    if (typeof entry.state === 'string') states.push([entry.path, listedUploadState(entry.state)]);
  }
  return states;
}

export function assetVersionsOf(
  entries: readonly ListingRow[],
  host: AssetVersionHost,
): [string, string][] {
  const versions: [string, string][] = [];
  for (const entry of entries) {
    if (!listsAsAssetOrFile(entry)) continue;
    if (typeof entry.path !== 'string' || entry.path.length === 0) continue;
    if (entry.state !== undefined) continue;
    const version = listedAssetVersion(entry, host);
    if (version !== null) versions.push([entry.path, version]);
  }
  return versions;
}

function assetSizesOf(entries: readonly ListingRow[]): [string, number][] {
  const sizes: [string, number][] = [];
  for (const entry of entries) {
    if (!listsAsAssetOrFile(entry)) continue;
    if (typeof entry.path !== 'string' || entry.path.length === 0) continue;
    if (entry.state !== undefined || typeof entry.size !== 'number') continue;
    sizes.push([entry.path, entry.size]);
  }
  return sizes;
}

function assetClassesOf(entries: readonly ListingRow[]): [string, string][] {
  const classes: [string, string][] = [];
  for (const entry of entries) {
    if (entry.kind !== 'asset' || typeof entry.path !== 'string' || entry.path.length === 0)
      continue;
    if (entry.state !== undefined || typeof entry.assetClass !== 'string') continue;
    classes.push([entry.path, entry.assetClass]);
  }
  return classes;
}

function storedFileReasonsOf(entries: readonly ListingRow[]): [string, ListedStoredFileReason][] {
  const reasons: [string, ListedStoredFileReason][] = [];
  for (const entry of entries) {
    if (entry.kind !== 'asset' || typeof entry.path !== 'string' || entry.path.length === 0)
      continue;
    if (entry.state !== undefined) continue;
    const reason = knownStoredFileReason(entry.assetReason);
    if (reason !== undefined) reasons.push([entry.path, reason]);
  }
  return reasons;
}

function pathsOfKind(entries: readonly ListingRow[], kind: 'asset' | 'folder' | 'file'): string[] {
  const paths: string[] = [];
  for (const entry of entries) {
    if (
      listedDocumentReferenceKind(entry.kind) === kind &&
      typeof entry.path === 'string' &&
      entry.path.length > 0
    )
      paths.push(entry.path);
  }
  return paths;
}

function pageSummariesOf(entries: readonly ListingRow[]): PageSummary[] {
  const pages: PageSummary[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'document' || entry.isSymlink === true) continue;
    if (typeof entry.documentPath !== 'string' || entry.documentPath.length === 0) continue;
    pages.push({
      documentPath: entry.documentPath,
      title: entry.title ?? entry.documentPath,
      size: entry.size ?? 0,
      modified: entry.modified ?? '',
      docId: entry.docId,
      docExt: entry.docExt,
      icon: entry.icon,
    });
  }
  return pages;
}

function summarizeListing({
  entries,
  request,
}: Pick<DocumentListing, 'entries' | 'request'>): BrainListingSummary {
  const documentPaths = entries.flatMap((entry) =>
    entry.kind === 'document' &&
    typeof entry.documentPath === 'string' &&
    entry.documentPath.length > 0
      ? [entry.documentPath]
      : [],
  );
  return {
    pages: pageSummariesOf(entries),
    assetPaths: pathsOfKind(entries, 'asset'),
    uploadStates: uploadStatesOf(entries),
    assetVersions: assetVersionsOf(entries, currentAssetVersionHost()),
    assetSizes: assetSizesOf(entries),
    assetClasses: assetClassesOf(entries),
    storedFileReasons: storedFileReasonsOf(entries),
    folderPaths: pathsOfKind(entries, 'folder'),
    filePaths: pathsOfKind(entries, 'file'),
    documentPaths,
    tabItems: listedTabItems(entries),
    listedPaths: listedDocumentPaths(entries),
    request,
  };
}

const NO_ASSET_VERSIONS: ReadonlyMap<string, string> = new Map();
const NO_ASSET_SIZES: ReadonlyMap<string, number> = new Map();
const NO_ASSET_CLASSES: ReadonlyMap<string, string> = new Map();
const NO_STORED_FILE_REASONS: ReadonlyMap<string, ListedStoredFileReason> = new Map();

function logLoadPagesError(err: unknown) {
  console.error('[PageListContext] Failed to load pages:', err);
}

const EMPTY_PAGE_LIST: Omit<PageListContextValue, 'documentIndex'> = {
  pages: new Set(),
  pagesBySlug: new Map(),
  pagesByBasename: new Map(),
  pageTitles: new Map(),
  pageMeta: new Map(),
  pageExtensions: new Map(),
  folderPaths: new Set(),
  assetPaths: new Set(),
  uploadStates: new Map(),
  assetVersions: new Map(),
  assetSizes: new Map(),
  assetClasses: new Map(),
  storedFileReasons: new Map(),
  filePaths: new Set(),
  loading: false,
  listed: false,
  error: null,
  savedListing: false,
  refetch: async () => 'superseded',
  addPage: () => {},
};

export function PageListProvider({
  children,
  enabled = true,
}: {
  children: ReactNode;
  enabled?: boolean;
}) {
  return enabled ? (
    <BrainPageListProvider>{children}</BrainPageListProvider>
  ) : (
    <SoleDocumentPageListProvider>{children}</SoleDocumentPageListProvider>
  );
}

function SoleDocumentPageListProvider({ children }: { children: ReactNode }) {
  const documentIndex = useSyncExternalStore(
    subscribeDocumentIndex,
    currentDocumentIndex,
    currentDocumentIndex,
  );
  return (
    <PageListContext value={{ ...EMPTY_PAGE_LIST, documentIndex }}>{children}</PageListContext>
  );
}

function BrainPageListProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<readonly DocumentListEntry[]>();
  const [listedPageFilenames, setListedPageFilenames] = useState<ListedPageFilenames>();
  const [serverPages, setServerPages] = useState(new Set<string>());
  const [directoryScope, setDirectoryScope] = useState<string | undefined>();
  const [serverPageTitles, setServerPageTitles] = useState(new Map<string, string>());
  const [serverPageMeta, setServerPageMeta] = useState(new Map<string, PageMeta>());
  const [serverAssetPaths, setServerAssetPaths] = useState(new Set<string>());
  const [uploadStates, setUploadStates] = useState<ReadonlyMap<string, UploadListingState>>(
    new Map(),
  );
  const [assetVersions, setAssetVersions] = useState<ReadonlyMap<string, string>>(new Map());
  const [assetSizes, setAssetSizes] = useState<ReadonlyMap<string, number>>(new Map());
  const [assetClasses, setAssetClasses] = useState<ReadonlyMap<string, string>>(new Map());
  const [storedFileReasons, setStoredFileReasons] = useState<
    ReadonlyMap<string, ListedStoredFileReason>
  >(new Map());
  const [serverFolderPaths, setServerFolderPaths] = useState(new Set<string>());
  const [serverFilePaths, setServerFilePaths] = useState(new Set<string>());
  const [tabItems, setTabItems] = useState<TabItems>();
  const [serverDocumentPaths, setServerDocumentPaths] = useState<
    BrainListingSummary['listedPaths']
  >(new Set());
  const [optimisticPages, setOptimisticPages] = useState(new Set<string>());
  const [optimisticPageExtensions, setOptimisticPageExtensions] = useState<
    ReadonlyMap<string, string>
  >(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savedListing, setSavedListing] = useState(false);
  const [liveListing, setLiveListing] = useState(false);
  const serverListingLoadedRef = useRef(false);
  const latestRequestIdRef = useRef(0);
  const loadedRefreshAttemptsRef = useRef<number[]>([]);
  const pushFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function applyListing(
    listing: BrainListingSummary,
    uploadStates: readonly [string, UploadListingState][],
  ) {
    const pageNames = new Set(listing.pages.map((page) => page.documentPath));
    for (const documentPath of listing.documentPaths) pageNames.add(documentPath);
    setServerPages(pageNames);
    setServerPageTitles(
      new Map(listing.pages.map((page) => [page.documentPath, page.title] as const)),
    );
    setServerPageMeta(
      new Map(
        listing.pages.map(
          (page) =>
            [
              page.documentPath,
              {
                size: page.size,
                modified: page.modified,
                docId: page.docId,
                docExt: page.docExt,
                icon: page.icon,
              },
            ] as const,
        ),
      ),
    );
    setServerAssetPaths(new Set(listing.assetPaths));
    setUploadStates(new Map(uploadStates));
    setAssetVersions(new Map(listing.assetVersions));
    setAssetSizes(new Map(listing.assetSizes));
    setAssetClasses(new Map(listing.assetClasses));
    setStoredFileReasons(new Map(listing.storedFileReasons));
    setServerFolderPaths(new Set(listing.folderPaths));
    setServerFilePaths(new Set(listing.filePaths));
    setServerDocumentPaths(listing.listedPaths);
    setTabItems(listing.tabItems);
    return pageNames;
  }

  function showSavedPageList() {
    const scope = brainDirectoryScope();
    void savedDocumentListing().then((entries) => {
      if (entries === null || serverListingLoadedRef.current) return;
      if (scope !== brainDirectoryScope()) return;
      setDirectoryScope(scope);
      applyListing(summarizeListing({ entries, request: 0 }), []);
      setSavedListing(true);
    });
  }
  const recoveryRef = useRef<ReturnType<typeof createConnectivityRetry> | null>(null);
  const documentTeardownRef = useRef<DocumentTeardownObserver | null>(null);
  const [freshness] = useState(() => createFreshness(BRAIN_CHANGES));

  function runRefresh(issuedWhileLive: boolean): Promise<ListingRefreshOutcome> {
    const scope = brainDirectoryScope();
    const requestId = ++latestRequestIdRef.current;
    const refreshAttemptId = beginPageListRefresh();
    if (pushFlushTimerRef.current !== null) schedulePageListRefresh();
    const stamp = stampFetch();
    const publishOutcome = (outcome: ListingRefreshOutcome): ListingRefreshOutcome => {
      if (outcome === 'loaded') loadedRefreshAttemptsRef.current.push(refreshAttemptId);
      else {
        endPageListRefresh(refreshAttemptId);
        publishPageListRefreshOutcome({ attemptId: refreshAttemptId, outcome });
      }
      return outcome;
    };
    const abandonedByTeardown = () =>
      issuedWhileLive && documentTeardownRef.current?.isUnloading() === true;
    return fetchDocumentListShared({ fresh: requestId > 1 })
      .catch((err: unknown) => {
        if (abandonedByTeardown()) return null;
        throw err;
      })
      .then((fetched): ListingRefreshOutcome => {
        if (requestId !== latestRequestIdRef.current) return publishOutcome('superseded');
        if (fetched === null) return publishOutcome('superseded');
        if (scope !== brainDirectoryScope()) return publishOutcome('superseded');
        const listing = summarizeListing(fetched);
        setEntries(fetched.entries);
        setDirectoryScope(scope);
        const pageNames = applyListing(listing, listing.uploadStates);
        settleArrivingAssetLinks(listing.request);
        noteDocumentListingApplied(listing.request);
        serverListingLoadedRef.current = true;
        setSavedListing(false);
        const listed = fetched.listed;
        setLiveListing(listed !== null);
        setListedPageFilenames((previous) =>
          listed === null
            ? undefined
            : indexPageFilenames(listed.entries, fetched.request, previous),
        );
        if (listed !== null) writeSavedPageList(listed);
        setOptimisticPages((prev) => pruneConfirmedOptimisticPages(prev, pageNames));
        setOptimisticPageExtensions((prev) => pruneConfirmedOptimisticExtensions(prev, pageNames));
        freshness.confirm(stamp);
        setError(null);
        recoveryRef.current?.succeeded();
        pageListReady();
        return publishOutcome('loaded');
      })
      .catch((err): ListingRefreshOutcome => {
        if (isPublicApiScopeEnded(err)) return publishOutcome('superseded');
        if (requestId !== latestRequestIdRef.current) return publishOutcome('superseded');
        if (scope !== brainDirectoryScope()) return publishOutcome('superseded');
        logLoadPagesError(err);
        freshness.invalidate();
        const retried = isNetworkFailure(err) || (err instanceof ResourceError && err.transient);
        if (retried) recoveryRef.current?.failed();
        else recoveryRef.current?.succeeded();
        const fallback = t`Failed to load pages`;
        setError(
          retried && !isCloudNetworkError(err) ? fallback : cloudLoadErrorMessage(err, fallback),
        );
        return publishOutcome('failed');
      })
      .finally(() => {
        if (requestId !== latestRequestIdRef.current) return;
        setLoading(false);
      });
  }

  function refetch() {
    return runRefresh(documentTeardownRef.current?.isUnloading() !== true);
  }

  function addPage(documentPath: string, docExt?: string) {
    setOptimisticPageExtensions((prev) => {
      if (prev.get(documentPath) === docExt) return prev;
      const next = new Map(prev);
      if (docExt === undefined) next.delete(documentPath);
      else next.set(documentPath, docExt);
      return next;
    });
    setOptimisticPages((prev) => {
      if (prev.has(documentPath)) return prev;
      const next = new Set(prev);
      next.add(documentPath);
      return next;
    });
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: run only on mount
  useEffect(() => {
    documentTeardownRef.current = installDocumentTeardownObserver();
    let requestedWhileLive = true;
    const makeScheduler = () =>
      createRefreshScheduler(() => {
        const issuedWhileLive = requestedWhileLive;
        requestedWhileLive = true;
        return runRefresh(issuedWhileLive).then(() => {});
      });
    let scheduler = makeScheduler();
    const requestRefresh = () => {
      schedulePageListRefresh();
      if (documentTeardownRef.current?.isUnloading() === true) requestedWhileLive = false;
      scheduler.request();
    };
    recoveryRef.current = createConnectivityRetry(requestRefresh);
    showSavedPageList();
    requestRefresh();
    const unsubscribeScope = subscribeBrainDirectoryScope(() => {
      invalidatePageListCache();
      latestRequestIdRef.current += 1;
      loadedRefreshAttemptsRef.current = [];
      freshness.invalidate();
      recoveryRef.current?.succeeded();
      scheduler.dispose();
      scheduler = makeScheduler();
      setEntries(undefined);
      setListedPageFilenames(undefined);
      setServerPages(new Set());
      setServerPageTitles(new Map());
      setServerPageMeta(new Map());
      setServerAssetPaths(new Set());
      setUploadStates(new Map());
      setAssetVersions(new Map());
      setAssetSizes(new Map());
      setAssetClasses(new Map());
      setStoredFileReasons(new Map());
      setServerFolderPaths(new Set());
      setServerFilePaths(new Set());
      setServerDocumentPaths(new Set());
      setTabItems(undefined);
      setOptimisticPages(new Set());
      setOptimisticPageExtensions(new Map());
      resetArrivingAssetLinks();
      setDirectoryScope(undefined);
      setLoading(true);
      setError(null);
      setSavedListing(false);
      setLiveListing(false);
      serverListingLoadedRef.current = false;
      showSavedPageList();
      requestRefresh();
    });
    const unsubscribeReturn = refreshOnReturn(freshness, requestRefresh);
    const requestCoalescedRefresh = () => {
      if (pushFlushTimerRef.current !== null) return;
      schedulePageListRefresh();
      pushFlushTimerRef.current = setTimeout(() => {
        pushFlushTimerRef.current = null;
        requestRefresh();
      }, PUSH_REFRESH_COALESCE_MS);
    };
    const unsubscribe = subscribeToDocumentsChanged((channels, scope) => {
      if (!channels.includes('files')) return;
      if (scope?.dirs?.length === 0) latestRequestIdRef.current += 1;
      requestCoalescedRefresh();
    });
    const unsubscribeArrivals = onArrivingAssetLinksNeedListing(requestCoalescedRefresh);
    const unsubscribeRequests = onPageListRefreshRequested(() => {
      latestRequestIdRef.current += 1;
      requestRefresh();
    });
    return () => {
      latestRequestIdRef.current += 1;
      const loadedAttempts = loadedRefreshAttemptsRef.current;
      loadedRefreshAttemptsRef.current = [];
      for (const loadedAttempt of loadedAttempts) {
        endPageListRefresh(loadedAttempt);
        publishPageListRefreshOutcome({ attemptId: loadedAttempt, outcome: 'superseded' });
      }
      if (pushFlushTimerRef.current !== null) clearTimeout(pushFlushTimerRef.current);
      pushFlushTimerRef.current = null;
      recoveryRef.current?.dispose();
      recoveryRef.current = null;
      scheduler.dispose();
      cancelScheduledPageListRefresh();
      unsubscribeScope();
      unsubscribeReturn();
      unsubscribe();
      unsubscribeArrivals();
      unsubscribeRequests();
      documentTeardownRef.current?.uninstall();
      documentTeardownRef.current = null;
    };
  }, []);

  const pages = asTargetNamespace('document', mergePageSets(serverPages, optimisticPages));
  const pageTitles = mergePageTitles(serverPageTitles, optimisticPages);
  const pageMeta: ReadonlyMap<string, PageMeta> = serverPageMeta;
  const assetPaths = asTargetNamespace('file', serverAssetPaths);
  const filePaths = asTargetNamespace('file', serverFilePaths);
  const folderPaths = createTargetNamespace('folder', [
    ...deriveKnownFolderPaths(pages),
    ...serverFolderPaths,
  ]);
  const pagesBySlug = buildPagesBySlugIndex(pages, toWikiLinkSlug);
  const pagesByBasename = buildPagesByBasenameIndex(pages, toWikiLinkSlug);
  const pageIcons = buildPageIconsIndex(serverPageMeta);
  const pageExtensions = new Map(
    [...optimisticPageExtensions].filter(([name]) => optimisticPages.has(name)),
  );
  for (const [path, meta] of serverPageMeta)
    pageExtensions.set(path, meta.docExt ?? pageExtensionOf(path));
  const soleDocument = useSyncExternalStore(
    subscribeDocumentIndex,
    shownSoleDocument,
    shownSoleDocument,
  );
  const listed = directoryScope !== undefined;
  const documentIndex = documentIndexOf(
    withSoleDocument(withOptimisticPaths(serverDocumentPaths, optimisticPages), soleDocument),
    isAuthoritativeListing({ loading, listed, error, savedListing }),
    liveListing ? tabItems : undefined,
  );

  useEffect(() => {
    if (directoryScope === undefined || directoryScope !== brainDirectoryScope()) return;
    if (loading && savedListing) return;
    const loadedAttempts = loadedRefreshAttemptsRef.current;
    setPageListCache(
      {
        pages,
        folderPaths,
        pagesBySlug,
        pagesByBasename,
        assetPaths,
        filePaths,
        pageIcons,
        pageTitles,
        pageExtensions,
        assetSizes,
        assetClasses,
        storedFileReasons,
        documentIndex,
        scope: directoryScope,
        confirmed: liveListing,
      },
      loadedAttempts,
    );
    loadedRefreshAttemptsRef.current = [];
    for (const loadedAttempt of loadedAttempts) {
      endPageListRefresh(loadedAttempt);
    }
  }, [
    pages,
    folderPaths,
    pagesBySlug,
    pagesByBasename,
    assetPaths,
    filePaths,
    pageIcons,
    pageTitles,
    pageExtensions,
    assetSizes,
    assetClasses,
    storedFileReasons,
    documentIndex,
    directoryScope,
    loading,
    savedListing,
    liveListing,
  ]);

  const unconfirmed = loading && savedListing;

  return (
    <PageListContext
      value={{
        pages,
        pagesBySlug,
        pagesByBasename,
        pageTitles,
        pageMeta,
        pageExtensions,
        documentIndex,
        folderPaths,
        assetPaths,
        uploadStates,
        assetVersions: unconfirmed ? NO_ASSET_VERSIONS : assetVersions,
        assetSizes: unconfirmed ? NO_ASSET_SIZES : assetSizes,
        assetClasses: unconfirmed ? NO_ASSET_CLASSES : assetClasses,
        storedFileReasons: unconfirmed ? NO_STORED_FILE_REASONS : storedFileReasons,
        filePaths,
        loading,
        listed,
        error,
        savedListing,
        refetch,
        addPage,
      }}
    >
      <ListedPageFilenamesContext value={listedPageFilenames}>
        <ListedEntriesContext value={entries ?? (error === null ? undefined : null)}>
          {children}
        </ListedEntriesContext>
      </ListedPageFilenamesContext>
    </PageListContext>
  );
}

export function usePageList(): PageListContextValue {
  const ctx = use(PageListContext);
  if (!ctx) {
    throw new Error('usePageList must be used within <PageListProvider />');
  }
  return ctx;
}

export function useOptionalPageList(): PageListContextValue | null {
  return use(PageListContext);
}
