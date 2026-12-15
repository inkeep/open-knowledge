import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import type { FolderNode } from './storage/providers.ts';
import {
  type StoredFileToDocumentDeps,
  swapStoredFileForDocument,
} from './stored-file-to-document.ts';

const ATTRIBUTION = { actor: 'migration', session: 'migration-test' };

function storedFile(path: string, byteLength: number): StoredFileToDocumentDeps {
  const graph: FolderNode[] = [
    {
      path: '',
      childFolders: [],
      docs: [],
      assets: [
        {
          path,
          ext: path.slice(path.lastIndexOf('.') + 1),
          byteLength,
          updatedAt: 0,
          contentModifiedAt: 0,
          assetId: 'asset-1',
          sha256: 'a'.repeat(64),
          etag: 'etag-1',
          storedLeaf: 'leaf-1',
        },
      ],
    },
  ];
  return {
    registry: {
      folderGraph: () => graph,
      resolvePath: () => ({ ok: false, reason: 'not-found' }),
      pathForId: () => undefined,
    } as StoredFileToDocumentDeps['registry'],
    assetStore: { get: async () => ({ ok: false, reason: 'not-found' }) },
    swap: async () => {
      throw new Error('a refused swap reached the catalog');
    },
  };
}

describe('swapping a stored file for a document', () => {
  test('a stored text file listed over the document limit is refused as too large without reading its bytes', async () => {
    const swapped = await swapStoredFileForDocument(
      storedFile('fixtures.json', DOCUMENT_OPEN_BYTE_LIMIT + 1),
      { path: storedDocumentPath('fixtures.json'), attribution: ATTRIBUTION },
    );

    expect(swapped).toEqual({ ok: false, reason: 'too-large' });
  });

  test('a stored file whose name is not a text document name is refused as ineligible without reading its bytes', async () => {
    const swapped = await swapStoredFileForDocument(storedFile('logo.png', 1024), {
      path: storedDocumentPath('logo.png'),
      attribution: ATTRIBUTION,
    });

    expect(swapped).toEqual({ ok: false, reason: 'ineligible' });
  });
});
