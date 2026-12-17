import type { ContextMenuItem, FileTreeDropTarget } from '@pierre/trees';
import { describe, expect, test } from 'vitest';
import { OK_SIDEBAR_DRAG_MIME } from '@/lib/sidebar-drag';
import {
  collectTreeFolderPathsFromDocuments,
  computeTreeAncestorPaths,
  computeTreeDropDestinationPath,
  createTreePlaceholder,
  documentsToTreePaths,
  fileEntryToTreePath,
  filesFromExternalDrop,
  folderPathToTreeDirectoryPath,
  isExternalFileDrag,
  parentFolderPathForTreeItemDropTarget,
  relativePathForTreeItem,
  treeDirectoryPathToFolderPath,
  treeItemToTarget,
  uploadedPathForSidebarDrop,
  uploadParentPathForFolderDrop,
} from './file-tree-adapter';
import type { DocEntry, FileEntry } from './file-tree-utils';

function doc(path: string): DocEntry {
  return { kind: 'document', documentPath: path, size: 100, modified: '2026-01-01T00:00:00Z' };
}

function menuItem(path: string, kind: ContextMenuItem['kind']): ContextMenuItem {
  return {
    kind,
    name: path.split('/').filter(Boolean).at(-1) ?? path,
    path,
  };
}

function dropTarget(target: Partial<FileTreeDropTarget>): FileTreeDropTarget {
  return {
    directoryPath: null,
    flattenedSegmentPath: null,
    hoveredPath: null,
    kind: 'root',
    ...target,
  };
}

