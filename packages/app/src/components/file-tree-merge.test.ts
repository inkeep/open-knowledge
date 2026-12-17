import { describe, expect, test } from 'vitest';
import {
  mergeAndPruneRecentLocalAdds,
  STALE_REFRESH_PRESERVE_WINDOW_MS,
  spliceDirectoryWindow,
  upsertDirectoryEntries,
} from './file-tree-merge';
import type { FileEntry } from './file-tree-utils';

function doc(path: string, modified = '2026-05-21T00:00:00.000Z'): FileEntry {
  return { kind: 'document', documentPath: path, size: 0, modified };
}

function folder(path: string, modified = '2026-05-21T00:00:00.000Z'): FileEntry {
  return { kind: 'folder', path, size: 0, modified };
}

describe('mergeAndPruneRecentLocalAdds', () => {
  test('empty recentAdds: returns a copy of serverEntries unchanged (early return)', () => {
    const server = [doc('a.md'), doc('b.md')];
    const local = [doc('a.md'), doc('b.md'), doc('c.md')];
    const recentAdds = new Map<string, number>();

    const result = mergeAndPruneRecentLocalAdds(server, local, recentAdds);

    expect(result).toEqual(server);
    expect(result).not.toBe(server);
    expect(recentAdds.size).toBe(0);
  });

  test('server-confirmed: local entry present in server response — pruned from registry, server metadata wins', () => {
    const NOW = 1_700_000_000_000;
    const server = [doc('a.md', '2026-05-21T10:00:00.000Z')];
    const local = [doc('a.md', '2026-05-21T09:00:00.000Z')];
    const recentAdds = new Map<string, number>([['a.md', NOW]]);

    const result = mergeAndPruneRecentLocalAdds(server, local, recentAdds, NOW);

    expect(result).toEqual(server);
    expect(result[0]?.kind === 'document' ? result[0].modified : null).toBe(
      '2026-05-21T10:00:00.000Z',
    );
    expect(recentAdds.has('a.md')).toBe(false);
  });

  test('never-registered: local entry absent from both server response and registry — dropped silently', () => {
    const NOW = 1_700_000_000_000;
    const server = [doc('a.md')];
    const local = [doc('a.md'), doc('ghost.md')];
    const recentAdds = new Map<string, number>([['a.md', NOW]]);

    const result = mergeAndPruneRecentLocalAdds(server, local, recentAdds, NOW);

    expect(result).toEqual([doc('a.md')]);
    expect(recentAdds.has('ghost.md')).toBe(false);
  });

  test('window-expired: addedAt older than the preserve window — pruned from registry, dropped from result', () => {
    const NOW = 1_700_000_000_000;
    const server: FileEntry[] = [];
    const local = [doc('pending.md')];
    const expiredTimestamp = NOW - (STALE_REFRESH_PRESERVE_WINDOW_MS + 100);
    const recentAdds = new Map<string, number>([['pending.md', expiredTimestamp]]);

    const result = mergeAndPruneRecentLocalAdds(server, local, recentAdds, NOW);

    expect(result).toEqual([]);
    expect(recentAdds.has('pending.md')).toBe(false);
  });

  test('in-window-preserved: addedAt within window, missing from server — appended after server entries', () => {
    const NOW = 1_700_000_000_000;
    const server = [doc('a.md'), doc('b.md')];
    const local = [doc('a.md'), doc('b.md'), doc('pending.md')];
    const recentAdds = new Map<string, number>([['pending.md', NOW]]);

    const result = mergeAndPruneRecentLocalAdds(server, local, recentAdds, NOW);

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual(doc('a.md'));
    expect(result[1]).toEqual(doc('b.md'));
    expect(result[2]).toEqual(doc('pending.md'));
    expect(recentAdds.has('pending.md')).toBe(true);
  });

  test('in-window-preserved: folder entry (kind:"folder") keyed by trailing-slash path is preserved', () => {
    const NOW = 1_700_000_000_000;
    const server: FileEntry[] = [];
    const local = [folder('docs')];
    const recentAdds = new Map<string, number>([['docs/', NOW]]);

    const result = mergeAndPruneRecentLocalAdds(server, local, recentAdds, NOW);

    expect(result).toEqual([folder('docs')]);
    expect(recentAdds.has('docs/')).toBe(true);
  });

  test('mixed: server-confirmed pruning + in-window preservation coexist in one call', () => {
    const NOW = 1_700_000_000_000;
    const server = [doc('confirmed.md')];
    const local = [doc('confirmed.md'), doc('still-pending.md')];
    const recentAdds = new Map<string, number>([
      ['confirmed.md', NOW - 1000],
      ['still-pending.md', NOW - 1000],
    ]);

    const result = mergeAndPruneRecentLocalAdds(server, local, recentAdds, NOW);

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual(doc('confirmed.md'));
    expect(result[1]).toEqual(doc('still-pending.md'));
    expect(recentAdds.has('confirmed.md')).toBe(false);
    expect(recentAdds.has('still-pending.md')).toBe(true);
  });

  test('boundary: addedAt exactly at the preserve-window edge — preserved (strict ">", not ">=")', () => {
    const NOW = 1_700_000_000_000;
    const server: FileEntry[] = [];
    const local = [doc('edge.md')];
    const recentAdds = new Map<string, number>([
      ['edge.md', NOW - STALE_REFRESH_PRESERVE_WINDOW_MS],
    ]);

    const result = mergeAndPruneRecentLocalAdds(server, local, recentAdds, NOW);

    expect(result).toEqual([doc('edge.md')]);
    expect(recentAdds.has('edge.md')).toBe(true);
  });
});

