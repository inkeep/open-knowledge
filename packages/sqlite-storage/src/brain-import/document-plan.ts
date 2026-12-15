import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { MAX_DOCUMENT_STATE_BYTES } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import { BrainImportRefusedError } from './format.ts';

export type ImportedDocumentDisposition = 'page' | 'attachment' | 'fresh-page';

export interface ImportedDocumentSize {
  readonly sourceBytes: number;
  readonly stateBytes: number;
}

export function importedDocumentDisposition(
  size: ImportedDocumentSize,
): ImportedDocumentDisposition {
  if (size.sourceBytes > DOCUMENT_OPEN_BYTE_LIMIT) return 'attachment';
  if (size.stateBytes > MAX_DOCUMENT_STATE_BYTES) return 'fresh-page';
  return 'page';
}

export function refuseImportedPageOverLimits(path: string, doc: Y.Doc, source: string): void {
  const size = {
    sourceBytes: documentSourceBytes(source),
    stateBytes: Y.encodeStateAsUpdate(doc).byteLength,
  };
  const disposition = importedDocumentDisposition(size);
  switch (disposition) {
    case 'page':
      return;
    case 'attachment':
      throw new BrainImportRefusedError(
        'document-too-large',
        `${path} has ${size.sourceBytes} bytes of page text, over the ${DOCUMENT_OPEN_BYTE_LIMIT}-byte page limit. Import it as an attachment instead.`,
        { path },
      );
    case 'fresh-page':
      throw new BrainImportRefusedError(
        'document-too-large',
        `${path} has ${size.stateBytes} bytes of encoded history, over the ${MAX_DOCUMENT_STATE_BYTES}-byte document state limit. Import its current text as a new page instead.`,
        { path },
      );
    default:
      assertNeverDisposition(disposition);
  }
}

function assertNeverDisposition(value: never): never {
  throw new Error(`unhandled imported document disposition: ${String(value)}`);
}
