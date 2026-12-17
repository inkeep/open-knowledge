import { storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import type { CloudAssetStatusEntry } from '@inkeep/openknowledge-core/desktop-bridge';
import type { UploadListingState } from '@inkeep/openknowledge-core/uploads';
import { fileEntryToTreePath } from './file-tree-adapter';
import {
  type FileEntry,
  filterVisibleEntries,
  isAssetEntry,
  synthesizeFileAssetExt,
} from './file-tree-utils';

export interface PendingUploadRows {
  readonly documents: readonly FileEntry[];
  readonly pendingPaths: ReadonlySet<string>;
  readonly daemonPaths: ReadonlyMap<string, string>;
}

interface PendingUploadVisibility {
  readonly showHiddenFiles: boolean;
}

interface PendingRowSources {
  readonly settled?: ReadonlySet<string>;
  readonly dropped?: ReadonlySet<string>;
}

const NO_PENDING_PATHS: ReadonlySet<string> = new Set();
const NO_DAEMON_PATHS: ReadonlyMap<string, string> = new Map();
const LOCAL_COPY_ROW_MARK = String.fromCharCode(0x2060);

export function pendingAssetOperation(entry: CloudAssetStatusEntry | undefined) {
  if (entry?.kind !== 'status') return undefined;
  const { status } = entry;
  return status.kind === 'pending-rename' || status.kind === 'pending-delete' ? status : undefined;
}

export function keepsCloudCopy(entry: CloudAssetStatusEntry | undefined): boolean {
  return (
    entry?.kind === 'status' && entry.status.kind === 'held' && entry.status.cloudCopyKept === true
  );
}

export function daemonUploadStatus(
  rows: PendingUploadRows,
  statuses: ReadonlyMap<string, CloudAssetStatusEntry>,
  treePath: string,
): CloudAssetStatusEntry | undefined {
  const daemonPath = rows.daemonPaths.get(treePath);
  const daemon = daemonPath === undefined ? undefined : statuses.get(daemonPath);
  if (pendingAssetOperation(daemon) !== undefined && !rows.pendingPaths.has(treePath))
    return undefined;
  return daemon;
}

function localCopyTreePath(relPath: string): string {
  const dot = relPath.lastIndexOf('.');
  if (dot <= relPath.lastIndexOf('/') + 1) return `${relPath}${LOCAL_COPY_ROW_MARK}`;
  return `${relPath.slice(0, dot)}${LOCAL_COPY_ROW_MARK}${relPath.slice(dot)}`;
}

function isOwnCloudRow(entry: CloudAssetStatusEntry, listed: FileEntry): boolean {
  if (!isAssetEntry(listed)) return false;
  if (entry.root !== 'staging') return true;
  if (entry.kind === 'created') return entry.reservedPath === entry.relPath;
  return listed.uploadState !== undefined;
}

function pendingAssetEntry(
  relPath: string,
  treePath: string,
  uploadState?: UploadListingState,
): FileEntry {
  const assetExt = synthesizeFileAssetExt(relPath);
  return {
    kind: 'asset',
    path: relPath,
    ...(treePath === relPath ? {} : { treePath }),
    assetExt,
    mediaKind: storedAssetMediaKind({ assetClass: undefined, name: relPath }),
    size: 0,
    modified: '',
    ...(uploadState === undefined ? {} : { uploadState }),
  };
}

export function stillUploadingTreePaths(
  rows: PendingUploadRows,
  statuses: ReadonlyMap<string, CloudAssetStatusEntry>,
  waitingPaths: ReadonlySet<string>,
): ReadonlySet<string> {
  const reserved = new Set<string>();
  for (const entry of statuses.values()) {
    if (entry.kind === 'created') reserved.add(entry.reservedPath);
  }
  const pending = new Set<string>();
  for (const treePath of rows.daemonPaths.keys()) {
    const daemon = daemonUploadStatus(rows, statuses, treePath);
    if (daemon !== undefined && !keepsCloudCopy(daemon)) pending.add(treePath);
  }
  for (const entry of rows.documents) {
    if (!isAssetEntry(entry)) continue;
    if (
      waitingPaths.has(entry.path) ||
      reserved.has(entry.path) ||
      entry.uploadState === 'uploading'
    ) {
      pending.add(fileEntryToTreePath(entry));
    }
  }
  return pending;
}

function withSettledRows(
  listed: readonly FileEntry[],
  settledPaths: ReadonlySet<string>,
  visibility: PendingUploadVisibility,
): readonly FileEntry[] {
  if (settledPaths.size === 0) return listed;
  const listedTreePaths = new Set(listed.map(fileEntryToTreePath));
  const settled = [...settledPaths]
    .filter((path) => !listedTreePaths.has(path))
    .map((path) => pendingAssetEntry(path, path));
  const shown = filterVisibleEntries(settled, visibility);
  return shown.length === 0 ? listed : [...listed, ...shown];
}

export function withPendingUploadRows(
  listedOnly: readonly FileEntry[],
  statuses: ReadonlyMap<string, CloudAssetStatusEntry>,
  waitingPaths: ReadonlySet<string>,
  visibility: PendingUploadVisibility,
  { settled = NO_PENDING_PATHS, dropped = NO_PENDING_PATHS }: PendingRowSources = {},
): PendingUploadRows {
  const listed = withSettledRows(listedOnly, settled, visibility);
  if (statuses.size === 0 && waitingPaths.size === 0 && dropped.size === 0)
    return { documents: listed, pendingPaths: NO_PENDING_PATHS, daemonPaths: NO_DAEMON_PATHS };
  const listedByTreePath = new Map(listed.map((entry) => [fileEntryToTreePath(entry), entry]));
  const listedByComposedPath = new Map(
    listed.map((entry) => [fileEntryToTreePath(entry).normalize('NFC'), entry]),
  );
  const renameSources = new Set<string>();
  const daemonPaths = new Map<string, string>();
  const candidates: FileEntry[] = [];
  const candidateRelPaths = new Map<string, string | null>();
  const addCandidate = (
    relPath: string,
    treePath: string,
    daemonPath: string | null,
    uploadState?: UploadListingState,
  ) => {
    if (listedByTreePath.has(treePath) || candidateRelPaths.has(treePath)) return;
    candidateRelPaths.set(treePath, daemonPath);
    candidates.push(pendingAssetEntry(relPath, treePath, uploadState));
  };
  for (const entry of statuses.values()) {
    if (entry.kind === 'status' && entry.status.kind === 'pending-rename') {
      const from = entry.status.from;
      if (from !== undefined && from !== entry.relPath) renameSources.add(from.normalize('NFC'));
    }
    const listedHere =
      listedByTreePath.get(entry.relPath) ??
      listedByComposedPath.get(entry.relPath.normalize('NFC'));
    if (listedHere !== undefined && isOwnCloudRow(entry, listedHere)) {
      daemonPaths.set(fileEntryToTreePath(listedHere), entry.relPath);
      continue;
    }
    if (entry.kind === 'created' && listedByTreePath.has(entry.reservedPath)) continue;
    const treePath = listedHere === undefined ? entry.relPath : localCopyTreePath(entry.relPath);
    addCandidate(entry.relPath, treePath, entry.relPath);
  }
  for (const path of waitingPaths) addCandidate(path, path, null);
  for (const path of dropped) addCandidate(path, path, null, 'uploading');
  const pending = filterVisibleEntries(candidates, visibility);
  const visibleListed =
    renameSources.size === 0
      ? listed
      : listed.filter(
          (entry) =>
            !isAssetEntry(entry) ||
            entry.localOnly ||
            !renameSources.has(entry.path.normalize('NFC')),
        );
  if (pending.length === 0)
    return { documents: visibleListed, pendingPaths: NO_PENDING_PATHS, daemonPaths };
  const pendingPaths = new Set(pending.map(fileEntryToTreePath));
  for (const treePath of pendingPaths) {
    const daemonPath = candidateRelPaths.get(treePath);
    if (daemonPath !== undefined && daemonPath !== null) daemonPaths.set(treePath, daemonPath);
  }
  return { documents: [...visibleListed, ...pending], pendingPaths, daemonPaths };
}
