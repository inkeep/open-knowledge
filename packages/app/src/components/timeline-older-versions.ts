import { appendedOlderPage } from '@/components/history-pages';
import type { VersionListing } from '@/lib/document-versions-client';

export function timelineHistory(
  newest: VersionListing,
  loaded: VersionListing | null,
): VersionListing {
  const oldestOnFirstPage = newest.entries.at(-1);
  if (loaded === null || newest.nextCursor === null || oldestOnFirstPage === undefined)
    return newest;
  const boundary = loaded.entries.findIndex((entry) => entry.version === oldestOnFirstPage.version);
  if (boundary === -1) return newest;
  return {
    entries: [...newest.entries, ...loaded.entries.slice(boundary + 1)],
    nextCursor: loaded.nextCursor,
  };
}

export function withOlderPage(shown: VersionListing, page: VersionListing): VersionListing {
  return {
    entries: appendedOlderPage(shown.entries, page.entries, (entry) => entry.version),
    nextCursor: page.nextCursor,
  };
}
