import {
  CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX,
  type CloudAssetWriteListedAsset,
  isCloudAssetWritePath,
  listedCloudAssets,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { FileEntry } from '@/components/file-tree-utils';
import { lastDocumentListing } from '@/lib/documents-fetch';

type ShownEntries = () => readonly FileEntry[];

const shownListings = new Set<ShownEntries>();

export function showListedEntries(read: ShownEntries): () => void {
  shownListings.add(read);
  return () => {
    shownListings.delete(read);
  };
}

export function listedAssetsForWrite(): CloudAssetWriteListedAsset[] {
  const listed = new Map<string, CloudAssetWriteListedAsset>();
  for (const listedAsset of listedCloudAssets(lastDocumentListing()))
    listed.set(listedAsset.path, listedAsset);
  for (const read of shownListings) {
    for (const entry of read()) {
      if (entry.kind !== 'asset' || !isCloudAssetWritePath(entry.path)) continue;
      if (entry.uploadState !== undefined || !listed.has(entry.path))
        listed.set(entry.path, { path: entry.path });
    }
  }
  return [...listed.values()].slice(0, CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX);
}
