import type { DirectorySortSpec } from '@inkeep/openknowledge-core/namespace/order';
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  awaitCloudAnswer,
  cloudConnection,
  OFFLINE_GRACE_MS,
  subscribeCloudConnection,
} from '@/lib/cloud-connection';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { announceSearchOpen } from '@/lib/cloud-search-open';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { showListedEntries } from '@/lib/listed-assets';
import { readOfflineListing, writeOfflineListing } from '@/lib/offline-listing-store';
import { getRelaunchInFlightSnapshot, useRelaunchInFlight } from '@/lib/relaunch-store';
import { subscribeToReturn } from '@/lib/return-refresh';
import {
  FileTreeListingController,
  type FileTreeListingMessages,
  type FileTreeListingStats,
  type FileTreeSearchCoverage,
} from './file-tree-listing-controller';
import {
  createFilesListingSource,
  DIRECTORY_PAGE_SIZE,
  type DirectoryListingSource,
} from './file-tree-listing-source';
import { withLocalOnlyEntries } from './file-tree-local-only-source';
import { type FileEntry, filterVisibleEntries } from './file-tree-utils';

const DEFAULT_RETAINED_ENTRY_BUDGET = 25_000;

const listingConnection = {
  offline: () => !isCloudBrain() || cloudConnection() === 'offline',
  subscribe: subscribeCloudConnection,
  noticeAfterMs: OFFLINE_GRACE_MS,
};
const FILE_TREE_SNAPSHOT_KEY = 'file-tree';
const FILE_TREE_SNAPSHOT_VERSION = 1;
const STORED_PATH = 'docName';

export function savedFileTreeFromRecord(saved: unknown): readonly FileEntry[] | null {
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return null;
  const record = saved as { v?: unknown; entries?: unknown };
  if (record.v !== FILE_TREE_SNAPSHOT_VERSION || !Array.isArray(record.entries)) return null;
  return record.entries.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || !(STORED_PATH in entry)) return entry;
    const { [STORED_PATH]: documentPath, ...rest } = entry;
    return { ...rest, documentPath };
  }) as FileEntry[];
}

const savedFileTreeEntries = {
  read: async (): Promise<readonly FileEntry[] | null> =>
    savedFileTreeFromRecord(await readOfflineListing<unknown>(FILE_TREE_SNAPSHOT_KEY)),
  write: (entries: readonly FileEntry[]): void => {
    const stored = entries.map((entry) => {
      if (entry.kind !== 'document') return entry;
      const { documentPath, ...rest } = entry;
      return { ...rest, [STORED_PATH]: documentPath };
    });
    void writeOfflineListing(FILE_TREE_SNAPSHOT_KEY, {
      v: FILE_TREE_SNAPSHOT_VERSION,
      entries: stored,
    });
  },
};

const CLOUD_FOLDER_LOOKAHEAD = 16;

function localOnlyBridge() {
  if (typeof window === 'undefined' || !isCloudBrain()) return undefined;
  const cloud = window.okDesktop?.cloud;
  return typeof cloud?.listLocalOnly === 'function' ? cloud : undefined;
}

function createHiddenFilesSwitch(initial: boolean) {
  let shown = initial;
  return {
    shown: () => shown,
    set: (next: boolean) => {
      shown = next;
    },
  };
}

function defaultListingSource(showsHiddenFiles: () => boolean): DirectoryListingSource {
  const cloud = createFilesListingSource();
  const local = localOnlyBridge();
  return local === undefined ? cloud : withLocalOnlyEntries(cloud, local, showsHiddenFiles);
}

interface FileTreeListingOptions {
  showHiddenFiles: boolean;
  sort: DirectorySortSpec;
  messages: FileTreeListingMessages;
  source?: DirectoryListingSource;
  retainedEntryBudget?: number;
  pageSize?: number;
  folderLookahead?: number;
}

export interface FileTreeListingHandle {
  documents: FileEntry[];
  setDocuments: Dispatch<SetStateAction<FileEntry[]>>;
  transformDocuments(transform: (current: FileEntry[]) => FileEntry[]): FileEntry[];
  recordOptimisticAdd(entry: FileEntry): void;
  reread(folderPath: string): Promise<void>;
  loading: boolean;
  error: string | null;
  setError: Dispatch<SetStateAction<string | null>>;
  reconnecting: boolean;
  relaunchInFlight: boolean;
  truncatedShownCount: number | null;
  observeExpandedFolderPaths(paths: readonly string[]): void;
  ensureDirectoriesLoaded(folderPaths: readonly string[]): void;
  loadMore(folderTreePath: string): void;
  prefetchFolder(folderTreePath: string): void;
  directoriesWithMore: ReadonlySet<string>;
  loadingDirectories: ReadonlySet<string>;
  setSearchActive(active: boolean): void;
  searchCoverage: FileTreeSearchCoverage;
  stats(): FileTreeListingStats;
}

