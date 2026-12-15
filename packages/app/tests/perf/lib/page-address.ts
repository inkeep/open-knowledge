import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { pageExtensionOf } from '../../../src/lib/listed-entry.ts';

export function pageHash(path: string): `#/${string}` {
  return documentLinkHash(storedDocumentPath(path));
}

export function pageNameOf(path: string): string {
  return path.slice(0, path.length - pageExtensionOf(path).length);
}