describe('file-tree-adapter', () => {
  test('a document row sits at its document path', () => {
    expect(documentsToTreePaths([doc('README.md'), doc('docs/guide.mdx')])).toEqual([
      'README.md',
      'docs/guide.mdx',
    ]);
  });

  test('de-dupes entries that map to the same tree path', () => {
    const stale: FileEntry = {
      kind: 'document',
      documentPath: 'note.mdx',
      docExt: '.mdx',
      size: 0,
      modified: '2026-01-01T00:00:00Z',
    };
    const fresh: FileEntry = {
      kind: 'document',
      documentPath: 'note.mdx',
      docExt: '.mdx',
      size: 40,
      modified: '2026-01-01T00:00:01Z',
    };
    expect(documentsToTreePaths([stale, fresh])).toEqual(['note.mdx']);
  });

  test('a doubled markdown extension keeps its own row next to the base file', () => {
    const base: FileEntry = {
      kind: 'document',
      documentPath: 'name.md',
      docExt: '.md',
      size: 10,
      modified: '2026-01-01T00:00:00Z',
    };
    const doubled: FileEntry = {
      kind: 'document',
      documentPath: 'name.md.md',
      docExt: '.md',
      size: 20,
      modified: '2026-01-01T00:00:01Z',
    };
    expect(documentsToTreePaths([base, doubled])).toEqual(['name.md', 'name.md.md']);
    expect(documentsToTreePaths([doubled, base])).toEqual(['name.md.md', 'name.md']);
  });

  test('the menu target of a row is the document that row displays, in either listing order', () => {
    const base: FileEntry = {
      kind: 'document',
      documentPath: 'name.md',
      docExt: '.md',
      size: 10,
      modified: '2026-01-01T00:00:00Z',
    };
    const doubled: FileEntry = {
      kind: 'document',
      documentPath: 'name.md.md',
      docExt: '.md',
      size: 20,
      modified: '2026-01-01T00:00:01Z',
    };
    const row = menuItem('name.md', 'file');
    const relocated = menuItem('name.md.md', 'file');
    expect(treeItemToTarget(row, [base, doubled]).path).toBe('name.md');
    expect(treeItemToTarget(row, [doubled, base]).path).toBe('name.md');
    expect(treeItemToTarget(relocated, [base, doubled]).path).toBe('name.md.md');
    expect(treeItemToTarget(relocated, [doubled, base]).path).toBe('name.md.md');
  });

  test('same-stem siblings keep their own rows', () => {
    const md: FileEntry = {
      kind: 'document',
      documentPath: 'note.md',
      docExt: '.md',
      size: 10,
      modified: '2026-01-01T00:00:00Z',
    };
    const mdx: FileEntry = {
      kind: 'document',
      documentPath: 'note.mdx',
      docExt: '.mdx',
      size: 20,
      modified: '2026-01-01T00:00:00Z',
    };
    expect(documentsToTreePaths([md, mdx])).toEqual(['note.md', 'note.mdx']);
  });

  test('server-qualified case-variant siblings keep their verbatim filenames', () => {
    const lower: FileEntry = {
      kind: 'document',
      documentPath: 'name.md',
      docExt: '.md',
      size: 1,
      modified: '',
    };
    const upper: FileEntry = {
      kind: 'document',
      documentPath: 'name.MD',
      docExt: '.MD',
      size: 2,
      modified: '',
    };
    expect(documentsToTreePaths([lower, upper])).toEqual(['name.md', 'name.MD']);
  });

  test('a doubled extension sharing a stem with an .md/.mdx pair stays collapsed but never duplicates', () => {
    const entries: FileEntry[] = [
      { kind: 'document', documentPath: 'a.md', docExt: '.md', size: 1, modified: '' },
      { kind: 'document', documentPath: 'a.mdx', docExt: '.mdx', size: 2, modified: '' },
      { kind: 'document', documentPath: 'a.md', docExt: '.md', size: 3, modified: '' },
    ];
    const paths = documentsToTreePaths(entries);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toEqual(['a.md', 'a.mdx']);
  });

  test('converts Trees directory paths to folder paths and back', () => {
    expect(treeDirectoryPathToFolderPath('docs/')).toBe('docs');
    expect(folderPathToTreeDirectoryPath('docs')).toBe('docs/');
  });

  test('collects canonical folder paths from flat documents', () => {
    expect(
      collectTreeFolderPathsFromDocuments([
        doc('docs/guide.md'),
        doc('docs/nested/page.md'),
        { kind: 'folder', path: 'empty/child', size: 0, modified: '2026-01-01T00:00:00Z' },
        doc('README.md'),
      ]),
    ).toEqual(['docs/', 'docs/nested/', 'empty/', 'empty/child/']);
  });

  test('excludes .openknowledge/** from collected folder paths (skills are not tree folders)', () => {
    expect(
      collectTreeFolderPathsFromDocuments([
        doc('docs/guide.md'),
        doc('.openknowledge/skills/my-skill/SKILL.md'),
        { kind: 'folder', path: '.openknowledge/skills/my-skill', size: 0, modified: '' },
        doc('notes/.openknowledge/templates/daily.md'),
      ]),
    ).toEqual(['docs/']);
  });

  test('treats the retired .ok name and case variants as config folders', () => {
    const entries = [
      doc('docs/guide.md'),
      doc('.ok/skills/my-skill/SKILL.md'),
      { kind: 'folder' as const, path: '.OPEN-KNOWLEDGE/skills', size: 0, modified: '' },
      doc('notes/.ok/templates/daily.md'),
      doc('notes/.Open-Knowledge/templates/weekly.md'),
    ];
    expect(collectTreeFolderPathsFromDocuments(entries)).toEqual(['docs/']);
  });

  test('computes active ancestor paths using Trees directory slash convention', () => {
    expect(computeTreeAncestorPaths('README.md')).toEqual([]);
    expect(computeTreeAncestorPaths('docs/guide.md')).toEqual(['docs/']);
    expect(computeTreeAncestorPaths('docs/nested/')).toEqual(['docs/', 'docs/nested/']);
  });

  test('creates unique file and folder placeholders', () => {
    expect(createTreePlaceholder('file', 'docs', ['docs/Untitled.md'])).toEqual({
      addPath: 'docs/Untitled 2.md',
      renamePath: 'docs/Untitled 2.md',
    });
    expect(createTreePlaceholder('folder', '', ['New Folder/'])).toEqual({
      addPath: 'New Folder 2/',
      renamePath: 'New Folder 2/',
    });
  });

  test('names a new file past a page whose name differs only by letter case, which the server would refuse', () => {
    expect(createTreePlaceholder('file', '', ['untitled.md', 'notes/'])).toEqual({
      addPath: 'Untitled 2.md',
      renamePath: 'Untitled 2.md',
    });
  });

  test('computes server move destinations from Trees drop targets', () => {
    expect(
      computeTreeDropDestinationPath(
        'docs/guide.md',
        dropTarget({ kind: 'root', directoryPath: null }),
      ),
    ).toBe('guide.md');
    expect(
      computeTreeDropDestinationPath(
        'docs/guide.md',
        dropTarget({ kind: 'directory', directoryPath: 'archive/', hoveredPath: 'archive/' }),
      ),
    ).toBe('archive/guide.md');
    expect(
      computeTreeDropDestinationPath(
        'docs/',
        dropTarget({ kind: 'directory', directoryPath: 'archive/', hoveredPath: 'archive/' }),
      ),
    ).toBe('archive/docs/');
  });

  test('promotes nested entries to root and treats already-root entries as no-ops', () => {
    const root = dropTarget({ kind: 'root', directoryPath: null });
    expect(computeTreeDropDestinationPath('docs/archive/', root)).toBe('archive/');
    expect(computeTreeDropDestinationPath('a/b/c/', root)).toBe('c/');
    expect(computeTreeDropDestinationPath('guide.md', root)).toBe('guide.md');
    expect(computeTreeDropDestinationPath('archive/', root)).toBe('archive/');
  });

  test('resolves external file drop targets to upload parent doc names', () => {
    expect(parentFolderPathForTreeItemDropTarget('docs/', true)).toBe('docs');
    expect(parentFolderPathForTreeItemDropTarget('docs/guide.md', false)).toBe('docs');
    expect(parentFolderPathForTreeItemDropTarget('assets/cat.png', false)).toBe('assets');
    expect(parentFolderPathForTreeItemDropTarget('README.md', false)).toBe('');

    expect(uploadParentPathForFolderDrop('docs', 'clip.pdf')).toBe('docs/clip.pdf');
    expect(uploadParentPathForFolderDrop('docs/', 'clip.pdf')).toBe('docs/clip.pdf');
    expect(uploadParentPathForFolderDrop('', 'clip.pdf')).toBe('clip.pdf');

    expect(uploadedPathForSidebarDrop('docs', { src: 'clip.pdf' })).toBe('docs/clip.pdf');
    expect(
      uploadedPathForSidebarDrop('docs', { src: 'ignored.pdf', path: '/assets/clip.pdf' }),
    ).toBe('assets/clip.pdf');
    expect(uploadedPathForSidebarDrop('', { src: 'clip.pdf', deduped: true })).toBe('clip.pdf');
  });

  test('detects external file drags without swallowing sidebar drags', () => {
    expect(isExternalFileDrag({ dataTransfer: { types: ['Files'] } })).toBe(true);
    expect(isExternalFileDrag({ dataTransfer: { types: ['Files', OK_SIDEBAR_DRAG_MIME] } })).toBe(
      false,
    );
    expect(isExternalFileDrag({ dataTransfer: { types: [OK_SIDEBAR_DRAG_MIME] } })).toBe(false);
    expect(isExternalFileDrag({ dataTransfer: null })).toBe(false);
  });

  test('filters ghost file entries from external drops', () => {
    const namedEmpty = new File([], 'empty.txt');
    const namelessContent = { name: '', size: 10 } as File;
    const ghost = { name: '', size: 0 } as File;

    expect(
      filesFromExternalDrop({ dataTransfer: { files: [ghost, namedEmpty, namelessContent] } }),
    ).toEqual([namedEmpty, namelessContent]);
  });

  test('converts context menu items to sidebar targets and relative paths', () => {
    const file = menuItem('docs/guide.md', 'file');
    const folder = menuItem('docs/', 'directory');

    expect(treeItemToTarget(file, [])).toEqual({
      kind: 'file',
      name: 'guide.md',
      path: 'docs/guide.md',
      treePath: 'docs/guide.md',
    });
    expect(treeItemToTarget(folder, [])).toEqual({
      kind: 'folder',
      name: 'docs',
      path: 'docs',
      treePath: 'docs/',
    });
    expect(relativePathForTreeItem(file)).toBe('docs/guide.md');
    expect(relativePathForTreeItem(folder)).toBe('docs');
  });

  test('treeItemToTarget preserves exact document identities when present', () => {
    const mdxFile = menuItem('docs/guide.mdx', 'file');
    const documents: FileEntry[] = [
      {
        kind: 'document',
        documentPath: 'docs/guide.mdx',
        docExt: '.mdx',
        size: 0,
        modified: '',
      },
    ];

    expect(treeItemToTarget(mdxFile, documents)).toEqual({
      kind: 'file',
      name: 'guide.mdx',
      path: 'docs/guide.mdx',
      treePath: 'docs/guide.mdx',
    });
  });

  test.each(['report.csv', 'data.json'])(
    'treeItemToTarget treats the listed text document %s as a document target',
    (documentPath) => {
      const documents: FileEntry[] = [
        { kind: 'document', documentPath, docExt: '', size: 8, modified: '' },
      ];

      expect(treeItemToTarget(menuItem(documentPath, 'file'), documents)).toEqual({
        kind: 'file',
        name: documentPath,
        path: documentPath,
        treePath: documentPath,
      });
    },
  );

  test('fileEntryToTreePath preserves referenced asset paths', () => {
    expect(
      fileEntryToTreePath({
        kind: 'asset',
        path: 'docs/photo.png',
        assetExt: '.png',
        mediaKind: 'image',
        size: 0,
        modified: '',
      }),
    ).toBe('docs/photo.png');
  });

  test('treeItemToTarget(item, documents) classifies asset-shaped paths explicitly', () => {
    const item: ContextMenuItem = {
      kind: 'file',
      name: 'photo.png',
      path: 'docs/photo.png',
    };
    const documents: FileEntry[] = [];

    const target = treeItemToTarget(item, documents);

    expect(target).toMatchObject({
      kind: 'asset',
      path: 'docs/photo.png',
      treePath: 'docs/photo.png',
    });
  });

  test('treeItemToTarget(item, documents) restores an extensionless asset target from documents', () => {
    const item: ContextMenuItem = {
      kind: 'file',
      name: 'photo',
      path: 'docs/photo',
    };
    const documents: FileEntry[] = [
      {
        kind: 'asset',
        path: 'docs/photo.png',
        assetExt: '.png',
        mediaKind: 'image',
        size: 0,
        modified: '',
      },
    ];

    expect(treeItemToTarget(item, documents)).toEqual({
      kind: 'asset',
      name: 'photo.png',
      path: 'docs/photo.png',
      treePath: 'docs/photo.png',
    });
  });

  test('treeItemToTarget(item, documents) falls back to file when multiple assets share the extensionless stem', () => {
    const item: ContextMenuItem = { kind: 'file', name: 'photo', path: 'docs/photo' };
    const documents: FileEntry[] = [
      {
        kind: 'asset',
        path: 'docs/photo.png',
        assetExt: '.png',
        mediaKind: 'image',
        size: 0,
        modified: '',
      },
      {
        kind: 'asset',
        path: 'docs/photo.webp',
        assetExt: '.webp',
        mediaKind: 'image',
        size: 0,
        modified: '',
      },
    ];

    const target = treeItemToTarget(item, documents);

    expect(target.kind).toBe('file');
    expect(target.path).toBe('docs/photo');
  });
});
