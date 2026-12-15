import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { filterVisibleEntries } from '@/components/file-tree-utils';
import type { PageListCacheSnapshot } from '@/editor/page-list-cache';

type CountedEntry = Pick<DocumentListEntry, 'kind'> & { docName?: string; path?: string };

export function countVisibleEntries(documents: readonly CountedEntry[]): number {
  return filterVisibleEntries(documents).filter(
    (entry) => entry.kind === 'document' || entry.kind === 'folder',
  ).length;
}

export function countListedEntries(
  listing: Pick<PageListCacheSnapshot, 'pages' | 'folderPaths'>,
): number {
  return countVisibleEntries([
    ...Array.from(listing.pages, (docName) => ({ kind: 'document' as const, docName })),
    ...Array.from(listing.folderPaths, (path) => ({ kind: 'folder' as const, path })),
  ]);
}
