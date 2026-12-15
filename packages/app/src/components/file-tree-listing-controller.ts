import {
  type DirectorySortSpec,
  directorySortSpecKey,
} from '@inkeep/openknowledge-core/namespace/order';
import { createConnectivityRetry } from '@/lib/connectivity-retry';
import { type ListedDocumentPath, listedDocumentNamer } from '@/lib/listed-document-names';
import {
  BRAIN_CHANGES,
  createFreshness,
  type FetchStamp,
  type Freshness,
  stampFetch,
} from '@/lib/return-refresh';
import {
  collectionTreePathOf,
  fileEntryToTreePath,
  folderPathToTreeDirectoryPath,
} from './file-tree-adapter';
import type {
  DirectoryListingMessages,
  DirectoryListingSource,
  DirectoryPage,
} from './file-tree-listing-source';
import {
  ensureFolderEntries,
  entryParentPath,
  pruneDirectoryContents,
  spliceDirectoryWindow,
  upsertDirectoryEntries,
} from './file-tree-merge';
import { entryIdentity } from './file-tree-operations';
import { compareFileEntries } from './file-tree-sort';
import { type FileEntry, filterVisibleEntries, isFolderEntry } from './file-tree-utils';

const CONNECTIVITY_RECONNECT_RETRY_MS = 2_000;
const MAX_CONCURRENT_PREFETCHES = 3;
const MAX_PREFETCHED_DIRECTORIES = 64;
const SEARCH_CRAWL_CONCURRENCY = 4;
const PREFETCH_RETRY_AFTER_MS = 30_000;
const MAX_REFRESH_PAGE_SIZE = 500;
const MAX_STALE_RESTARTS = 3;
const MAX_EMPTY_VISIBLE_AUTO_PAGES = 10;
const RESUME_RECOVERY_MIN_INTERVAL_MS = 2_000;
const REVISION_BATCH = 500;

export interface FileTreeListingMessages extends DirectoryListingMessages {
  couldNotReachServerTitle: string;
}

export interface FileTreeListingVisibility {
  showHiddenFiles: boolean;
}

export type FileTreeSearchCoverage = 'idle' | 'loading' | 'complete' | 'partial';

