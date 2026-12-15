import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { collectionTreePathOf, documentsToTreePaths } from './file-tree-adapter';
import { loadedDocNames, offlineUnavailableTreePaths } from './file-tree-offline';
import { fileStatusesByTreePath } from './file-tree-status';
import type { FileEntry } from './file-tree-utils';
import { pageListDouble } from './page-list-double.test-helper';

const entries: FileEntry[] = [
  { kind: 'document', docName: 'notes/saved', size: 1, modified: '2026-10-13' },
  { kind: 'document', docName: 'notes/open', size: 1, modified: '2026-10-13' },
  { kind: 'document', docName: 'notes/missing', docExt: '.mdx', size: 1, modified: '2026-10-13' },
  {
    kind: 'asset',
    path: 'images/saved.png',
    assetExt: 'png',
    mediaKind: 'image',
    size: 1,
    modified: '2026-10-13',
  },
  {
    kind: 'asset',
    path: 'images/missing.png',
    assetExt: 'png',
    mediaKind: 'image',
    size: 1,
    modified: '2026-10-13',
  },
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-10-13' },
];

describe('open documents that count as available offline', () => {
  test('only an open document whose content loaded counts, not one that failed to open', () => {
    const loaded = new Y.Doc();
    loaded.getText('source').insert(0, '# Loaded\n');
    const failed = new Y.Doc();

    expect(
      loadedDocNames([
        { docName: 'notes/loaded', provider: { document: loaded } },
        { docName: 'notes/failed', provider: { document: failed } },
      ]),
    ).toEqual(new Set(['notes/loaded']));
  });
});

describe('rows not saved on this device', () => {
  test('no row is dimmed when this brain has no available content', () => {
    const unavailable = offlineUnavailableTreePaths(
      entries,
      { docs: new Set(['deleted-page']), files: new Map([['images/saved.png', 'old-sha']]) },
      new Set(),
      pageListDouble({ assetVersions: new Map([['images/saved.png', 'current-sha']]) }),
      collectionTreePathOf(entries),
    );

    expect(unavailable.size).toBe(0);
  });

  test('lists documents and files with no saved copy, leaving open documents and folders alone', () => {
    const unavailable = offlineUnavailableTreePaths(
      entries,
      { docs: new Set(['notes/saved']), files: new Map([['images/saved.png', 'sha-1']]) },
      new Set(['notes/open']),
      pageListDouble({
        assetVersions: new Map([
          ['images/saved.png', 'sha-1'],
          ['images/missing.png', 'sha-1'],
        ]),
      }),
      collectionTreePathOf(entries),
    );

    expect([...unavailable].sort()).toEqual(['images/missing.png', 'notes/missing.mdx']);
  });

  test('everything saved means nothing is dimmed', () => {
    const unavailable = offlineUnavailableTreePaths(
      entries,
      {
        docs: new Set(['notes/saved', 'notes/open', 'notes/missing']),
        files: new Map([
          ['images/saved.png', 'sha-1'],
          ['images/missing.png', 'sha-1'],
        ]),
      },
      new Set(),
      pageListDouble({
        assetVersions: new Map([
          ['images/saved.png', 'sha-1'],
          ['images/missing.png', 'sha-1'],
        ]),
      }),
      collectionTreePathOf(entries),
    );

    expect(unavailable.size).toBe(0);
  });

  test('a file saved at an older version than the listed one is dimmed', () => {
    const unavailable = offlineUnavailableTreePaths(
      entries,
      {
        docs: new Set(['notes/saved', 'notes/open', 'notes/missing']),
        files: new Map([
          ['images/saved.png', 'sha-1'],
          ['images/missing.png', 'sha-1'],
        ]),
      },
      new Set(),
      pageListDouble({
        assetVersions: new Map([
          ['images/saved.png', 'sha-2'],
          ['images/missing.png', 'sha-1'],
        ]),
      }),
      collectionTreePathOf(entries),
    );

    expect([...unavailable]).toEqual(['images/saved.png']);
  });

  test('a saved file the listing gives no version for is not dimmed', () => {
    const unavailable = offlineUnavailableTreePaths(
      entries,
      {
        docs: new Set(['notes/saved', 'notes/open', 'notes/missing']),
        files: new Map([
          ['images/saved.png', 'sha-1'],
          ['images/missing.png', 'sha-1'],
        ]),
      },
      new Set(),
      pageListDouble({ assetVersions: new Map([['images/missing.png', 'sha-2']]) }),
      collectionTreePathOf(entries),
    );

    expect([...unavailable]).toEqual(['images/missing.png']);
  });

  test('a document named like its neighbor plus .md marks its own row, not the neighbor', () => {
    const documents: FileEntry[] = [
      { kind: 'document', docName: 'name', docExt: '.md', size: 1, modified: '2026-10-13' },
      { kind: 'document', docName: 'name.md', docExt: '.md', size: 1, modified: '2026-10-13' },
    ];
    expect(documentsToTreePaths(documents)).toEqual(['name.md', 'name.md.md']);

    const unavailable = offlineUnavailableTreePaths(
      documents,
      { docs: new Set(['name']), files: new Map() },
      new Set(),
      pageListDouble(),
      collectionTreePathOf(documents),
    );
    const statuses = fileStatusesByTreePath(
      { documents, pendingPaths: new Set(), daemonPaths: new Map() },
      { daemonStatuses: new Map(), waitingPaths: new Set(), offlineUnavailable: unavailable },
      collectionTreePathOf(documents),
    );

    expect(statuses.get('name.md.md')?.states).toEqual([{ kind: 'not-saved' }]);
    expect(statuses.has('name.md')).toBe(false);
  });
});