function asset(path: string, uploadState?: 'uploading' | 'incomplete'): FileEntry {
  return {
    kind: 'asset',
    path,
    assetExt: 'mp4',
    mediaKind: 'video',
    size: 4,
    modified: '2026-10-01T00:00:00.000Z',
    referencedBy: [],
    ...(uploadState === undefined ? {} : { uploadState }),
  };
}

describe('directory merges keep the server upload state', () => {
  test('a directory refresh replaces an uploading row with the completed server row', () => {
    const result = spliceDirectoryWindow(
      [folder('media'), asset('media/demo.mp4', 'uploading'), asset('media/old.mp4')],
      'media/',
      [asset('media/demo.mp4'), asset('media/clip.mp4', 'incomplete')],
      { complete: true, keepChildFolder: () => false, recentAdds: new Map() },
    );

    expect(result).toEqual([
      folder('media'),
      asset('media/demo.mp4'),
      asset('media/clip.mp4', 'incomplete'),
    ]);
  });

  test('an upsert takes the incoming upload state and leaves other rows untouched', () => {
    const result = upsertDirectoryEntries(
      [asset('media/demo.mp4'), asset('media/spec.mp4', 'incomplete')],
      [asset('media/demo.mp4', 'uploading')],
    );

    expect(result).toEqual([
      asset('media/demo.mp4', 'uploading'),
      asset('media/spec.mp4', 'incomplete'),
    ]);
  });
});

test('a new listing follows moved IDs and keeps the replacement and link views separate', () => {
  const original = { ...doc('from/page'), entryKey: 'doc:first' };
  const alias = {
    ...folder('alias'),
    entryKey: 'symlink:link',
    link: { target: 'from', broken: false },
  };
  const linked = { ...doc('alias/page'), entryKey: 'doc:first' };
  const moved = { ...doc('to/page'), entryKey: 'doc:first' };
  const replacement = { ...doc('from/page'), entryKey: 'doc:second' };
  const before = [original, alias, linked];
  expect(upsertDirectoryEntries(before, [replacement, moved])).toEqual([
    replacement,
    alias,
    linked,
    moved,
  ]);
  expect(upsertDirectoryEntries(before, [moved])).toEqual([alias, linked, moved]);
  expect(
    spliceDirectoryWindow(before, 'to/', [moved], {
      complete: true,
      keepChildFolder: () => false,
      recentAdds: new Map(),
    }),
  ).toEqual([alias, linked, moved]);
});
