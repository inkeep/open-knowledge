import { useState } from 'react';
import type { DocumentIndex } from '@/editor/document-index';

export interface LinkedFileListing {
  readonly documentIndex: DocumentIndex;
  readonly assetPaths?: ReadonlySet<string>;
}

export function linkedFilePath(
  documentPath: string,
  listing: LinkedFileListing,
): string | undefined {
  const listed = listing.documentIndex.listedPath(documentPath);
  if (listed !== undefined) return listed;
  return listing.assetPaths?.has(documentPath) ? documentPath : undefined;
}

export function useLinkedFilePath(
  documentPath: string,
  listing: LinkedFileListing,
): string | undefined {
  const listed = listing.documentIndex.listedPath(documentPath);
  const [lastListed, setLastListed] = useState<{ documentPath: string; path: string } | null>(null);
  if (
    listed !== undefined &&
    (lastListed?.documentPath !== documentPath || lastListed.path !== listed)
  ) {
    setLastListed({ documentPath, path: listed });
  }
  if (listed === undefined && lastListed?.documentPath === documentPath) return lastListed.path;
  return linkedFilePath(documentPath, listing);
}
