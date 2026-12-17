import { isManagedArtifactRoom } from '@inkeep/openknowledge-core/constants/cc1';
import { isListedTextDocument } from '@/components/document-editor-kind';

export function isKnownPagePath(pages: ReadonlySet<string>, documentPath: string): boolean {
  return pages.has(documentPath) || isManagedArtifactRoom(documentPath);
}

export function isKnownPageOrTextPath(
  listing: {
    readonly pages: ReadonlySet<string>;
    readonly filePaths: ReadonlySet<string>;
    readonly assetPaths: ReadonlySet<string>;
  },
  documentPath: string,
): boolean {
  return (
    isKnownPagePath(listing.pages, documentPath) || isListedTextDocument(listing, documentPath)
  );
}
