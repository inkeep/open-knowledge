import type { DirectorySortSpec } from '@inkeep/openknowledge-core';
import { DEFAULT_DIRECTORY_SORT } from '@inkeep/openknowledge-core/namespace/order';
import { FileTree } from '@pierre/trees';
import { describe, expect, test } from 'vitest';
import { fileEntryToTreePath } from './file-tree-adapter';
import { compareFileTreeCandidates, entryByTreePath } from './file-tree-sort';
import type { FileEntry } from './file-tree-utils';

const modified = '2026-01-01T00:00:00.000Z';

const byType: DirectorySortSpec = { order: 'type', lexicographic: 'default', reverse: false };

function page(path: string): FileEntry {
  return { kind: 'document', documentPath: path, docExt: '.md', size: 1, modified };
}

function textDocument(path: string): FileEntry {
  return { kind: 'document', documentPath: path, docExt: '', size: 1, modified };
}

function storedFile(path: string, assetExt: string): FileEntry {
  return { kind: 'asset', path, assetExt, mediaKind: 'image', size: 1, modified };
}

const entries: FileEntry[] = [
  storedFile('Photo.PNG', 'png'),
  textDocument('zeta.txt'),
  page('alpha.md'),
  storedFile('report.pdf', 'pdf'),
  { kind: 'folder', path: 'Folder', size: 0, modified },
  textDocument('data.csv'),
  storedFile('image.bmp', 'bmp'),
  storedFile('scan.jpg', 'png'),
];

const expectedByType = [
  'Folder/',
  'image.bmp',
  'data.csv',
  'scan.jpg',
  'alpha.md',
  'report.pdf',
  'Photo.PNG',
  'zeta.txt',
];

function sortedTreePaths(known: ReadonlyMap<string, FileEntry>, sort: DirectorySortSpec) {
  return entries
    .map((entry) => {
      const path = fileEntryToTreePath(entry);
      const isDirectory = path.endsWith('/');
      return { path, basename: path.replace(/\/$/, ''), isDirectory };
    })
    .sort((left, right) => compareFileTreeCandidates(left, right, known, sort))
    .map((candidate) => candidate.path);
}

describe('File type sort', () => {
  test('orders loaded pages, text documents and stored files by one lowercase extension', () => {
    expect(sortedTreePaths(entryByTreePath(entries), byType)).toEqual(expectedByType);
  });

  test('reverses the extension order within files and keeps folders first', () => {
    expect(sortedTreePaths(entryByTreePath(entries), { ...byType, reverse: true })).toEqual([
      'Folder/',
      ...expectedByType.slice(1).reverse(),
    ]);
  });

  test('orders paths the tree has not loaded yet the same way as loaded entries', () => {
    expect(sortedTreePaths(new Map(), byType)).toEqual(expectedByType);
  });
});

describe('Name sort', () => {
  const byName: DirectorySortSpec = { order: 'mixed', lexicographic: 'default', reverse: false };
  const named: FileEntry[] = [
    page('a.md'),
    page('a-b.md'),
    { kind: 'folder', path: 'a', size: 0, modified },
  ];

  const doubledExtension: FileEntry[] = [page('beta.md.md'), page('beta.md-a.md')];

  function sortedNames(known: ReadonlyMap<string, FileEntry>, list: FileEntry[] = named) {
    return list
      .map((entry) => fileEntryToTreePath(entry))
      .map((path) => ({ path, basename: path.replace(/\/$/, ''), isDirectory: path.endsWith('/') }))
      .sort((left, right) => compareFileTreeCandidates(left, right, known, byName))
      .map((candidate) => candidate.path);
  }

  test('orders pages by their full file name, so a-b.md comes before a.md', () => {
    expect(sortedNames(entryByTreePath(named))).toEqual(['a/', 'a-b.md', 'a.md']);
  });

  test('orders pages the tree has not loaded yet by their full file name too', () => {
    expect(sortedNames(new Map())).toEqual(['a/', 'a-b.md', 'a.md']);
  });

  test('orders a loaded page whose name ends in its own extension by its whole file name, beta.md.md after beta.md-a.md', () => {
    expect(sortedNames(entryByTreePath(doubledExtension), doubledExtension)).toEqual([
      'beta.md-a.md',
      'beta.md.md',
    ]);
  });
});

test.each([
  { parent: '005a1281', sibling: '5ea208d1' },
  { parent: '04dae820', sibling: '4e44033b' },
])('restores expanded folders under $parent after a custom-sorted reset', ({ parent, sibling }) => {
  const folder = `offline-folder-${parent}/`;
  const assets = `${folder}page.assets/`;
  const paths = [`offline-folder-${sibling}/`, assets, `${folder}page.md`];
  const known = entryByTreePath([]);
  const model = new FileTree({
    paths,
    sort: (left, right) => compareFileTreeCandidates(left, right, known, DEFAULT_DIRECTORY_SORT),
  });

  model.resetPaths([...paths, `${assets}kept.png`], { initialExpandedPaths: [folder, assets] });

  for (const path of [folder, assets]) {
    const item = model.getItem(path);
    expect(item && 'isExpanded' in item && item.isExpanded(), path).toBe(true);
  }
});

