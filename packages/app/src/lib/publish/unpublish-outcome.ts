import type { SitePage } from './site-api';

export function unpublishOutcomeOf(
  page: Pick<SitePage, 'status' | 'liveSnapshotId'> | null | undefined,
): 'unpublished' | 'still-live' | 'unknown' {
  switch (page?.status) {
    case 'published':
      return 'still-live';
    case 'publishing':
    case 'failed':
      return page.liveSnapshotId === null ? 'unpublished' : 'still-live';
    case 'unpublished':
    case 'taken_down':
      return 'unpublished';
    default:
      return 'unknown';
  }
}
