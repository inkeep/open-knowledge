import type { DirectorySortSpec } from '@inkeep/openknowledge-core';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { fileEntryToTreePath } from './file-tree-adapter';
import type {
  DirectoryListingSource,
  DirectoryPageRequest,
  DirectoryPageResult,
} from './file-tree-listing-source';
import { compareFileEntries } from './file-tree-sort';
import type { FileEntry } from './file-tree-utils';
import { useFileTreeListing } from './use-file-tree-listing';

const relaunchState = vi.hoisted(() => ({ inFlight: false }));

vi.mock('@/lib/relaunch-store', () => ({
  getRelaunchInFlightSnapshot: () => relaunchState.inFlight,
  useRelaunchInFlight: () => relaunchState.inFlight,
}));

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

const folderFirst: DirectorySortSpec = {
  order: 'default',
  lexicographic: 'default',
  reverse: false,
};

function documentEntry(path: string, modified = '2026-01-01T00:00:00.000Z'): FileEntry {
  return {
    kind: 'document',
    entryKey: `doc:${path}`,
    documentPath: path,
    docExt: '.md',
    size: 1,
    modified,
  };
}

function folderEntry(path: string, hasChildren = true): FileEntry {
  return {
    kind: 'folder',
    entryKey: `folder:${path}`,
    path,
    size: 0,
    modified: '2026-01-01T00:00:00.000Z',
    hasChildren,
  };
}

function parentOf(entry: FileEntry): string {
  const treePath = fileEntryToTreePath(entry).replace(/\/$/, '');
  const slash = treePath.lastIndexOf('/');
  return slash < 0 ? '' : treePath.slice(0, slash);
}

interface RecordedRequest {
  readonly kind: 'page' | 'revisions';
  readonly path: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly sort?: DirectorySortSpec;
  readonly paths?: readonly string[];
}

function createFakeNamespace(initial: readonly FileEntry[]) {
  const entries = [...initial];
  const revisions = new Map<string, number>();
  const requests: RecordedRequest[] = [];
  const missing = new Set<string>();
  let failNext: DirectoryPageResult | undefined;
  const revisionOf = (path: string) => revisions.get(path) ?? 1;
  const children = (path: string, sort: DirectorySortSpec) =>
    entries
      .filter((entry) => parentOf(entry) === path)
      .sort((left, right) => compareFileEntries(left, right, sort));
  const source: DirectoryListingSource = {
    async listPage(request: DirectoryPageRequest) {
      requests.push({
        kind: 'page',
        path: request.path,
        limit: request.limit,
        sort: request.sort,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      });
      if (failNext !== undefined) {
        const result = failNext;
        failNext = undefined;
        return result;
      }
      if (missing.has(request.path)) return { kind: 'missing' };
      let offset = 0;
      if (request.cursor !== undefined) {
        const [revision, at] = request.cursor.split(':').map(Number);
        if (revision !== revisionOf(request.path)) return { kind: 'stale' };
        offset = at ?? 0;
      }
      const all = children(request.path, request.sort);
      const page = all.slice(offset, offset + request.limit);
      const next = offset + page.length;
      return {
        kind: 'page',
        page: {
          entries: page,
          nextCursor: next < all.length ? `${revisionOf(request.path)}:${next}` : null,
          revision: String(revisionOf(request.path)),
        },
      };
    },
    async readRevisions(paths) {
      requests.push({ kind: 'revisions', path: '', paths });
      return {
        kind: 'revisions',
        revisions: new Map(
          paths.map((path) => [path, missing.has(path) ? null : String(revisionOf(path))]),
        ),
      };
    },
  };
  return {
    source,
    requests,
    add(entry: FileEntry) {
      entries.push(entry);
      const parent = parentOf(entry);
      revisions.set(parent, revisionOf(parent) + 1);
    },
    remove(treePath: string) {
      const index = entries.findIndex((entry) => fileEntryToTreePath(entry) === treePath);
      if (index < 0) throw new Error(`fixture missing ${treePath}`);
      const [removed] = entries.splice(index, 1);
      if (removed) revisions.set(parentOf(removed), revisionOf(parentOf(removed)) + 1);
    },
    markMissing(path: string) {
      missing.add(path);
    },
    failNextPage(result: DirectoryPageResult) {
      failNext = result;
    },
    pageRequests() {
      return requests.filter((request) => request.kind === 'page');
    },
    clear() {
      requests.length = 0;
    },
  };
}

