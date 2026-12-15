import { useState } from 'react';
import type { DocumentIndex } from '@/editor/document-index';

export interface LinkedFileListing {
  readonly documentIndex: DocumentIndex;
  readonly assetPaths?: ReadonlySet<string>;
}

export function linkedFilePath(docName: string, listing: LinkedFileListing): string | undefined {
  const listed = listing.documentIndex.pathOf(docName);
  if (listed !== undefined) return listed;
  return listing.assetPaths?.has(docName) ? docName : undefined;
}

export function useLinkedFilePath(docName: string, listing: LinkedFileListing): string | undefined {
  const listed = listing.documentIndex.pathOf(docName);
  const [lastListed, setLastListed] = useState<{ docName: string; path: string } | null>(null);
  if (listed !== undefined && (lastListed?.docName !== docName || lastListed.path !== listed)) {
    setLastListed({ docName, path: listed });
  }
  if (listed === undefined && lastListed?.docName === docName) return lastListed.path;
  return linkedFilePath(docName, listing);
}