export function useFileTreeListing({
  showHiddenFiles,
  sort,
  messages,
  source,
  retainedEntryBudget = DEFAULT_RETAINED_ENTRY_BUDGET,
  pageSize = DIRECTORY_PAGE_SIZE,
  folderLookahead = isCloudBrain() ? CLOUD_FOLDER_LOOKAHEAD : 0,
}: FileTreeListingOptions): FileTreeListingHandle {
  const relaunchInFlight = useRelaunchInFlight();
  const [hiddenFiles] = useState(() => createHiddenFilesSwitch(showHiddenFiles));
  const [controller] = useState(
    () =>
      new FileTreeListingController({
        source: source ?? defaultListingSource(hiddenFiles.shown),
        pageSize,
        retainedEntryBudget,
        isRelaunchInFlight: getRelaunchInFlightSnapshot,
        ...(source === undefined ? { savedEntries: savedFileTreeEntries } : {}),
        folderLookahead,
        connection: listingConnection,
      }),
  );
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  useLayoutEffect(() => {
    hiddenFiles.set(showHiddenFiles);
    controller.configure({
      visibility: { showHiddenFiles },
      sort,
      messages,
    });
  });

  useEffect(() => {
    controller.start();
    const unshowEntries = showListedEntries(() => controller.getSnapshot().entries);
    const unsubscribeReturn = subscribeToReturn(() => {
      if (hiddenFiles.shown() && source === undefined && localOnlyBridge() !== undefined)
        void controller.recover();
      else controller.handleResume();
    });
    const unsubscribe = subscribeToDocumentsChanged((channels, scope) => {
      if (channels.includes('files')) controller.handleFilesChanged(scope?.dirs);
    });
    return () => {
      unshowEntries();
      unsubscribeReturn();
      unsubscribe();
      controller.dispose();
    };
  }, [controller, source, hiddenFiles]);

  useEffect(() => {
    controller.observeRelaunch(relaunchInFlight);
  }, [controller, relaunchInFlight]);

  const listedHiddenFiles = useRef(showHiddenFiles);
  useEffect(() => {
    if (listedHiddenFiles.current === showHiddenFiles) return;
    listedHiddenFiles.current = showHiddenFiles;
    if (source === undefined && localOnlyBridge() !== undefined) void controller.recover();
  }, [controller, source, showHiddenFiles]);

  const awaitingListing = isCloudBrain() && (snapshot.loading || snapshot.reconnecting);
  useEffect(() => {
    if (!awaitingListing) return;
    return awaitCloudAnswer('listing');
  }, [awaitingListing]);

  const entries = snapshot.entries as FileEntry[];
  return {
    documents: filterVisibleEntries(entries, {
      showHiddenFiles,
    }),
    setDocuments: (action) =>
      controller.setEntries((current) => {
        const visible = filterVisibleEntries(current, {
          showHiddenFiles,
        });
        const shown = new Set(visible);
        const next = typeof action === 'function' ? action(visible) : action;
        return [...current.filter((entry) => !shown.has(entry)), ...next];
      }),
    transformDocuments: (transform) => {
      let transformed: FileEntry[] = [];
      controller.setEntries((current) => {
        const visible = filterVisibleEntries(current, {
          showHiddenFiles,
        });
        const shown = new Set(visible);
        transformed = transform(visible);
        return [...current.filter((entry) => !shown.has(entry)), ...transformed];
      });
      return transformed;
    },
    recordOptimisticAdd: (entry) => controller.recordOptimisticAdd(entry),
    reread: (folderPath) => controller.reread(folderPath),
    loading: snapshot.loading,
    error: snapshot.error,
    setError: (action) => controller.setError(action),
    reconnecting: snapshot.reconnecting,
    relaunchInFlight,
    truncatedShownCount: snapshot.truncatedShownCount,
    observeExpandedFolderPaths: (paths) => controller.observeExpandedFolderPaths(paths),
    ensureDirectoriesLoaded: (folderPaths) => controller.ensureDirectoriesLoaded(folderPaths),
    loadMore: (folderTreePath) => controller.loadMore(folderTreePath),
    prefetchFolder: (folderTreePath) => controller.prefetchFolder(folderTreePath),
    directoriesWithMore: snapshot.directoriesWithMore,
    loadingDirectories: snapshot.loadingDirectories,
    setSearchActive: (active) => {
      if (active && !controller.searchActive) announceSearchOpen('files');
      controller.setSearchActive(active);
    },
    searchCoverage: snapshot.searchCoverage,
    stats: () => controller.stats(),
  };
}
