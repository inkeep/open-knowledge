import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { FileEntry } from '@/components/file-tree-utils';
import { documentIndexOf } from '@/editor/document-index';
import { sidebarDragPayloadForTreePath } from './sidebar-drag-payload';

const entries: FileEntry[] = [
  {
    kind: 'document',
    docName: 'notes/Intro',
    size: 123,
    modified: '2026-06-10T00:00:00.000Z',
  },
  {
    kind: 'asset',
    path: 'media/cat.png',
    assetExt: '.png',
    mediaKind: 'image',
    size: 456,
    modified: '2026-06-10T00:00:00.000Z',
  },
  {
    kind: 'folder',
    path: 'notes',
    size: 0,
    modified: '2026-06-10T00:00:00.000Z',
  },
];

const index = documentIndexOf(
  new Map([
    ['notes/Intro', storedDocumentPath('notes/Intro.md')],
    ['beta.md', storedDocumentPath('beta.md.md')],
  ]),
  true,
);

describe('sidebarDragPayloadForTreePath', () => {
  test('carries the listed file path of the document, not the row path', () => {
    const page: FileEntry = {
      kind: 'document',
      docName: 'beta.md',
      docExt: '.md',
      size: 5,
      modified: '2026-06-10T00:00:00.000Z',
    };
    expect(sidebarDragPayloadForTreePath('beta.md', [page], index)).toEqual({
      v: 2,
      kind: 'doc',
      docName: 'beta.md',
      path: 'beta.md.md',
      size: 5,
    });
  });

  test('a document the listing does not name yet has no payload', () => {
    const page: FileEntry = {
      kind: 'document',
      docName: 'notes/New',
      size: 5,
      modified: '2026-06-10T00:00:00.000Z',
    };
    expect(sidebarDragPayloadForTreePath('notes/New.md', [page], index)).toBeNull();
  });

  test('builds document payloads with the entry size', () => {
    expect(sidebarDragPayloadForTreePath('notes/Intro.md', entries, index)).toEqual({
      v: 2,
      kind: 'doc',
      docName: 'notes/Intro',
      path: 'notes/Intro.md',
      size: 123,
    });
  });

  test('falls back to page metadata when the document entry has no size', () => {
    const entriesWithMissingSize: FileEntry[] = [
      {
        kind: 'document',
        docName: 'notes/Intro',
        size: undefined as unknown as number,
        modified: '2026-06-10T00:00:00.000Z',
      },
    ];

    expect(
      sidebarDragPayloadForTreePath(
        'notes/Intro.md',
        entriesWithMissingSize,
        index,
        new Map([['notes/Intro', { size: 789 }]]),
      ),
    ).toEqual({
      v: 2,
      kind: 'doc',
      docName: 'notes/Intro',
      path: 'notes/Intro.md',
      size: 789,
    });
  });

  test('builds folder and asset payloads from selection resolution', () => {
    expect(sidebarDragPayloadForTreePath('notes/', entries, index)).toEqual({
      v: 2,
      kind: 'folder',
      folderPath: 'notes',
    });
    expect(sidebarDragPayloadForTreePath('media/cat.png', entries, index)).toEqual({
      v: 2,
      kind: 'asset',
      assetPath: 'media/cat.png',
      mediaKind: 'image',
    });
  });

  test('a stored text file that opens in an editing session drags as its file', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const storedText: FileEntry = {
      kind: 'asset',
      path: 'src/a.ts',
      assetExt: 'ts',
      mediaKind: 'text',
      size: 10,
      modified: '2026-06-10T00:00:00.000Z',
    };
    expect(sidebarDragPayloadForTreePath('src/a.ts', [storedText], index)).toEqual({
      v: 2,
      kind: 'asset',
      assetPath: 'src/a.ts',
      mediaKind: 'text',
    });
  });

  test('returns null for transient or unknown tree paths', () => {
    expect(sidebarDragPayloadForTreePath('', entries, index)).toBeNull();
    expect(sidebarDragPayloadForTreePath('missing.md', entries, index)).toBeNull();
  });
});
