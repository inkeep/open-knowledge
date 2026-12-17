import type * as Y from 'yjs';
import { hasMaterializedLocalContent } from '@/editor/provider-pool';
import type { OfflineAvailability } from '@/hooks/use-offline-status';
import { normalizeAssetPath, savedVersionServes } from '@/lib/offline-assets';
import { fileEntryToTreePath } from './file-tree-adapter';
import { type FileEntry, isAssetEntry, isDocumentEntry } from './file-tree-utils';
import type { usePageList } from './PageListContext';

export function loadedPaths(
  entries: ReadonlyArray<{
    readonly documentPath: string;
    readonly provider: { readonly document: Y.Doc };
  }>,
): Set<string> {
  return new Set(
    entries
      .filter((entry) => hasMaterializedLocalContent(entry.provider.document))
      .map((entry) => entry.documentPath),
  );
}

export function offlineUnavailableTreePaths(
  entries: readonly FileEntry[],
  availability: OfflineAvailability,
  openPaths: ReadonlySet<string>,
  catalog: Pick<
    ReturnType<typeof usePageList>,
    'pageMeta' | 'assetPaths' | 'filePaths' | 'uploadStates' | 'assetVersions'
  >,
): Set<string> {
  const unavailable = new Set<string>();
  let hasAvailable = false;
  for (const entry of entries) {
    if (entry.localOnly) continue;
    if (isDocumentEntry(entry)) {
      if (!availability.docs.has(entry.documentPath) && !openPaths.has(entry.documentPath))
        unavailable.add(fileEntryToTreePath(entry));
      else hasAvailable = true;
    } else if (isAssetEntry(entry) && entry.uploadState === undefined) {
      const saved = availability.files.get(normalizeAssetPath(entry.path));
      if (saved === undefined || !savedVersionServes(saved, catalog.assetVersions.get(entry.path)))
        unavailable.add(fileEntryToTreePath(entry));
      else hasAvailable = true;
    }
  }
  if (hasAvailable || unavailable.size === 0) return unavailable;
  for (const name of [...availability.docs, ...openPaths]) {
    if (catalog.pageMeta.has(name)) return unavailable;
  }
  for (const [path, version] of availability.files) {
    if (
      (catalog.assetPaths.has(path) || catalog.filePaths.has(path)) &&
      !catalog.uploadStates.has(path) &&
      savedVersionServes(version, catalog.assetVersions.get(path))
    )
      return unavailable;
  }
  return new Set();
}

export const OFFLINE_UNAVAILABLE_ROW_ATTR = 'data-ok-offline-unavailable';

export const FILE_TREE_OFFLINE_CSS = `
  [data-type='item'][${OFFLINE_UNAVAILABLE_ROW_ATTR}] [data-item-section='content'] {
    color: var(--muted-foreground);
  }
  [data-type='item'][${OFFLINE_UNAVAILABLE_ROW_ATTR}]:is(:hover, [data-item-context-hover='true']) [data-item-section='content'] {
    color: var(--sidebar-hover-muted-foreground);
  }
  [data-type='item'][${OFFLINE_UNAVAILABLE_ROW_ATTR}][data-item-selected='true'] [data-item-section='content'] {
    color: var(--sidebar-selected-muted-foreground);
  }
`;
