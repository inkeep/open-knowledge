import { isResolvedAssetHref } from './extensions/link-resolution';
import {
  isAuthoritativeListing,
  type ListingAuthority,
  listedFileTargets,
} from './listed-file-targets';
import type { TrackedFileListing } from './wiki-embed-target';

export type WikiEmbedFileTargetState = 'awaiting-listing' | 'missing';

export function wikiEmbedFileTargetState(
  componentName: unknown,
  props: Record<string, unknown>,
  effectiveSrc: unknown,
  listing: (TrackedFileListing & ListingAuthority) | null,
): WikiEmbedFileTargetState | undefined {
  if (componentName !== 'WikiEmbedFile' || typeof props.target !== 'string' || listing === null)
    return undefined;
  if (listing.loading === true) return 'awaiting-listing';
  if (!isAuthoritativeListing(listing)) return undefined;
  const filePaths = listedFileTargets(listing);
  if (listing.assetPaths === undefined && filePaths === undefined) return undefined;
  const listed =
    typeof effectiveSrc === 'string' &&
    isResolvedAssetHref(effectiveSrc, '', listing.assetPaths, filePaths, { literal: true });
  return listed ? undefined : 'missing';
}
