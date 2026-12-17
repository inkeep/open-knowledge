import { describe, expect, test } from 'vitest';
import { listedDocExt } from '@/components/document-editor-kind';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import type { PageListCacheSnapshot } from '@/editor/page-list-cache';
import { isOpenPage, openFileAttachment, openFilePath, withOpenFile } from './open-file-attachment';

const listing: PageListCacheSnapshot = {
  pages: new Set(['notes/index.md', 'notes/guide.mdx', 'config/settings.json', 'Dockerfile']),
  folderPaths: new Set(),
  pagesBySlug: new Map(),
  pageExtensions: new Map([
    ['notes/index.md', '.md'],
    ['notes/guide.mdx', '.mdx'],
  ]),
  filePaths: new Set(['config/settings.json', 'Dockerfile']),
};

function doc(documentPath: string): ResolvedNavigationTarget {
  return { kind: 'doc', target: documentPath, documentPath };
}

function attach(target: ResolvedNavigationTarget | null) {
  const documentPath = openFilePath(target);
  return openFileAttachment(
    target,
    documentPath === null ? undefined : listedDocExt(listing, documentPath),
  );
}

describe('openFileAttachment', () => {
  test('an open page is attached by its brain path', () => {
    expect(attach(doc('notes/index.md'))).toEqual({
      kind: 'project-file',
      path: 'notes/index.md',
      name: 'index',
      open: true,
    });
  });

  test('an open .mdx page keeps its .mdx extension', () => {
    expect(attach(doc('notes/guide.mdx'))).toEqual({
      kind: 'project-file',
      path: 'notes/guide.mdx',
      name: 'guide',
      open: true,
    });
  });

  test.each(['config/settings.json', 'Dockerfile'])(
    'an open text document %s is attached by its own file name',
    (documentPath) => {
      expect(attach(doc(documentPath))).toEqual({
        kind: 'project-file',
        path: documentPath,
        name: documentPath.slice(documentPath.lastIndexOf('/') + 1),
        open: true,
      });
    },
  );

  test('a document the page list has not named yet attaches nothing', () => {
    expect(openFileAttachment(doc('notes/guide.mdx'), undefined)).toBeNull();
  });

  test('an open upload is attached by its path, extension kept', () => {
    expect(
      attach({
        kind: 'asset',
        target: 'assets/diagram.png',
        assetPath: 'assets/diagram.png',
        mediaKind: 'image',
      }),
    ).toEqual({
      kind: 'project-file',
      path: 'assets/diagram.png',
      name: 'diagram.png',
      open: true,
    });
  });

  test('views that are not a file in the brain attach nothing', () => {
    expect(attach(null)).toBeNull();
    expect(attach({ kind: 'missing', target: 'ghost' })).toBeNull();
    expect(attach({ kind: 'folder', target: 'notes/', folderPath: 'notes' })).toBeNull();
    expect(attach({ kind: 'skills', target: '#/__skills__' })).toBeNull();
  });
});

describe('isOpenPage', () => {
  test.each([
    ['notes/index.md', true],
    ['notes/guide.mdx', true],
    ['src/app.ts', false],
    ['media/clip.mp4', false],
    ['assets/diagram.png', false],
  ])('%s is a page: %s', (path, page) => {
    expect(isOpenPage({ kind: 'project-file', path, name: path, open: true })).toBe(page);
  });
});

describe('withOpenFile', () => {
  const open = { kind: 'project-file', path: 'notes/index.md', name: 'index', open: true } as const;

  test('a mention of the open page is sent once, as the open page', () => {
    expect(
      withOpenFile(
        [
          { kind: 'project-file', path: 'notes/index.md', name: 'index' },
          { kind: 'project-file', path: 'plans/roadmap.md', name: 'roadmap' },
        ],
        open,
      ),
    ).toEqual([open, { kind: 'project-file', path: 'plans/roadmap.md', name: 'roadmap' }]);
  });
});
