import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';

interface PageListCachePayload {
  pages: Set<string>;
  folderPaths: Set<string>;
  pagesBySlug: ReadonlyMap<string, string>;
  pagesByBasename: ReadonlyMap<string, string>;
  assetPaths: Set<string>;
  pageIcons: ReadonlyMap<string, string>;
}

const setPageListCacheMock = vi.fn((_payload: PageListCachePayload) => {});

vi.doMock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));

vi.doMock('@/editor/page-list-cache', () => ({
  shownSoleDocument: () => null,
  onPageListRefreshRequested: () => () => {},
  subscribeDocumentIndex: () => () => {},
  beginPageListRefresh: () => 1,
  buildPageIconsIndex: (pageMeta: ReadonlyMap<string, { icon?: string }>) => {
    const icons = new Map<string, string>();
    for (const [documentPath, meta] of pageMeta) {
      if (meta.icon) icons.set(documentPath, meta.icon);
    }
    return icons;
  },
  buildPagesBySlugIndex: (pages: ReadonlySet<string>, toSlug: (documentPath: string) => string) => {
    const index = new Map<string, string>();
    for (const documentPath of pages) {
      const slug = toSlug(documentPath);
      if (!index.has(slug)) index.set(slug, documentPath);
    }
    return index;
  },
  buildPagesByBasenameIndex: (
    pages: ReadonlySet<string>,
    toSlug: (documentPath: string) => string,
  ) => {
    const index = new Map<string, string>();
    for (const documentPath of [...pages].sort()) {
      const basename = documentPath.split('/').pop() ?? documentPath;
      const slug = toSlug(basename);
      if (!index.has(slug)) index.set(slug, documentPath);
    }
    return index;
  },
  cancelScheduledPageListRefresh: () => {},
  endPageListRefresh: () => {},
  publishPageListRefreshOutcome: () => {},
  schedulePageListRefresh: () => {},
  setPageListCache: setPageListCacheMock,
}));

interface ListedRow {
  kind: 'document' | 'asset' | 'folder';
  path?: string;
}
type ListingResolver = (listing: BrainListing) => void;

let listingResolvers: ListingResolver[] = [];

const listBrainEntries = vi.fn(
  (_query: BrainListingQuery, _signal?: AbortSignal) =>
    new Promise<BrainListing>((resolve) => {
      listingResolvers.push(resolve);
    }),
);
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

function documentRows(
  entries: Array<
    | string
    | {
        documentPath: string;
        title?: string;
        docExt?: string;
        icon?: string;
      }
  >,
) {
  return entries.map((entry) => {
    const documentPath = typeof entry === 'string' ? entry : entry.documentPath;
    return {
      kind: 'document',
      documentPath,
      title: typeof entry === 'string' ? entry : (entry.title ?? entry.documentPath),
      size: 1,
      modified: '2026-01-01T00:00:00.000Z',
      docExt: typeof entry === 'string' ? undefined : entry.docExt,
      icon: typeof entry === 'string' ? undefined : entry.icon,
    };
  });
}

async function pendingListings(): Promise<number> {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return listingResolvers.length;
}

async function settleRound(
  documentPaths: Parameters<typeof documentRows>[0],
  rows: ListedRow[] = [],
) {
  await pendingListings();
  const resolve = listingResolvers.shift();
  if (!resolve) throw new Error('settleRound: no in-flight listing to resolve');
  await act(async () => {
    resolve(listingOf([...documentRows(documentPaths), ...rows]));
    await Promise.resolve();
  });
}

function latestCachePayload() {
  return setPageListCacheMock.mock.calls.at(-1)?.[0] as PageListCachePayload | undefined;
}

beforeEach(() => {
  listingResolvers = [];
  listBrainEntries.mockClear();
  setPageListCacheMock.mockClear();
});

afterEach(() => {
  cleanup();
});

function Probe() {
  const { loading, pages } = usePageList();
  if (loading) return <div data-testid="page-list-skeleton" />;
  return <div data-testid="page-list-content">{[...pages].sort().join(',')}</div>;
}

function AddPageProbe() {
  const { addPage, pages } = usePageList();
  return (
    <div>
      <button type="button" onClick={() => addPage('Draft')}>
        Add draft
      </button>
      <span data-testid="page-list-content">{[...pages].sort().join(',')}</span>
    </div>
  );
}

const { PageListProvider, usePageList } = await import('./PageListContext');

describe('PageListContext loading stability', () => {
  test('PRD-6649: a background refetch (window focus) never re-shows the cold-load skeleton or remounts the view', async () => {
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );

    expect(screen.getByTestId('page-list-skeleton')).not.toBeNull();
    expect(screen.queryByTestId('page-list-content')).toBeNull();

    await settleRound(['A']);
    await waitFor(() => {
      expect(screen.getByTestId('page-list-content')).not.toBeNull();
    });
    expect(screen.queryByTestId('page-list-skeleton')).toBeNull();

    const coldNode = screen.getByTestId('page-list-content');
    coldNode.setAttribute('data-marker', 'cold');
    const listingsAfterCold = await pendingListings();

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });

    expect(await pendingListings()).toBe(listingsAfterCold + 1);

    expect(screen.queryByTestId('page-list-skeleton')).toBeNull();
    const inFlightNode = screen.getByTestId('page-list-content');
    expect(inFlightNode).toBe(coldNode);
    expect(inFlightNode.getAttribute('data-marker')).toBe('cold');

    await settleRound(['A', 'B']);
    await waitFor(() => {
      expect(screen.getByTestId('page-list-content').textContent).toBe('A,B');
    });
    const afterNode = screen.getByTestId('page-list-content');
    expect(afterNode).toBe(coldNode);
    expect(afterNode.getAttribute('data-marker')).toBe('cold');
    expect(screen.queryByTestId('page-list-skeleton')).toBeNull();
  });

  test('publishes runtime-derived pages, folders, slugs, assets, icons, and optimistic pages to the cache', async () => {
    render(
      <PageListProvider>
        <AddPageProbe />
      </PageListProvider>,
    );

    await settleRound(
      [{ documentPath: 'Notes/Alpha', icon: '📘', docExt: '.mdx' }],
      [
        { kind: 'folder', path: 'Notes' },
        { kind: 'asset', path: 'images/diagram.png' },
      ],
    );

    await waitFor(() => {
      expect(screen.getByTestId('page-list-content').textContent).toBe('Notes/Alpha');
    });

    let payload = latestCachePayload();
    expect([...(payload?.pages ?? [])]).toEqual(['Notes/Alpha']);
    expect(payload?.pagesBySlug.get('notes-alpha')).toBe('Notes/Alpha');
    expect(payload?.pagesByBasename.get('alpha')).toBe('Notes/Alpha');
    expect([...(payload?.assetPaths ?? [])]).toEqual(['images/diagram.png']);
    expect(payload?.folderPaths.has('Notes')).toBe(true);
    expect(payload?.pageIcons.get('Notes/Alpha')).toBe('📘');

    fireEvent.click(screen.getByRole('button', { name: 'Add draft' }));

    await waitFor(() => {
      expect(screen.getByTestId('page-list-content').textContent).toBe('Draft,Notes/Alpha');
    });

    payload = latestCachePayload();
    expect(payload?.pages.has('Draft')).toBe(true);
    expect(payload?.pagesBySlug.get('draft')).toBe('Draft');
    expect(payload?.pagesByBasename.get('draft')).toBe('Draft');
  });
});