const folderFirst: DirectorySortSpec = {
  order: 'default',
  lexicographic: 'default',
  reverse: false,
};

function folderEntry(path: string): FileEntry {
  return { kind: 'folder', path, size: 0, modified: '2026-01-01T00:00:00.000Z' };
}

function asset(path: string): FileEntry {
  return {
    kind: 'asset',
    path,
    assetExt: path.split('.').pop() ?? '',
    mediaKind: 'image',
    size: 1,
    modified: '2026-01-01T00:00:00.000Z',
  };
}

const nestedEntries: FileEntry[] = [
  folderEntry('beta'),
  folderEntry('alpha10'),
  folderEntry('alpha2'),
  page('alpha2/notes.md'),
  asset('alpha2/diagram.png'),
  folderEntry('alpha2/inner'),
  page('alpha2/inner/deep.md'),
  page('readme.md'),
  asset('logo.png'),
];

const treePaths = [
  'beta/',
  'alpha10/',
  'alpha2/',
  'alpha2/notes.md',
  'alpha2/diagram.png',
  'alpha2/inner/',
  'alpha2/inner/deep.md',
  'readme.md',
  'logo.png',
];

function candidate(path: string) {
  const isDirectory = path.endsWith('/');
  const segments = path.split('/').filter(Boolean);
  return { path, basename: segments.at(-1) ?? '', isDirectory, segments };
}

describe('compareFileTreeCandidates', () => {
  test('orders a flat mixed-depth path list as a pre-order traversal of the sorted tree', () => {
    const lookup = entryByTreePath(nestedEntries);
    const sorted = [...treePaths].sort((left, right) =>
      compareFileTreeCandidates(candidate(left), candidate(right), lookup, folderFirst),
    );
    expect(sorted).toEqual([
      'alpha2/',
      'alpha2/inner/',
      'alpha2/inner/deep.md',
      'alpha2/diagram.png',
      'alpha2/notes.md',
      'alpha10/',
      'beta/',
      'logo.png',
      'readme.md',
    ]);
  });

  test('applies files-first at every depth and reverses within each group', () => {
    const lookup = entryByTreePath(nestedEntries);
    const sorted = [...treePaths].sort((left, right) =>
      compareFileTreeCandidates(candidate(left), candidate(right), lookup, {
        order: 'files_first',
        lexicographic: 'default',
        reverse: true,
      }),
    );
    expect(sorted).toEqual([
      'readme.md',
      'logo.png',
      'beta/',
      'alpha10/',
      'alpha2/',
      'alpha2/notes.md',
      'alpha2/diagram.png',
      'alpha2/inner/',
      'alpha2/inner/deep.md',
    ]);
  });

  test('keeps every expanded folder expanded through a Pierre model reset', () => {
    const sidebar: FileEntry[] = [
      folderEntry('ns-disk-x'),
      folderEntry('ns-first-x'),
      folderEntry('ns-second-x'),
      folderEntry('ns-third-x'),
      folderEntry('sidebar-folder'),
      page('ns-root-x.md'),
      page('test-doc.md'),
      folderEntry('ns-first-x/nested-x'),
      page('ns-first-x/child-a.md'),
      page('ns-second-x/child-b.md'),
      page('ns-third-x/child-c.md'),
      page('ns-first-x/nested-x/deep-doc.md'),
      asset('ns-disk-x/diagram.png'),
    ];
    const paths = [
      'ns-disk-x/',
      'ns-first-x/',
      'ns-second-x/',
      'ns-third-x/',
      'sidebar-folder/',
      'ns-root-x.md',
      'test-doc.md',
      'ns-first-x/nested-x/',
      'ns-first-x/child-a.md',
      'ns-second-x/child-b.md',
      'ns-third-x/child-c.md',
      'ns-first-x/nested-x/deep-doc.md',
      'ns-disk-x/diagram.png',
    ];
    const expanded = [
      'ns-disk-x/',
      'ns-first-x/',
      'ns-first-x/nested-x/',
      'ns-second-x/',
      'ns-third-x/',
    ];
    const lookup = entryByTreePath(sidebar);
    const model = new FileTree({
      paths: [],
      initialExpansion: 'closed',
      sort: (left, right) => compareFileTreeCandidates(left, right, lookup, folderFirst),
    });
    model.resetPaths(paths.slice(0, 7), { initialExpandedPaths: [] });
    model.resetPaths(paths, { initialExpandedPaths: expanded });
    for (const path of expanded) {
      const directory = model.getItem(path);
      expect(directory && 'isExpanded' in directory ? directory.isExpanded() : false, path).toBe(
        true,
      );
    }
    expect(model.getItem('ns-disk-x/diagram.png')).not.toBeNull();
  });
});