function renderListing(
  source: DirectoryListingSource,
  options: {
    sort?: DirectorySortSpec;
    retainedEntryBudget?: number;
    pageSize?: number;
    showHiddenFiles?: boolean;
  } = {},
) {
  return renderHook(
    ({ sort }: { sort: DirectorySortSpec }) =>
      useFileTreeListing({
        showHiddenFiles: options.showHiddenFiles ?? false,
        sort,
        messages,
        source,
        ...(options.retainedEntryBudget === undefined
          ? {}
          : { retainedEntryBudget: options.retainedEntryBudget }),
        ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
      }),
    { initialProps: { sort: options.sort ?? folderFirst } },
  );
}

function names(entries: readonly FileEntry[]): string[] {
  return entries.map((entry) => fileEntryToTreePath(entry)).sort();
}

afterEach(() => {
  cleanup();
  relaunchState.inFlight = false;
});

describe('useFileTreeListing with the namespace source', () => {
  test('transforms the controller current entries and returns the committed visible result', async () => {
    const fake = createFakeNamespace([documentEntry('first.md')]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    const fresh = documentEntry('fresh.md');
    const copy = documentEntry('first copy.md');

    act(() => {
      result.current.setDocuments((current) => [...current, fresh]);
      const next = result.current.transformDocuments((current) => [...current, copy]);
      expect(names(next)).toEqual(['first copy.md', 'first.md', 'fresh.md']);
    });

    await waitFor(() =>
      expect(names(result.current.documents)).toEqual(['first copy.md', 'first.md', 'fresh.md']),
    );
  });

  test('loads only the root page on mount', async () => {
    const fake = createFakeNamespace([
      folderEntry('a'),
      folderEntry('b'),
      documentEntry('a/one.md'),
      documentEntry('top.md'),
    ]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(names(result.current.documents)).toEqual(['a/', 'b/', 'top.md']);
    expect(fake.pageRequests().map((request) => request.path)).toEqual(['']);
  });

  test('expanding a folder requests that folder once and never re-requests the root or earlier folders', async () => {
    const fake = createFakeNamespace([
      folderEntry('a'),
      folderEntry('b'),
      folderEntry('c'),
      documentEntry('a/one.md'),
      documentEntry('b/two.md'),
      documentEntry('c/three.md'),
    ]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    fake.clear();

    act(() => result.current.observeExpandedFolderPaths(['a/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('a/one.md'));
    act(() => result.current.observeExpandedFolderPaths(['a/', 'b/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('b/two.md'));
    act(() => result.current.observeExpandedFolderPaths(['a/', 'b/', 'c/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('c/three.md'));

    expect(fake.requests.map((request) => request.path)).toEqual(['a', 'b', 'c']);
  });

  test('re-expanding a cached folder makes no request until it is invalidated', async () => {
    const fake = createFakeNamespace([folderEntry('a'), documentEntry('a/one.md')]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['a/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('a/one.md'));
    fake.clear();

    act(() => result.current.observeExpandedFolderPaths([]));
    act(() => result.current.observeExpandedFolderPaths(['a/']));
    await act(async () => {});
    expect(fake.requests).toEqual([]);

    fake.add(documentEntry('a/two.md'));
    act(() => result.current.observeExpandedFolderPaths([]));
    act(() => emitDocumentsChanged(['files'], { dirs: ['a'] }));
    await act(async () => {});
    expect(fake.requests).toEqual([]);
    act(() => result.current.observeExpandedFolderPaths(['a/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('a/two.md'));
    expect(fake.requests.map((request) => request.path)).toEqual(['a']);
  });

  test('a scoped files signal refreshes only the named visible directories', async () => {
    const fake = createFakeNamespace([
      folderEntry('a'),
      folderEntry('b'),
      folderEntry('c'),
      documentEntry('a/one.md'),
      documentEntry('b/two.md'),
      documentEntry('c/three.md'),
    ]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['a/', 'b/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('b/two.md'));
    fake.clear();

    fake.add(documentEntry('b/new.md'));
    act(() => emitDocumentsChanged(['files'], { dirs: ['b', 'c/unloaded'] }));
    await waitFor(() => expect(names(result.current.documents)).toContain('b/new.md'));
    expect(fake.requests.map((request) => request.path)).toEqual(['b']);
  });

  test('a signal for a folder its loaded parent does not list yet refreshes that parent once', async () => {
    const fake = createFakeNamespace([folderEntry('a'), documentEntry('a/one.md')]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['a/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('a/one.md'));
    fake.clear();

    fake.add(folderEntry('a/new'));
    fake.add(documentEntry('a/new/deep/doc.md'));
    act(() => emitDocumentsChanged(['files'], { dirs: ['a/new/deep'] }));
    await waitFor(() => expect(names(result.current.documents)).toContain('a/new/'));
    expect(fake.requests.map((request) => request.path)).toEqual(['a']);
  });

  test('an expanded empty folder loads files that arrive after it was expanded', async () => {
    const fake = createFakeNamespace([folderEntry('empty', false), documentEntry('top.md')]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['empty/']));
    await act(async () => {});
    fake.clear();

    fake.add(documentEntry('empty/arrived.md'));
    act(() => emitDocumentsChanged(['files'], { dirs: ['empty'] }));
    await waitFor(() => expect(names(result.current.documents)).toContain('empty/arrived.md'));
    expect(fake.requests.map((request) => request.path)).toEqual(['empty']);
  });

  test('re-expanding a parent refreshes a child that went stale while hidden', async () => {
    const fake = createFakeNamespace([
      folderEntry('parent'),
      folderEntry('parent/child'),
      documentEntry('parent/child/old.md'),
    ]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['parent/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('parent/child/'));
    act(() => result.current.observeExpandedFolderPaths(['parent/', 'parent/child/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('parent/child/old.md'));

    act(() => result.current.observeExpandedFolderPaths(['parent/child/']));
    fake.add(documentEntry('parent/child/fresh.md'));
    act(() => emitDocumentsChanged(['files'], { dirs: ['parent/child'] }));
    await act(async () => {});
    fake.clear();
    expect(names(result.current.documents)).not.toContain('parent/child/fresh.md');

    act(() => result.current.observeExpandedFolderPaths(['parent/', 'parent/child/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('parent/child/fresh.md'));
    expect(fake.requests.map((request) => request.path)).toEqual(['parent/child']);
  });

  test('a sort change while the first page is loading reloads that page under the new sort', async () => {
    const gate: { release?: () => void } = {};
    const fake = createFakeNamespace(
      Array.from({ length: 30 }, (_, index) =>
        documentEntry(`doc-${String(index).padStart(2, '0')}.md`),
      ),
    );
    const gated: DirectoryListingSource = {
      ...fake.source,
      async listPage(request) {
        if (fake.pageRequests().length === 0)
          await new Promise<void>((resolve) => {
            gate.release = resolve;
          });
        return fake.source.listPage(request);
      },
    };
    const { result, rerender } = renderListing(gated, { pageSize: 10 });
    await waitFor(() => expect(gate.release).toBeDefined());
    const reversed = { ...folderFirst, reverse: true };
    rerender({ sort: reversed });
    gate.release?.();
    await waitFor(() => expect(names(result.current.documents)).toContain('doc-29.md'));
    expect(names(result.current.documents)).not.toContain('doc-00.md');
    expect(fake.pageRequests().at(-1)?.sort).toEqual(reversed);
  });

  test('trimming a refreshed directory keeps the entries its retained cursor follows', async () => {
    const fake = createFakeNamespace([
      folderEntry('big'),
      folderEntry('other'),
      ...Array.from({ length: 30 }, (_, index) =>
        documentEntry(`big/item-${String(index).padStart(2, '0')}.md`),
      ),
      ...Array.from({ length: 12 }, (_, index) => documentEntry(`other/doc-${index}.md`)),
    ]);
    const { result } = renderListing(fake.source, { pageSize: 5, retainedEntryBudget: 30 });
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['big/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('big/item-04.md'));
    for (let page = 0; page < 3; page += 1) {
      act(() => result.current.loadMore('big/'));
      await act(async () => {});
    }
    fake.add(documentEntry('big/item-zz.md'));
    act(() => emitDocumentsChanged(['files'], { dirs: ['big'] }));
    await waitFor(() => expect(names(result.current.documents)).toContain('big/item-19.md'));

    act(() => result.current.observeExpandedFolderPaths(['big/', 'other/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('other/doc-0.md'));
    const big = () =>
      names(result.current.documents).filter((path) => path.startsWith('big/item-'));
    const kept = big().length;
    while (big().length < 31) {
      const before = big().length;
      act(() => result.current.loadMore('big/'));
      await act(async () => {});
      if (big().length === before) break;
    }
    const items = big().sort();
    expect(items).toEqual(
      Array.from({ length: items.length }, (_, index) =>
        index < 30 ? `big/item-${String(index).padStart(2, '0')}.md` : 'big/item-zz.md',
      ),
    );
    expect(kept).toBeGreaterThan(0);
  });

  test('a folder larger than the budget keeps every page the user scrolled to', async () => {
    const fake = createFakeNamespace([
      folderEntry('huge'),
      ...Array.from({ length: 40 }, (_, index) =>
        documentEntry(`huge/item-${String(index).padStart(2, '0')}.md`),
      ),
    ]);
    const { result } = renderListing(fake.source, { pageSize: 5, retainedEntryBudget: 20 });
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['huge/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('huge/item-04.md'));
    const huge = () =>
      names(result.current.documents).filter((path) => path.startsWith('huge/item-'));
    for (let page = 1; page < 8; page += 1) {
      act(() => result.current.loadMore('huge/'));
      await waitFor(() => expect(huge()).toHaveLength((page + 1) * 5));
    }
    expect(huge()).toContain('huge/item-00.md');
    expect(huge()).toContain('huge/item-39.md');
  });

  test('a loaded child folder deleted beyond a partial parent window is pruned', async () => {
    const fake = createFakeNamespace([
      folderEntry('zz-child'),
      documentEntry('zz-child/doc.md'),
      ...Array.from({ length: 12 }, (_, index) =>
        documentEntry(`root-${String(index).padStart(2, '0')}.md`),
      ),
    ]);
    const { result } = renderListing(fake.source, { pageSize: 5 });
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.ensureDirectoriesLoaded(['zz-child']));
    await waitFor(() => expect(names(result.current.documents)).toContain('zz-child/doc.md'));
    act(() => result.current.ensureDirectoriesLoaded([]));

    fake.remove('zz-child/doc.md');
    fake.remove('zz-child/');
    fake.markMissing('zz-child');
    act(() => emitDocumentsChanged(['files'], { dirs: [''] }));
    await waitFor(() => expect(names(result.current.documents)).not.toContain('zz-child/'));
    expect(names(result.current.documents)).not.toContain('zz-child/doc.md');
  });

  test('concurrent unscoped signals share one revisions read plus one trailing read', async () => {
    const fake = createFakeNamespace([folderEntry('a'), documentEntry('a/one.md')]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    fake.clear();
    act(() => {
      for (let index = 0; index < 5; index += 1) emitDocumentsChanged(['files']);
    });
    await act(async () => {});
    await act(async () => {});
    expect(fake.requests.filter((request) => request.kind === 'revisions')).toHaveLength(2);
  });

  test('an unscoped files signal costs one revisions request plus the changed directories', async () => {
    const fake = createFakeNamespace([
      folderEntry('a'),
      folderEntry('b'),
      documentEntry('a/one.md'),
      documentEntry('b/two.md'),
    ]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['a/', 'b/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('b/two.md'));
    fake.clear();

    fake.remove('a/one.md');
    act(() => emitDocumentsChanged(['files']));
    await waitFor(() => expect(names(result.current.documents)).not.toContain('a/one.md'));
    expect(fake.requests.map((request) => [request.kind, request.path])).toEqual([
      ['revisions', ''],
      ['page', 'a'],
    ]);
    expect(fake.requests[0]?.paths).toEqual(['', 'a', 'b']);
  });

  test('pages a large directory on demand and stops at the last page', async () => {
    const fake = createFakeNamespace(
      Array.from({ length: 450 }, (_, index) =>
        documentEntry(`doc-${String(index).padStart(3, '0')}.md`),
      ),
    );
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.documents).toHaveLength(200));
    expect(result.current.directoriesWithMore.has('')).toBe(true);

    act(() => result.current.loadMore(''));
    await waitFor(() => expect(result.current.documents).toHaveLength(400));
    act(() => result.current.loadMore(''));
    await waitFor(() => expect(result.current.documents).toHaveLength(450));
    expect(result.current.directoriesWithMore.has('')).toBe(false);
    expect(fake.requests.map((request) => request.cursor)).toEqual([undefined, '1:200', '1:400']);
    act(() => result.current.loadMore(''));
    await act(async () => {});
    expect(fake.requests).toHaveLength(3);
  });

  test('a stale cursor restarts only that directory and keeps the loaded window size', async () => {
    const fake = createFakeNamespace([
      folderEntry('big'),
      documentEntry('root-doc.md'),
      ...Array.from({ length: 300 }, (_, index) =>
        documentEntry(`big/item-${String(index).padStart(3, '0')}.md`),
      ),
    ]);
    const { result } = renderListing(fake.source, { pageSize: 100 });
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['big/']));
    await waitFor(() => expect(result.current.documents).toHaveLength(102));
    act(() => result.current.loadMore('big/'));
    await waitFor(() => expect(result.current.documents).toHaveLength(202));
    fake.clear();

    fake.add(documentEntry('big/aaa-new.md'));
    act(() => result.current.loadMore('big/'));
    await waitFor(() => expect(names(result.current.documents)).toContain('big/aaa-new.md'));
    expect(fake.requests.map((request) => [request.path, request.cursor, request.limit])).toEqual([
      ['big', '1:200', 100],
      ['big', undefined, 200],
    ]);
    expect(result.current.documents).toHaveLength(202);
    expect(names(result.current.documents)).toContain('root-doc.md');
  });

  test('changing the sort refetches only partially loaded directories', async () => {
    const fake = createFakeNamespace([
      folderEntry('small'),
      documentEntry('small/one.md'),
      ...Array.from({ length: 150 }, (_, index) => documentEntry(`doc-${index}.md`)),
    ]);
    const { result, rerender } = renderListing(fake.source, { pageSize: 100 });
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['small/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('small/one.md'));
    fake.clear();

    const reversed = { ...folderFirst, reverse: true };
    rerender({ sort: reversed });
    await waitFor(() => expect(fake.pageRequests()).toHaveLength(1));
    expect(fake.pageRequests()[0]).toMatchObject({ path: '', sort: reversed, limit: 100 });
    expect(fake.pageRequests()[0]?.cursor).toBeUndefined();
  });

  test('keeps retained entries within the budget by evicting collapsed directories first', async () => {
    const folders = Array.from({ length: 8 }, (_, index) => `f${index}`);
    const fake = createFakeNamespace([
      ...folders.map((folder) => folderEntry(folder)),
      ...folders.flatMap((folder) =>
        Array.from({ length: 100 }, (_, index) => documentEntry(`${folder}/doc-${index}.md`)),
      ),
    ]);
    const { result } = renderListing(fake.source, { retainedEntryBudget: 350, pageSize: 100 });
    await waitFor(() => expect(result.current.loading).toBe(false));
    for (const folder of folders) {
      act(() => result.current.observeExpandedFolderPaths([`${folder}/`]));
      await waitFor(() => expect(names(result.current.documents)).toContain(`${folder}/doc-0.md`));
      expect(result.current.stats().retainedEntries).toBeLessThanOrEqual(350 + 100);
    }
    expect(names(result.current.documents)).toContain('f7/doc-99.md');
    expect(names(result.current.documents)).not.toContain('f0/doc-0.md');
    expect(result.current.stats().loadedDirectories).toBeLessThan(folders.length + 1);

    fake.clear();
    act(() => result.current.observeExpandedFolderPaths(['f0/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('f0/doc-0.md'));
    expect(fake.requests.map((request) => request.path)).toEqual(['f0']);
  });

  test('reveals a deep directory by path without paging its ancestors', async () => {
    const fake = createFakeNamespace([
      ...Array.from({ length: 30 }, (_, index) => folderEntry(`aaa-${index}`)),
      folderEntry('zzz'),
      folderEntry('zzz/inner'),
      documentEntry('zzz/inner/target.md'),
    ]);
    const { result } = renderListing(fake.source, { pageSize: 10 });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(names(result.current.documents)).not.toContain('zzz/');
    fake.clear();

    act(() => result.current.ensureDirectoriesLoaded(['zzz', 'zzz/inner']));
    await waitFor(() => expect(names(result.current.documents)).toContain('zzz/inner/target.md'));
    expect(fake.requests.map((request) => request.path).sort()).toEqual(['zzz', 'zzz/inner']);
    expect(names(result.current.documents)).toContain('zzz/');

    act(() => emitDocumentsChanged(['files'], { dirs: [''] }));
    await waitFor(() => expect(fake.pageRequests()).toHaveLength(3));
    expect(names(result.current.documents)).toContain('zzz/inner/target.md');
  });

  test('prunes a directory the server reports missing', async () => {
    const fake = createFakeNamespace([folderEntry('gone'), documentEntry('gone/doc.md')]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['gone/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('gone/doc.md'));

    fake.clear();
    fake.remove('gone/doc.md');
    fake.remove('gone/');
    fake.markMissing('gone');
    act(() => emitDocumentsChanged(['files'], { dirs: ['gone'] }));
    await waitFor(() => expect(names(result.current.documents)).not.toContain('gone/doc.md'));
    await waitFor(() => expect(fake.pageRequests().map(({ path }) => path)).toContain(''));
    expect(names(result.current.documents)).not.toContain('gone/');
  });

  test('keeps paging past a page whose entries are all hidden', async () => {
    const fake = createFakeNamespace([
      ...Array.from({ length: 5 }, (_, index) => documentEntry(`.hidden-${index}.md`)),
      documentEntry('visible.md'),
    ]);
    const { result } = renderListing(fake.source, { pageSize: 5 });
    await waitFor(() => expect(names(result.current.documents)).toEqual(['visible.md']));
    expect(fake.requests).toHaveLength(2);
  });

  test('keeps a recent optimistic add through a refresh that does not list it yet', async () => {
    const fake = createFakeNamespace([documentEntry('existing.md')]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    const optimistic = documentEntry('just-created.md');
    act(() => {
      result.current.recordOptimisticAdd(optimistic);
      result.current.setDocuments((current) => [...current, optimistic]);
    });
    act(() => emitDocumentsChanged(['files'], { dirs: [''] }));
    await waitFor(() => expect(fake.requests.length).toBeGreaterThan(1));
    await act(async () => {});
    expect(names(result.current.documents)).toEqual(['existing.md', 'just-created.md']);
  });

  test('retries a relaunch outage and recovers when the server returns', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      relaunchState.inFlight = true;
      const fake = createFakeNamespace([documentEntry('doc.md')]);
      fake.failNextPage({ kind: 'network-error', cause: new Error('connection refused') });
      const { result } = renderListing(fake.source);
      await waitFor(() => expect(result.current.reconnecting).toBe(true));
      expect(result.current.error).toBeNull();
      relaunchState.inFlight = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      await waitFor(() => expect(names(result.current.documents)).toEqual(['doc.md']));
      expect(result.current.reconnecting).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('file listing connection recovery', () => {
  test.each(['online', 'openknowledge:connection-recovered', 'backoff'])(
    'recovers without a click using %s',
    async (signal) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fake = createFakeNamespace([documentEntry('recovered.md')]);
        fake.failNextPage({ kind: 'network-error', cause: new TypeError('offline') });
        const { result } = renderListing(fake.source);
        await waitFor(() => expect(result.current.error).toBe(messages.couldNotReachServerTitle));
        expect(fake.pageRequests()).toHaveLength(1);
        await act(async () => {
          if (signal === 'backoff') await vi.advanceTimersByTimeAsync(2_000);
          else {
            await vi.advanceTimersByTimeAsync(1_000);
            window.dispatchEvent(new Event(signal));
          }
        });
        await waitFor(() => expect(names(result.current.documents)).toEqual(['recovered.md']));
        expect(result.current.error).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('never retries HTTP errors automatically', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fake = createFakeNamespace([documentEntry('doc.md')]);
      fake.failNextPage({ kind: 'http-error', title: 'Unauthorized' });
      const { result } = renderListing(fake.source);
      await waitFor(() => expect(result.current.error).toBe('Unauthorized'));
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fake.pageRequests()).toHaveLength(1);
      expect(result.current.error).toBe('Unauthorized');
    } finally {
      vi.useRealTimers();
    }
  });

  test('stops pending outage retries on unmount', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fake = createFakeNamespace([documentEntry('doc.md')]);
      fake.failNextPage({ kind: 'network-error', cause: new TypeError('offline') });
      const { result, unmount } = renderListing(fake.source);
      await waitFor(() => expect(result.current.error).toBe(messages.couldNotReachServerTitle));
      unmount();
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fake.pageRequests()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
