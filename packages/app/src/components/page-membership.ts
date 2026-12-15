import { isManagedArtifactDocName } from '@inkeep/openknowledge-core/constants/cc1';
import { isListedTextDocument } from '@/components/document-editor-kind';

export function isKnownPageDocName(pages: ReadonlySet<string>, docName: string): boolean {
  return pages.has(docName) || isManagedArtifactDocName(docName);
}

export function isKnownPageOrTextDocName(
  listing: {
    readonly pages: ReadonlySet<string>;
    readonly filePaths: ReadonlySet<string>;
    readonly assetPaths: ReadonlySet<string>;
  },
  docName: string,
): boolean {
  return isKnownPageDocName(listing.pages, docName) || isListedTextDocument(listing, docName);
}