export interface FileTreeListingSnapshot {
  readonly entries: readonly FileEntry[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly reconnecting: boolean;
  readonly truncatedShownCount: number | null;
  readonly directoriesWithMore: ReadonlySet<string>;
  readonly loadingDirectories: ReadonlySet<string>;
  readonly searchCoverage: FileTreeSearchCoverage;
}

export interface FileTreeListingStats {
  readonly retainedEntries: number;
  readonly loadedDirectories: number;
  readonly requests: number;
}

export interface FileTreeListingControllerOptions {
  readonly source: DirectoryListingSource;
  readonly pageSize: number;
  readonly retainedEntryBudget: number;
  readonly isRelaunchInFlight: () => boolean;
  readonly folderLookahead?: number;
  readonly connection?: {
    readonly offline: () => boolean;
    readonly subscribe: (listener: () => void) => () => void;
    readonly noticeAfterMs: number;
  };
  readonly now?: () => number;
  readonly savedEntries?: {
    readonly read: () => Promise<readonly FileEntry[] | null>;
    readonly write: (entries: readonly FileEntry[]) => void;
  };
}

const SAVED_ENTRIES_WRITE_DELAY_MS = 300;

interface DirectoryMeta {
  readonly cursorFolderId: string | undefined;
  listedAt: number;
  readonly path: string;
  sortKey: string;
  revision: string | null;
  cursors: (string | null)[];
  pageCounts: number[];
  loaded: number;
  lastUsedAt: number;
  stale: boolean;
  freshness: Freshness;
}

interface InflightRequest {
  readonly kind: 'first' | 'more' | 'refresh';
  readonly controller: AbortController;
  rerun: boolean;
  confirmedFolders?: Set<string>;
  probedRevision?: string | null;
  probedStamp?: FetchStamp;
}

function confirmFolder(request: InflightRequest, treePath: string): void {
  request.confirmedFolders ??= new Set();
  request.confirmedFolders.add(treePath);
}

interface Reread {
  readonly path: string;
  readonly after: number;
  readonly settle: () => void;
}

interface ListingLifetime {
  readonly revisions: AbortController;
  recovering: boolean;
  recoverAgain: boolean;
}

interface PrefetchedWindow {
  readonly path: string;
  readonly stamp: FetchStamp;
  readonly controller: AbortController;
  readonly result: Promise<PrefetchResult>;
}

type WindowResult =
  | {
      kind: 'window';
      folderId: string | undefined;
      startedAt: number;
      entries: FileEntry[];
      cursors: (string | null)[];
      pageCounts: number[];
      page: DirectoryPage;
    }
  | { kind: 'missing' }
  | { kind: 'failed' };

type PrefetchResult = Extract<WindowResult, { kind: 'window' | 'failed' }>;

function knownToHaveNoChildren(entry: FileEntry | undefined): boolean {
  return entry !== undefined && isFolderEntry(entry) && entry.hasChildren === false;
}

function treeDirectory(path: string): string {
  return folderPathToTreeDirectoryPath(path);
}

function folderPathOfTreeDirectory(treePath: string): string {
  return treePath.endsWith('/') ? treePath.slice(0, -1) : treePath;
}

function ancestorsOf(path: string): string[] {
  const segments = path.split('/').filter(Boolean);
  const ancestors = [''];
  for (let index = 1; index < segments.length; index += 1)
    ancestors.push(segments.slice(0, index).join('/'));
  return ancestors;
}

function parentDirectory(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function omitsConfirmedChildFolder(
  path: string,
  result: WindowResult,
  confirmedFolders: ReadonlySet<string> | undefined,
): boolean {
  if (confirmedFolders === undefined || result.kind !== 'window') return false;
  if (result.cursors.at(-1) !== null) return false;
  const prefix = treeDirectory(path);
  const listed = new Set(result.entries.map(fileEntryToTreePath));
  for (const treePath of confirmedFolders) {
    if (!isDirectChild(prefix, treePath)) continue;
    if (!listed.has(treePath)) return true;
  }
  return false;
}

function isAncestorOrSelf(ancestor: string, path: string): boolean {
  return ancestor === '' || path === ancestor || path.startsWith(`${ancestor}/`);
}

function isDirectChild(directoryTreePath: string, treePath: string): boolean {
  if (!treePath.startsWith(directoryTreePath) || treePath === directoryTreePath) return false;
  const rest = treePath.slice(directoryTreePath.length).replace(/\/$/, '');
  return rest !== '' && !rest.includes('/');
}

function namePagedDocuments(path: string, entries: FileEntry[]): FileEntry[] {
  const documents = entries.filter(
    (entry) => entry.kind === 'document' && entry.docExt && parentDirectory(entry.docName) === path,
  );
  const pathOf = collectionTreePathOf(documents);
  const listed = new Map<FileEntry, ListedDocumentPath>();
  for (const entry of documents)
    listed.set(entry, { path: pathOf(entry), documentType: 'markdown' });
  const nameOf = listedDocumentNamer(listed.values());
  return entries.map((entry) => {
    const document = listed.get(entry);
    if (document === undefined || entry.kind !== 'document') return entry;
    const { docName } = nameOf(document);
    return docName === entry.docName ? entry : { ...entry, docName };
  });
}

function directChildCount(entries: readonly FileEntry[], directory: string): number {
  const prefix = treeDirectory(directory);
  let count = 0;
  for (const entry of entries) if (isDirectChild(prefix, fileEntryToTreePath(entry))) count += 1;
  return count;
}

function withoutUploadState(entry: FileEntry): FileEntry {
  if (!('uploadState' in entry)) return entry;
  const { uploadState: _uploadState, ...rest } = entry;
  return rest;
}

function isSavedFileEntry(entry: unknown): entry is FileEntry {
  if (typeof entry !== 'object' || entry === null) return false;
  const record = entry as Record<string, unknown>;
  if (record.kind === 'document') return typeof record.docName === 'string';
  if (record.kind === 'asset' || record.kind === 'folder') return typeof record.path === 'string';
  return false;
}

export class FileTreeListingController {
  readonly #options: FileTreeListingControllerOptions;
  readonly #listeners = new Set<() => void>();
  #folders = new Map<string, FileEntry>();
  readonly #directories = new Map<string, DirectoryMeta>();
  readonly #inflight = new Map<string, InflightRequest>();
  readonly #optimisticAdds = new Map<string, number>();
  readonly #emptyVisibleAutoPages = new Map<string, number>();
  readonly #prefetched = new Map<string, PrefetchedWindow>();
  #prefetchQueue = new Set<string>();
  readonly #prefetchFailedAt = new Map<string, number>();
  #prefetchesRunning = 0;
  #searchActive = false;
  #searchCrawling = false;
  readonly #searchUnreadable = new Set<string>();
  #searchGeneration = 0;
  #snapshot: FileTreeListingSnapshot = {
    entries: [],
    loading: true,
    error: null,
    reconnecting: false,
    truncatedShownCount: null,
    directoriesWithMore: new Set(),
    loadingDirectories: new Set(),
    searchCoverage: 'idle',
  };
  #visibility: FileTreeListingVisibility = {
    showHiddenFiles: false,
  };
  #sort: DirectorySortSpec = { order: 'default', lexicographic: 'default', reverse: false };
  #messages: FileTreeListingMessages = {
    fallbackErrorTitle: '',
    couldNotReachServerTitle: '',
  };
  #expanded: ReadonlySet<string> = new Set();
  #pinned: ReadonlySet<string> = new Set();
  #requests = 0;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #active: ListingLifetime | null = null;
  #lastRecovery = 0;
  #removalGeneration = 0;
  #relaunch: boolean | undefined;
  #connectivity: ReturnType<typeof createConnectivityRetry> | null = null;
  readonly #savedDirectories = new Set<string>();
  #savedEntriesRequested = false;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  #connectivityError: string | null = null;
  #inOutage = false;
  #outageNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  #stopWatchingConnection: (() => void) | null = null;
  readonly #rereads = new Set<Reread>();
  #windowPasses = 0;
  #listingVersion = 0;

  constructor(options: FileTreeListingControllerOptions) {
    this.#options = options;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): FileTreeListingSnapshot => this.#snapshot;

  configure(input: {
    readonly visibility: FileTreeListingVisibility;
    readonly sort: DirectorySortSpec;
    readonly messages: FileTreeListingMessages;
  }): void {
    this.#messages = input.messages;
    const previousVisibility = this.#visibility;
    this.#visibility = input.visibility;
    const previousSortKey = directorySortSpecKey(this.#sort);
    this.#sort = input.sort;
    if (!this.#active) return;
    if (previousVisibility.showHiddenFiles !== input.visibility.showHiddenFiles)
      for (const path of this.#directories.values().map((entry) => entry.path))
        this.#continueThroughHiddenEntries(path);
    const sortKey = directorySortSpecKey(input.sort);
    if (sortKey !== previousSortKey) this.#discardPrefetches();
    if (sortKey !== previousSortKey) this.#resort(sortKey);
  }

  start(): void {
    if (this.#active) return;
    this.#active = { revisions: new AbortController(), recovering: false, recoverAgain: false };
    this.#connectivity = createConnectivityRetry(() => {
      if (this.#active) void this.recover();
    });
    const connection = this.#options.connection;
    this.#stopWatchingConnection =
      connection?.subscribe(() => {
        if (this.#active && this.#inOutage && connection.offline()) this.#announceOutage();
      }) ?? null;
    this.#showSavedEntries();
    void this.#loadWindow('', 'first');
  }

  dispose(): void {
    this.#active?.revisions.abort();
    this.#active = null;
    for (const request of this.#inflight.values()) request.controller.abort();
    this.#inflight.clear();
    this.#discardPrefetches();
    this.#directories.clear();
    this.#clearRetry();
    this.#clearOutage();
    this.#stopWatchingConnection?.();
    this.#stopWatchingConnection = null;
    this.#connectivity?.dispose();
    this.#connectivity = null;
    if (this.#saveTimer !== null) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    for (const reread of this.#rereads) reread.settle();
    this.#rereads.clear();
  }

  reread(folderPath: string): Promise<void> {
    if (!this.#active) return Promise.resolve();
    let path = folderPath;
    while (path !== '' && !this.#isListed(path)) path = parentDirectory(path);
    if (!this.#isListed(path)) return Promise.resolve();
    const meta = this.#directory(path);
    if (meta !== undefined && !this.#isVisible(path)) {
      meta.stale = true;
      return Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#rereads.add({ path, after: this.#windowPasses, settle: resolve });
    this.#invalidate([path]);
    return promise;
  }

  #isListed(path: string): boolean {
    return this.#directories.has(this.#directoryKey(path)) || this.#inflight.has(path);
  }

  #awaitsReread(path: string): boolean {
    for (const reread of this.#rereads) if (reread.path === path) return true;
    return false;
  }

  #settleRereads(path: string, pass: number): void {
    for (const reread of this.#rereads) {
      if (reread.path !== path || reread.after >= pass) continue;
      this.#rereads.delete(reread);
      reread.settle();
    }
  }

  get searchActive(): boolean {
    return this.#searchActive;
  }

  get showingSavedEntries(): boolean {
    return this.#savedDirectories.has('');
  }

  setEntries(action: FileEntry[] | ((current: FileEntry[]) => FileEntry[])): void {
    const previous = new Set(this.#snapshot.entries.map(fileEntryToTreePath));
    const next = typeof action === 'function' ? action([...this.#snapshot.entries]) : action;
    const remaining = new Set(next.map(fileEntryToTreePath));
    const removed = [...previous].filter((path) => !remaining.has(path));
    for (const treePath of remaining) {
      if (!treePath.endsWith('/') || previous.has(treePath)) continue;
      const folder = folderPathOfTreeDirectory(treePath);
      const parent = parentDirectory(folder);
      this.#discardPrefetch(parent);
      for (const path of [folder, parent]) {
        const request = this.#inflight.get(path);
        if (request !== undefined) confirmFolder(request, treePath);
      }
    }
    this.#commit(next);
    if (removed.length > 0) this.#invalidateLocalRemovals(removed);
  }

  #invalidateLocalRemovals(removed: readonly string[]): void {
    this.#removalGeneration += 1;
    const folders = removed.filter((path) => path.endsWith('/'));
    const removedPaths = new Set(removed);
    for (const path of this.#optimisticAdds.keys())
      if (removedPaths.has(path) || folders.some((folder) => path.startsWith(folder)))
        this.#optimisticAdds.delete(path);
    const parents = new Set(removed.map((path) => parentDirectory(path.replace(/\/$/, ''))));
    const withinRemovedFolder = (path: string) =>
      folders.some((folder) => treeDirectory(path).startsWith(folder));
    for (const folder of folders) this.#dropDirectoryMeta(folderPathOfTreeDirectory(folder));
    for (const path of parents) {
      this.#inflight.get(path)?.controller.abort();
      this.#inflight.delete(path);
      this.#discardPrefetch(path);
      const meta = this.#directory(path);
      if (meta !== undefined) meta.stale = true;
    }
    this.#publishLoading();
    this.#publishPaging();
    if (!this.#active) return;
    for (const parent of parents) {
      if (withinRemovedFolder(parent) || !this.#isVisible(parent)) continue;
      void this.#loadWindow(
        parent,
        this.#directories.has(this.#directoryKey(parent)) ? 'refresh' : 'first',
      );
    }
  }

  setError(action: string | null | ((current: string | null) => string | null)): void {
    this.#update({
      error: typeof action === 'function' ? action(this.#snapshot.error) : action,
    });
  }

  recordOptimisticAdd(entry: FileEntry): void {
    this.#optimisticAdds.set(fileEntryToTreePath(entry), this.#now());
  }

  observeExpandedFolderPaths(paths: readonly string[]): void {
    const previous = this.#expanded;
    this.#expanded = new Set(paths);
    this.#syncVisibleDirectories();
    for (const treePath of this.#expanded) {
      if (previous.has(treePath)) continue;
      const path = folderPathOfTreeDirectory(treePath);
      if (this.#directories.has(this.#directoryKey(path))) this.#prefetchChildFolders(path);
    }
  }

  prefetchFolder(folderTreePath: string): void {
    const path = folderPathOfTreeDirectory(folderTreePath);
    if (!this.#active || !this.#mayPrefetch(path)) return;
    const treePath = treeDirectory(path);
    const folder = this.#snapshot.entries.find(
      (entry) => isFolderEntry(entry) && fileEntryToTreePath(entry) === treePath,
    );
    if (folder?.localOnly || knownToHaveNoChildren(folder)) return;
    this.#prefetchQueue.delete(path);
    this.#prefetchQueue = new Set([path, ...this.#prefetchQueue]);
    this.#drainPrefetches();
  }

  ensureDirectoriesLoaded(folderPaths: readonly string[]): void {
    this.#pinned = new Set(folderPaths.filter((path) => path !== ''));
    for (const path of this.#pinned) this.#requestDirectory(path);
  }

  setSearchActive(active: boolean): void {
    if (this.#searchActive === active) return;
    this.#searchActive = active;
    if (active) {
      this.#update({ searchCoverage: 'loading' });
      void this.#crawlForSearch();
      return;
    }
    this.#searchGeneration += 1;
    this.#searchUnreadable.clear();
    this.#update({ searchCoverage: 'idle' });
    this.#evictToBudget();
  }

  loadMore(folderTreePath: string): void {
    void this.#loadNextPage(folderPathOfTreeDirectory(folderTreePath));
  }

  handleFilesChanged(dirs: readonly string[] | undefined): void {
    if (dirs === undefined) {
      void this.recover();
      return;
    }
    for (const path of this.#prefetched.values().map((entry) => entry.path))
      if (dirs.some((dir) => isAncestorOrSelf(path, dir))) this.#discardPrefetch(path);
    this.#markMayHaveChildren(dirs);
    this.#invalidate(this.#signaledDirectories(dirs));
    this.#syncVisibleDirectories();
  }

  observeRelaunch(inFlight: boolean): void {
    const previous = this.#relaunch;
    this.#relaunch = inFlight;
    if (previous !== undefined && previous !== inFlight && this.#active) void this.recover();
  }

  handleResume(): void {
    if (!this.#mayHaveMissedChanges()) return;
    if (this.#now() - this.#lastRecovery < RESUME_RECOVERY_MIN_INTERVAL_MS) return;
    void this.recover();
  }

  stats(): FileTreeListingStats {
    return {
      retainedEntries: this.#snapshot.entries.length,
      loadedDirectories: this.#directories.size,
      requests: this.#requests,
    };
  }

  async recover(): Promise<void> {
    const active = this.#active;
    if (!active) return;
    if (active.recovering) {
      active.recoverAgain = true;
      return;
    }
    active.recovering = true;
    try {
      do {
        active.recoverAgain = false;
        await this.#recoverOnce(active);
      } while (active.recoverAgain && !active.revisions.signal.aborted);
    } finally {
      active.recovering = false;
    }
  }

  async #recoverOnce(active: ListingLifetime): Promise<void> {
    const removalGeneration = this.#removalGeneration;
    this.#lastRecovery = this.#now();
    this.#discardPrefetches();
    const stamp = stampFetch();
    const loaded = [
      ...new Set([
        ...this.#directories.values().map((entry) => entry.path),
        ...this.#inflight.keys(),
      ]),
    ];
    if (loaded.length === 0) {
      void this.#loadWindow('', 'first');
      return;
    }
    this.#requests += Math.ceil(loaded.length / REVISION_BATCH);
    const probedMeta = new Map(loaded.map((path) => [path, this.#directory(path)]));
    const result = await this.#options.source
      .readRevisions(loaded, active.revisions.signal)
      .catch((cause: unknown) => ({ kind: 'network-error' as const, cause }));
    if (active.revisions.signal.aborted) return;
    if (removalGeneration !== this.#removalGeneration) {
      active.recoverAgain = true;
      return;
    }
    if (result.kind === 'network-error') {
      this.#reportConnectivityFailure();
      return;
    }
    if (result.kind !== 'revisions') {
      this.#invalidate(loaded);
      this.#syncVisibleDirectories('in-tree');
      return;
    }
    const changed: string[] = [];
    let entries = this.#snapshot.entries as FileEntry[];
    for (const path of loaded) {
      if (!result.revisions.has(path)) continue;
      const meta = this.#directory(path);
      const revision = result.revisions.get(path);
      if (meta === undefined) {
        const inflight = this.#inflight.get(path);
        if (inflight !== undefined && inflight.kind !== 'more') {
          inflight.probedRevision = revision ?? null;
          inflight.probedStamp = stamp;
        }
        continue;
      }
      meta.freshness.confirm(stamp);
      if (revision === null) {
        if (meta !== probedMeta.get(path)) {
          changed.push(path);
          continue;
        }
        this.#dropDirectoryMeta(path);
        if (path !== '')
          entries = pruneDirectoryContents(entries, treeDirectory(path), { includeSelf: true });
        continue;
      }
      if (revision !== meta.revision || this.#awaitsReread(path)) changed.push(path);
    }
    if (entries !== this.#snapshot.entries) this.#commit(entries);
    this.#publishPaging();
    const listingsBefore = this.#inflight.size;
    this.#invalidate(changed);
    this.#syncVisibleDirectories('in-tree');
    this.#noteConnectivityRecovered(this.#inflight.size > listingsBefore ? 'kept' : 'reset');
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  #mayHaveMissedChanges(): boolean {
    if (this.#directories.size === 0) return createFreshness(BRAIN_CHANGES).isDue();
    for (const meta of this.#directories.values()) if (meta.freshness.isDue()) return true;
    return false;
  }

  #forgetLiveness(): void {
    for (const meta of this.#directories.values()) meta.freshness.invalidate();
  }

  #update(patch: Partial<FileTreeListingSnapshot>): void {
    let changed = false;
    for (const [key, value] of Object.entries(patch))
      if (this.#snapshot[key as keyof FileTreeListingSnapshot] !== value) changed = true;
    if (!changed) return;
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }

  #linkView(path: string, folders = this.#folders): string | undefined {
    return ancestorsOf(path).findLast((parent) => folders.get(parent)?.link);
  }

  #childrenView(path: string): string | undefined {
    return this.#folders.get(path)?.link ? path : this.#linkView(path);
  }

  #directoryKey(path: string, folders = this.#folders): string {
    const key = folders.get(path)?.entryKey;
    if (key === undefined) return `path:${path}`;
    const link = this.#linkView(path, folders);
    return link === undefined ? key : `link:${link}/${key}`;
  }

  #conflictsWithNewerLocation(path: string, entries: FileEntry[], startedAt: number) {
    if (startedAt === this.#listingVersion) return false;
    const keys = new Set(entries.map((entry) => entry.entryKey));
    const view = this.#childrenView(path);
    return this.#snapshot.entries.some((entry) => {
      if (!entry.entryKey || !keys.has(entry.entryKey)) return false;
      const parent = folderPathOfTreeDirectory(entryParentPath(fileEntryToTreePath(entry)));
      if (parent === path || this.#childrenView(parent) !== view) return false;
      const meta = this.#directory(parent);
      return meta !== undefined && meta.listedAt > startedAt;
    });
  }

  #directory(path: string) {
    return this.#directories.get(this.#directoryKey(path));
  }

  #commit(entries: FileEntry[]): void {
    const folders = new Map<string, FileEntry>();
    const replaced = new Set<string>();
    for (const entry of entries) {
      if (!isFolderEntry(entry)) continue;
      folders.set(entry.path, entry);
      const prior = this.#folders.get(entry.path);
      if (prior?.entryKey && entry.entryKey && prior.entryKey !== entry.entryKey)
        replaced.add(entry.path);
    }
    for (const path of replaced) {
      this.#dropDirectoryMeta(path);
      entries = pruneDirectoryContents(entries, treeDirectory(path), { includeSelf: false });
    }
    if (replaced.size > 0) {
      for (const path of folders.keys()) {
        if (ancestorsOf(path).some((ancestor) => replaced.has(ancestor))) folders.delete(path);
      }
    }
    for (const [path, previous] of this.#folders) {
      if (previous.entryKey && !folders.has(path)) this.#forgetDirectory(path);
    }
    for (const [path, entry] of folders) {
      if (!entry.entryKey || this.#folders.get(path)?.entryKey !== undefined) continue;
      const key = this.#directoryKey(path);
      const meta = this.#directories.get(key);
      if (meta) {
        this.#directories.delete(key);
        this.#directories.set(this.#directoryKey(path, folders), meta);
      }
      this.#discardPrefetch(path);
    }
    this.#folders = folders;
    this.#update({ entries });
    for (const path of replaced) {
      if (this.#active && this.#isVisible(path) && !knownToHaveNoChildren(folders.get(path)))
        void this.#loadWindow(path, 'first');
    }
  }

  #confirmNewlyListedFolders(listed: readonly FileEntry[]): void {
    if (this.#inflight.size === 0) return;
    const overlapping = new Map<string, InflightRequest>();
    for (const entry of listed) {
      if (!isFolderEntry(entry)) continue;
      const treePath = fileEntryToTreePath(entry);
      const request = this.#inflight.get(folderPathOfTreeDirectory(treePath));
      if (request !== undefined) overlapping.set(treePath, request);
    }
    if (overlapping.size === 0) return;
    for (const entry of this.#snapshot.entries) {
      if (isFolderEntry(entry)) overlapping.delete(fileEntryToTreePath(entry));
    }
    for (const [treePath, request] of overlapping) confirmFolder(request, treePath);
  }

  #publishPaging(): void {
    const more = new Set<string>();
    for (const meta of this.#directories.values())
      if (meta.cursors.at(-1)) more.add(treeDirectory(meta.path));
    const previous = this.#snapshot.directoriesWithMore;
    if (previous.size === more.size && [...more].every((path) => previous.has(path))) return;
    this.#update({ directoriesWithMore: more });
  }

  #clearRetry(): void {
    if (this.#retryTimer === null) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }

  #clearOutage(): void {
    this.#inOutage = false;
    if (this.#outageNoticeTimer === null) return;
    clearTimeout(this.#outageNoticeTimer);
    this.#outageNoticeTimer = null;
  }

  #noteConnectivityRecovered(backoff: 'reset' | 'kept' = 'reset'): void {
    this.#clearRetry();
    this.#clearOutage();
    if (backoff === 'reset') this.#connectivity?.succeeded();
    else this.#connectivity?.reached();
    const error = this.#snapshot.error === this.#connectivityError ? null : this.#snapshot.error;
    this.#connectivityError = null;
    this.#update({ reconnecting: false, error });
  }

  #reportServerReachableError(title: string): void {
    this.#noteConnectivityRecovered();
    this.#lastRecovery = 0;
    this.#forgetLiveness();
    this.#update({ error: title });
  }

  #reportConnectivityFailure(): void {
    this.#discardPrefetches();
    this.#lastRecovery = 0;
    this.#forgetLiveness();
    this.#clearRetry();
    if (this.#options.isRelaunchInFlight()) {
      this.#update({ error: null, reconnecting: true });
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = null;
        if (this.#active) void this.recover();
      }, CONNECTIVITY_RECONNECT_RETRY_MS);
      return;
    }
    this.#inOutage = true;
    const connection = this.#options.connection;
    if (connection === undefined || connection.offline() || this.#connectivityError !== null) {
      this.#announceOutage();
    } else {
      this.#update({ reconnecting: true });
      this.#outageNoticeTimer ??= setTimeout(() => {
        this.#outageNoticeTimer = null;
        if (this.#active && this.#inOutage) this.#announceOutage();
      }, connection.noticeAfterMs);
    }
    this.#connectivity?.failed();
  }

  #showSavedEntries(): void {
    const saved = this.#options.savedEntries;
    if (saved === undefined || this.#savedEntriesRequested) return;
    this.#savedEntriesRequested = true;
    void saved.read().then((entries) => {
      if (!this.#active || entries === null || entries.length === 0) return;
      if (!entries.every(isSavedFileEntry)) return;
      if (this.#snapshot.entries.length > 0 || this.#directories.size > 0) return;
      this.#savedDirectories.add('');
      for (const entry of entries)
        this.#savedDirectories.add(entryParentPath(fileEntryToTreePath(entry)));
      this.#commit([...entries]);
      this.#update({ loading: false });
      this.#publishLoading();
    });
  }

  #replaceSavedDirectory(path: string): void {
    if (!this.#savedDirectories.delete(treeDirectory(path)) || path !== '') return;
    const unrefreshed = new Set(
      [...this.#savedDirectories].filter(
        (directory) => !this.#isVisible(folderPathOfTreeDirectory(directory)),
      ),
    );
    for (const directory of unrefreshed) this.#savedDirectories.delete(directory);
    this.#snapshot = {
      ...this.#snapshot,
      entries: this.#snapshot.entries.filter(
        (entry) => !unrefreshed.has(entryParentPath(fileEntryToTreePath(entry))),
      ),
    };
  }

  #scheduleSavedEntriesWrite(): void {
    const saved = this.#options.savedEntries;
    if (saved === undefined || this.showingSavedEntries) return;
    if (this.#saveTimer !== null) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      if (this.#active && !this.showingSavedEntries)
        saved.write(this.#snapshot.entries.map(withoutUploadState));
    }, SAVED_ENTRIES_WRITE_DELAY_MS);
  }

  #announceOutage(): void {
    this.#connectivityError = this.#messages.couldNotReachServerTitle;
    this.#update({ reconnecting: false, error: this.#connectivityError });
  }

  #logFailure(path: string, kind: 'fetch failed' | 'http error', cause: unknown): void {
    if (path === '') console.warn(`[FileTree] ${kind}:`, cause);
    else console.warn(`[FileTree] lazy folder children ${kind}:`, treeDirectory(path), cause);
  }

  #isExpanded(path: string): boolean {
    return path === '' || this.#expanded.has(treeDirectory(path));
  }

  #isVisible(path: string): boolean {
    if (path === '' || this.#pinned.has(path)) return true;
    return (
      ancestorsOf(path).every((ancestor) => this.#isExpanded(ancestor)) && this.#isExpanded(path)
    );
  }

  #isPinned(path: string): boolean {
    if (path === '') return false;
    for (const pinned of this.#pinned) if (isAncestorOrSelf(path, pinned)) return true;
    return false;
  }

  #isProtected(path: string): boolean {
    return this.#searchActive || path === '' || this.#isPinned(path) || this.#isVisible(path);
  }

  #syncVisibleDirectories(unlisted: 'any' | 'in-tree' = 'any'): void {
    const sortKey = directorySortSpecKey(this.#sort);
    for (const treePath of this.#expanded) {
      const path = folderPathOfTreeDirectory(treePath);
      if (!this.#isVisible(path)) continue;
      const meta = this.#directory(path);
      if (meta !== undefined) {
        meta.lastUsedAt = this.#now();
        if (meta.stale || meta.sortKey !== sortKey) void this.#loadWindow(path, 'refresh');
        continue;
      }
      if (this.#inflight.has(path)) continue;
      const folder = this.#folders.get(path);
      if (unlisted === 'in-tree' && folder === undefined) continue;
      if (knownToHaveNoChildren(folder)) continue;
      void this.#loadWindow(path, 'first');
    }
  }

  #signaledDirectories(dirs: readonly string[]): string[] {
    const targets = new Set<string>();
    for (const dir of dirs) {
      if (this.#directories.has(this.#directoryKey(dir)) || this.#inflight.has(dir)) {
        targets.add(dir);
        continue;
      }
      let child = dir;
      while (child !== '') {
        const parent = parentDirectory(child);
        if (this.#directories.has(this.#directoryKey(parent))) {
          if (!this.#folders.has(child)) targets.add(parent);
          break;
        }
        child = parent;
      }
    }
    return [...targets];
  }

  readonly #keepChildFolder = (folderTreePath: string): boolean => {
    const path = folderPathOfTreeDirectory(folderTreePath);
    return this.#directories.has(this.#directoryKey(path)) || this.#isPinned(path);
  };

  #dropDirectoryMeta(path: string): void {
    const paths = new Set([
      ...this.#directories.values().map((entry) => entry.path),
      ...this.#inflight.keys(),
      ...this.#prefetched.values().map((entry) => entry.path),
      ...this.#prefetchQueue,
      ...this.#prefetchFailedAt.keys(),
      ...this.#emptyVisibleAutoPages.keys(),
    ]);
    for (const key of paths) {
      if (!isAncestorOrSelf(path, key)) continue;
      this.#forgetDirectory(key);
    }
    this.#publishLoading();
  }

  #forgetDirectory(path: string) {
    this.#directories.delete(this.#directoryKey(path));
    this.#inflight.get(path)?.controller.abort();
    this.#inflight.delete(path);
    this.#settleRereads(path, Number.POSITIVE_INFINITY);
    this.#discardPrefetch(path);
    this.#prefetchFailedAt.delete(path);
    this.#emptyVisibleAutoPages.delete(path);
  }

  #pruneOrphanedDirectories(): void {
    for (const path of new Set([
      ...this.#directories.values().map((entry) => entry.path),
      ...this.#inflight.keys(),
      ...this.#prefetched.values().map((entry) => entry.path),
      ...this.#prefetchQueue,
    ])) {
      if (path === '' || this.#folders.has(path) || this.#isPinned(path)) continue;
      this.#dropDirectoryMeta(path);
    }
    this.#publishLoading();
  }

  #evictToBudget(activePath?: string): void {
    if (this.#searchActive) return;
    const budget = this.#options.retainedEntryBudget;
    let entries = this.#snapshot.entries as FileEntry[];
    if (entries.length <= budget) return;
    const candidates = [...this.#directories.values()]
      .filter((meta) => !this.#isProtected(meta.path))
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt);
    for (const meta of candidates) {
      if (entries.length <= budget) break;
      entries = pruneDirectoryContents(entries, treeDirectory(meta.path), { includeSelf: false });
      this.#dropDirectoryMeta(meta.path);
    }
    if (entries.length > budget) {
      const trimmable = [...this.#directories.values()]
        .filter(
          (meta) =>
            meta.cursors.length > 1 && !this.#inflight.has(meta.path) && meta.path !== activePath,
        )
        .sort((left, right) => left.lastUsedAt - right.lastUsedAt);
      for (const meta of trimmable) {
        if (entries.length <= budget) break;
        entries = this.#trimToFirstPage(entries, meta);
      }
    }
    if (entries === this.#snapshot.entries) return;
    this.#commit(entries);
    this.#publishPaging();
  }

  #trimToFirstPage(entries: FileEntry[], meta: DirectoryMeta): FileEntry[] {
    const keep = meta.pageCounts[0] ?? this.#options.pageSize;
    const prefix = treeDirectory(meta.path);
    const children = entries.filter((entry) => isDirectChild(prefix, fileEntryToTreePath(entry)));
    if (children.length <= keep) return entries;
    const removedPaths = new Set<string>();
    const removedFolders: string[] = [];
    for (const entry of [...children]
      .sort((left, right) => compareFileEntries(left, right, this.#sort))
      .slice(keep)) {
      const treePath = fileEntryToTreePath(entry);
      if (treePath.endsWith('/')) {
        if (this.#keepChildFolder(treePath)) continue;
        removedFolders.push(treePath);
      }
      removedPaths.add(treePath);
    }
    meta.cursors = meta.cursors.slice(0, 1);
    meta.pageCounts = meta.pageCounts.slice(0, 1);
    meta.loaded = Math.min(meta.loaded, keep);
    return entries.filter((entry) => {
      const treePath = fileEntryToTreePath(entry);
      if (removedPaths.has(treePath)) return false;
      return !removedFolders.some((folder) => treePath.startsWith(folder));
    });
  }

  async #fetchWindow(
    path: string,
    target: number,
    signal: AbortSignal,
    report = true,
  ): Promise<WindowResult> {
    const pageSize = this.#options.pageSize;
    const folderId =
      this.#linkView(path) === undefined ? entryIdentity(this.#folders.get(path)).id : undefined;
    const startedAt = this.#listingVersion;
    for (let restart = 0; restart <= MAX_STALE_RESTARTS; restart += 1) {
      const entries: FileEntry[] = [];
      const cursors: (string | null)[] = [];
      const pageCounts: number[] = [];
      let cursor: string | undefined;
      let last: DirectoryPage | undefined;
      let stale = false;
      do {
        if (signal.aborted) return { kind: 'failed' };
        this.#requests += 1;
        const remaining = Math.max(target - entries.length, 1);
        const result = await this.#options.source.listPage({
          path,
          folderId,
          sort: this.#sort,
          limit: Math.min(MAX_REFRESH_PAGE_SIZE, Math.max(pageSize, remaining)),
          signal,
          messages: this.#messages,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (signal.aborted) return { kind: 'failed' };
        if (result.kind === 'stale') {
          stale = true;
          break;
        }
        if (result.kind === 'missing') return { kind: 'missing' };
        if (!report && result.kind !== 'page') return { kind: 'failed' };
        if (result.kind === 'unsupported') {
          this.#update({ error: this.#messages.fallbackErrorTitle });
          return { kind: 'failed' };
        }
        if (result.kind === 'network-error') {
          this.#reportConnectivityFailure();
          this.#logFailure(path, 'fetch failed', result.cause);
          return { kind: 'failed' };
        }
        if (result.kind === 'http-error') {
          this.#reportServerReachableError(result.title);
          if (path === '') this.#update({ truncatedShownCount: null });
          this.#logFailure(path, 'http error', result.cause ?? result.title);
          return { kind: 'failed' };
        }
        last = result.page;
        entries.push(...result.page.entries);
        cursors.push(result.page.nextCursor);
        pageCounts.push(result.page.entries.length);
        cursor = result.page.nextCursor ?? undefined;
      } while (cursor !== undefined && entries.length < target);
      if (!stale && last !== undefined)
        return { kind: 'window', folderId, startedAt, entries, cursors, pageCounts, page: last };
    }
    if (report) this.#update({ error: this.#messages.fallbackErrorTitle });
    return { kind: 'failed' };
  }

  #applyMissing(path: string): void {
    const missingId = entryIdentity(this.#folders.get(path)).id;
    this.#dropDirectoryMeta(path);
    this.#commit(
      pruneDirectoryContents(this.#snapshot.entries as FileEntry[], treeDirectory(path), {
        includeSelf: true,
      }),
    );
    this.#publishPaging();
    if (missingId === undefined) return;
    const active = this.#active;
    void this.reread(parentDirectory(path)).then(() => {
      if (!active || active !== this.#active || !this.#isVisible(path)) return;
      const replacement = this.#folders.get(path);
      if (
        replacement &&
        entryIdentity(replacement).id !== missingId &&
        !knownToHaveNoChildren(replacement)
      )
        this.#requestDirectory(path);
    });
  }

  async #loadWindow(path: string, kind: 'first' | 'refresh'): Promise<void> {
    for (let pass = kind; ; pass = 'refresh') {
      const existing = this.#inflight.get(path);
      if (existing !== undefined) {
        if (existing.kind !== 'more') {
          if (pass === 'refresh') existing.rerun = true;
          return;
        }
        existing.controller.abort();
      }
      const prefetched = pass === 'first' ? this.#takePrefetch(path) : undefined;
      const controller = prefetched?.controller ?? new AbortController();
      const request: InflightRequest = { kind: pass, controller, rerun: false };
      this.#inflight.set(path, request);
      const windowPass = ++this.#windowPasses;
      this.#publishLoading();
      const previous = this.#directory(path);
      const target =
        pass === 'refresh' && previous !== undefined
          ? Math.max(previous.loaded, this.#options.pageSize)
          : this.#options.pageSize;
      const requestedSortKey = directorySortSpecKey(this.#sort);
      let stamp = stampFetch();
      let result: WindowResult;
      try {
        const adopted = await prefetched?.result;
        if (prefetched !== undefined && adopted !== undefined && adopted.kind !== 'failed') {
          result = adopted;
          stamp = prefetched.stamp;
        } else {
          result = await this.#fetchWindow(path, target, controller.signal);
        }
      } catch (cause) {
        if (this.#inflight.get(path) === request) this.#inflight.delete(path);
        this.#publishLoading();
        if (controller.signal.aborted) return;
        this.#reportConnectivityFailure();
        this.#logFailure(path, 'fetch failed', cause);
        return;
      }
      if (this.#inflight.get(path) !== request) return;
      this.#inflight.delete(path);
      this.#publishLoading();
      if (!this.#active || controller.signal.aborted) return;
      const probeMismatch =
        request.probedRevision !== undefined &&
        result.kind === 'window' &&
        result.page.revision !== request.probedRevision;
      const sortChanged = requestedSortKey !== directorySortSpecKey(this.#sort);
      if (result.kind === 'missing' && request.confirmedFolders?.has(treeDirectory(path))) continue;
      if ((request.rerun || probeMismatch || sortChanged) && result.kind !== 'missing') continue;
      if (
        result.kind === 'window' &&
        this.#conflictsWithNewerLocation(path, result.entries, result.startedAt)
      )
        continue;
      const confirmedByProbe = request.probedRevision !== undefined && result.kind === 'window';
      this.#applyWindow(
        path,
        result,
        confirmedByProbe ? (request.probedStamp ?? stamp) : stamp,
        request.confirmedFolders,
      );
      if (result.kind !== 'failed') this.#settleRereads(path, windowPass);
      if (omitsConfirmedChildFolder(path, result, request.confirmedFolders)) {
        this.#rereads.add({ path, after: windowPass, settle: () => undefined });
        continue;
      }
      return;
    }
  }

  #applyWindow(
    path: string,
    result: WindowResult,
    stamp: FetchStamp,
    confirmedFolders: ReadonlySet<string> | undefined,
  ): void {
    if (result.kind === 'failed') {
      const meta = this.#directory(path);
      meta?.freshness.invalidate();
      if (path === '') this.#update({ loading: false });
      return;
    }
    if (result.kind === 'missing') {
      this.#applyMissing(path);
      return;
    }
    const complete = result.cursors.at(-1) === null;
    this.#confirmNewlyListedFolders(result.entries);
    this.#replaceSavedDirectory(path);
    const newlyNonemptyFolders: string[] = [];
    for (const entry of result.entries) {
      if (!isFolderEntry(entry) || entry.hasChildren !== true) continue;
      const treePath = fileEntryToTreePath(entry);
      if (!this.#expanded.has(treePath)) continue;
      if (knownToHaveNoChildren(this.#folders.get(entry.path))) {
        newlyNonemptyFolders.push(folderPathOfTreeDirectory(treePath));
      }
    }
    let next = this.#snapshot.entries as FileEntry[];
    if (this.#isPinned(path)) next = ensureFolderEntries(next, [path]);
    this.#directories.set(this.#directoryKey(path), {
      path,
      cursorFolderId: result.folderId,
      listedAt: ++this.#listingVersion,
      sortKey: directorySortSpecKey(this.#sort),
      revision: result.page.revision,
      cursors: result.cursors,
      pageCounts: result.pageCounts,
      loaded: result.entries.length,
      lastUsedAt: this.#now(),
      stale: false,
      freshness: createFreshness(BRAIN_CHANGES, stamp),
    });
    const keptChildFolders = complete ? [] : this.#keptChildFolders(path, result.entries);
    const children =
      result.cursors.length > 1 ? namePagedDocuments(path, result.entries) : result.entries;
    next = spliceDirectoryWindow(next, treeDirectory(path), children, {
      complete,
      confirmedFolders,
      keepChildFolder: this.#keepChildFolder,
      recentAdds: this.#optimisticAdds,
      now: this.#now(),
    });
    this.#commit(next);
    this.#pruneOrphanedDirectories();
    this.#noteConnectivityRecovered();
    this.#update({
      error: null,
      ...(result.page.truncatedShownCount !== undefined
        ? { truncatedShownCount: result.page.truncatedShownCount }
        : path === ''
          ? { truncatedShownCount: null }
          : {}),
      ...(path === '' ? { loading: false } : {}),
    });
    this.#publishPaging();
    this.#evictToBudget(path);
    this.#continueThroughHiddenEntries(path);
    if (keptChildFolders.length > 0) void this.#probeKeptChildFolders(keptChildFolders);
    this.#scheduleSavedEntriesWrite();
    for (const child of newlyNonemptyFolders) {
      if (
        this.#active &&
        this.#isVisible(child) &&
        !this.#directories.has(this.#directoryKey(child)) &&
        !this.#inflight.has(child)
      ) {
        void this.#loadWindow(child, 'first');
      }
    }
    if (this.#isVisible(path)) this.#prefetchChildFolders(path);
  }

  #publishLoading(): void {
    const loading = new Set<string>();
    for (const [path, request] of this.#inflight)
      if (
        path !== '' &&
        request.kind !== 'more' &&
        !this.#directories.has(this.#directoryKey(path)) &&
        !this.#savedDirectories.has(treeDirectory(path))
      )
        loading.add(treeDirectory(path));
    const previous = this.#snapshot.loadingDirectories;
    if (previous.size === loading.size && [...loading].every((path) => previous.has(path))) return;
    this.#update({ loadingDirectories: loading });
  }

  #mayPrefetch(path: string): boolean {
    const failedAt = this.#prefetchFailedAt.get(path);
    return (
      path !== '' &&
      !this.#directories.has(this.#directoryKey(path)) &&
      !this.#inflight.has(path) &&
      !this.#prefetched.has(this.#directoryKey(path)) &&
      (failedAt === undefined || this.#now() - failedAt >= PREFETCH_RETRY_AFTER_MS)
    );
  }

  #prefetchChildFolders(path: string): void {
    const lookahead = this.#options.folderLookahead ?? 0;
    if (lookahead <= 0) return;
    const prefix = treeDirectory(path);
    const candidates = this.#snapshot.entries
      .filter(
        (entry) =>
          isFolderEntry(entry) &&
          !entry.localOnly &&
          !knownToHaveNoChildren(entry) &&
          isDirectChild(prefix, fileEntryToTreePath(entry)),
      )
      .sort((left, right) => compareFileEntries(left, right, this.#sort));
    let queued = 0;
    for (const entry of candidates) {
      if (queued >= lookahead) break;
      const childPath = folderPathOfTreeDirectory(fileEntryToTreePath(entry));
      if (!this.#mayPrefetch(childPath)) continue;
      this.#prefetchQueue.add(childPath);
      queued += 1;
    }
    this.#drainPrefetches();
  }

  #drainPrefetches(): void {
    if (this.#inOutage || this.#snapshot.reconnecting) return;
    for (const path of this.#prefetchQueue) {
      if (this.#prefetchesRunning >= MAX_CONCURRENT_PREFETCHES) return;
      this.#prefetchQueue.delete(path);
      if (this.#mayPrefetch(path)) this.#startPrefetch(path);
    }
  }

  #startPrefetch(path: string): void {
    while (this.#prefetched.size >= MAX_PREFETCHED_DIRECTORIES) {
      const oldest = this.#prefetched.values().next().value?.path;
      if (oldest === undefined) break;
      this.#discardPrefetch(oldest);
    }
    const controller = new AbortController();
    this.#prefetchesRunning += 1;
    const result = this.#fetchWindow(path, this.#options.pageSize, controller.signal, false)
      .catch((): WindowResult => ({ kind: 'failed' }))
      .then((window): PrefetchResult => {
        this.#prefetchesRunning -= 1;
        const result: PrefetchResult = window.kind === 'window' ? window : { kind: 'failed' };
        if (result.kind === 'window') this.#prefetchFailedAt.delete(path);
        else if (this.#prefetched.get(this.#directoryKey(path))?.controller === controller) {
          this.#prefetched.delete(this.#directoryKey(path));
          if (!controller.signal.aborted) this.#prefetchFailedAt.set(path, this.#now());
        }
        if (this.#active) this.#drainPrefetches();
        return result;
      });
    this.#prefetched.set(this.#directoryKey(path), {
      path,
      stamp: stampFetch(),
      controller,
      result,
    });
  }

  #takePrefetch(path: string): PrefetchedWindow | undefined {
    this.#prefetchQueue.delete(path);
    const prefetched = this.#prefetched.get(this.#directoryKey(path));
    if (prefetched !== undefined) this.#prefetched.delete(this.#directoryKey(path));
    return prefetched;
  }

  #discardPrefetch(path: string): void {
    this.#prefetchQueue.delete(path);
    const prefetched = this.#prefetched.get(this.#directoryKey(path));
    if (prefetched === undefined) return;
    this.#prefetched.delete(this.#directoryKey(path));
    prefetched.controller.abort();
  }

  #discardPrefetches(): void {
    this.#prefetchQueue.clear();
    this.#prefetchFailedAt.clear();
    for (const path of this.#prefetched.values().map((entry) => entry.path))
      this.#discardPrefetch(path);
  }

  #keptChildFolders(path: string, windowEntries: readonly FileEntry[]): string[] {
    const prefix = treeDirectory(path);
    const listed = new Set(windowEntries.map((entry) => fileEntryToTreePath(entry)));
    const kept: string[] = [];
    for (const entry of this.#snapshot.entries) {
      if (!isFolderEntry(entry)) continue;
      const treePath = fileEntryToTreePath(entry);
      if (!isDirectChild(prefix, treePath) || listed.has(treePath)) continue;
      const childPath = folderPathOfTreeDirectory(treePath);
      if (this.#directories.has(this.#directoryKey(childPath))) kept.push(childPath);
    }
    return kept;
  }

  async #probeKeptChildFolders(paths: readonly string[]): Promise<void> {
    const active = this.#active;
    if (!active) return;
    const removalGeneration = this.#removalGeneration;
    this.#requests += 1;
    const result = await this.#options.source
      .readRevisions(paths, active.revisions.signal)
      .catch(() => undefined);
    if (active.revisions.signal.aborted) return;
    if (removalGeneration !== this.#removalGeneration) {
      const retained = paths.filter((path) => this.#directories.has(this.#directoryKey(path)));
      if (retained.length > 0) void this.#probeKeptChildFolders(retained);
      return;
    }
    if (result?.kind !== 'revisions') return;
    let entries = this.#snapshot.entries as FileEntry[];
    for (const path of paths) {
      if (!result.revisions.has(path) || result.revisions.get(path) !== null) continue;
      this.#dropDirectoryMeta(path);
      entries = pruneDirectoryContents(entries, treeDirectory(path), { includeSelf: true });
    }
    if (entries === this.#snapshot.entries) return;
    this.#commit(entries);
    this.#publishPaging();
  }

  async #loadNextPage(path: string): Promise<void> {
    const meta = this.#directory(path);
    const cursor = meta?.cursors.at(-1);
    if (meta === undefined || !cursor || this.#inflight.has(path)) return;
    const controller = new AbortController();
    const request: InflightRequest = { kind: 'more', controller, rerun: false };
    this.#inflight.set(path, request);
    this.#requests += 1;
    const startedAt = this.#listingVersion;
    const result = await this.#options.source
      .listPage({
        path,
        folderId: meta.cursorFolderId,
        sort: this.#sort,
        cursor,
        limit: this.#options.pageSize,
        signal: controller.signal,
        messages: this.#messages,
      })
      .catch((cause: unknown) => ({ kind: 'network-error' as const, cause }));
    if (this.#inflight.get(path) !== request) return;
    this.#inflight.delete(path);
    if (!this.#active || controller.signal.aborted) return;
    if (
      result.kind === 'stale' ||
      (result.kind === 'page' &&
        this.#conflictsWithNewerLocation(path, result.page.entries, startedAt)) ||
      (result.kind === 'missing' && request.confirmedFolders?.has(treeDirectory(path)))
    ) {
      void this.#loadWindow(path, 'refresh');
      return;
    }
    if (result.kind === 'missing') {
      this.#applyMissing(path);
      return;
    }
    if (result.kind === 'network-error') {
      this.#reportConnectivityFailure();
      this.#logFailure(path, 'fetch failed', result.cause);
      return;
    }
    if (result.kind === 'http-error' || result.kind === 'unsupported') {
      this.#reportServerReachableError(
        result.kind === 'http-error' ? result.title : this.#messages.fallbackErrorTitle,
      );
      return;
    }
    meta.listedAt = ++this.#listingVersion;
    meta.cursors = [...meta.cursors, result.page.nextCursor];
    meta.pageCounts = [...meta.pageCounts, result.page.entries.length];
    meta.loaded += result.page.entries.length;
    meta.revision = result.page.revision;
    meta.lastUsedAt = this.#now();
    this.#confirmNewlyListedFolders(result.page.entries);
    const entries = upsertDirectoryEntries(this.#snapshot.entries, result.page.entries);
    this.#commit(namePagedDocuments(path, entries));
    this.#noteConnectivityRecovered();
    this.#publishPaging();
    this.#evictToBudget(path);
    this.#continueThroughHiddenEntries(path);
  }

  async #crawlForSearch(): Promise<void> {
    if (this.#searchCrawling) return;
    this.#searchCrawling = true;
    const crawling = new Set<string>();
    const nextFolder = () =>
      this.#searchMayLoad()
        ? this.#incompleteDirectories().find(
            (path) => !crawling.has(path) && !this.#inflight.has(path),
          )
        : undefined;
    const crawl = async () => {
      for (let path = nextFolder(); path !== undefined; path = nextFolder()) {
        crawling.add(path);
        await this.#loadWholeDirectory(path);
        crawling.delete(path);
      }
    };
    while (this.#searchMayLoad()) {
      if (this.#incompleteDirectories().length === 0) break;
      if (nextFolder() === undefined) await this.#nextSnapshot();
      else await Promise.all(Array.from({ length: SEARCH_CRAWL_CONCURRENCY }, crawl));
    }
    this.#searchCrawling = false;
    if (!this.#searchActive) return;
    const everyFolderRead = this.#incompleteDirectories({ withUnreadable: true }).length === 0;
    this.#update({ searchCoverage: everyFolderRead ? 'complete' : 'partial' });
  }

  #overSearchBudget(): boolean {
    return this.#snapshot.entries.length >= this.#options.retainedEntryBudget;
  }

  #searchMayLoad(): boolean {
    return this.#searchActive && this.#active !== null && !this.#overSearchBudget();
  }

  #incompleteDirectories({ withUnreadable = false } = {}): string[] {
    const folders = this.#snapshot.entries
      .filter((entry) => isFolderEntry(entry) && !entry.localOnly && !knownToHaveNoChildren(entry))
      .map((entry) => folderPathOfTreeDirectory(fileEntryToTreePath(entry)));
    return ['', ...folders].filter((path) => {
      if (!withUnreadable && this.#searchUnreadable.has(path)) return false;
      const meta = this.#directory(path);
      return meta === undefined || Boolean(meta.cursors.at(-1));
    });
  }

  async #loadWholeDirectory(path: string): Promise<void> {
    const searchGeneration = this.#searchGeneration;
    while (this.#searchMayLoad()) {
      if (this.#inflight.has(path)) return;
      const meta = this.#directory(path);
      if (meta !== undefined && !meta.cursors.at(-1)) return;
      const loaded = meta?.loaded;
      if (meta === undefined) await this.#loadWindow(path, 'first');
      else await this.#loadNextPage(path);
      if (this.#inflight.has(path)) return;
      if (this.#directory(path)?.loaded === loaded) {
        if (searchGeneration === this.#searchGeneration) this.#searchUnreadable.add(path);
        return;
      }
    }
  }

  #nextSnapshot(): Promise<void> {
    return new Promise((resolve) => {
      const unsubscribe = this.subscribe(() => {
        unsubscribe();
        resolve();
      });
    });
  }

  #continueThroughHiddenEntries(path: string): void {
    const meta = this.#directory(path);
    if (meta === undefined || !meta.cursors.at(-1) || !this.#isVisible(path)) {
      this.#emptyVisibleAutoPages.delete(path);
      return;
    }
    const visible = filterVisibleEntries(this.#snapshot.entries as FileEntry[], this.#visibility);
    if (directChildCount(visible, path) > 0) {
      this.#emptyVisibleAutoPages.delete(path);
      return;
    }
    const attempts = this.#emptyVisibleAutoPages.get(path) ?? 0;
    if (attempts >= MAX_EMPTY_VISIBLE_AUTO_PAGES) return;
    this.#emptyVisibleAutoPages.set(path, attempts + 1);
    void this.#loadNextPage(path);
  }

  #requestDirectory(path: string): void {
    const meta = this.#directory(path);
    if (meta === undefined) {
      void this.#loadWindow(path, 'first');
      return;
    }
    meta.lastUsedAt = this.#now();
    if (!meta.stale && meta.sortKey === directorySortSpecKey(this.#sort)) return;
    void this.#loadWindow(path, 'refresh');
  }

  #markMayHaveChildren(paths: readonly string[]): void {
    const targets = new Set(paths.filter((path) => path !== '').map(treeDirectory));
    if (targets.size === 0) return;
    let changed = false;
    const next = this.#snapshot.entries.map((entry) => {
      if (!isFolderEntry(entry) || entry.hasChildren !== false) return entry;
      if (!targets.has(fileEntryToTreePath(entry))) return entry;
      changed = true;
      return { ...entry, hasChildren: true };
    });
    if (changed) this.#commit(next);
  }

  #invalidate(paths: readonly string[]): void {
    for (const path of paths) {
      const meta = this.#directory(path);
      if (meta === undefined) {
        const inflight = this.#inflight.get(path);
        if (inflight !== undefined && inflight.kind !== 'more') inflight.rerun = true;
        continue;
      }
      if (this.#isVisible(path)) void this.#loadWindow(path, 'refresh');
      else meta.stale = true;
    }
  }

  #resort(sortKey: string): void {
    for (const meta of this.#directories.values()) {
      if (meta.cursors.at(-1) === null) {
        meta.sortKey = sortKey;
        continue;
      }
      this.#inflight.get(meta.path)?.controller.abort();
      this.#inflight.delete(meta.path);
      if (this.#isVisible(meta.path)) void this.#loadWindow(meta.path, 'refresh');
      else meta.stale = true;
    }
    this.#publishLoading();
  }
}
