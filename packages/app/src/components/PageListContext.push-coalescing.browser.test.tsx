import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';

type ListingResolver = (listing: BrainListing) => void;

let listingResolvers: ListingResolver[] = [];

const listBrainEntries = vi.fn(
  (_query: BrainListingQuery, _signal?: AbortSignal) =>
    new Promise<BrainListing>((resolve) => {
      listingResolvers.push(resolve);
    }),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

await loadBrainListing();

function documentRows(documentPaths: string[]) {
  return documentPaths.map((documentPath) => ({
    kind: 'document',
    documentPath,
    title: documentPath,
    size: 1,
    modified: '2026-01-01T00:00:00.000Z',
  }));
}

async function pendingListings(): Promise<number> {
  await act(async () => {});
  return listingResolvers.length;
}

async function settleRound(documentPaths: string[]) {
  await pendingListings();
  const resolve = listingResolvers.shift();
  if (!resolve) throw new Error('settleRound: no in-flight listing to resolve');
  await act(async () => {
    resolve(listingOf(documentRows(documentPaths)));
    await Promise.resolve();
  });
}

beforeEach(() => {
  listingResolvers = [];
  listBrainEntries.mockClear();
  __resetDocumentListInflightForTests();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  cleanup();
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  vi.useRealTimers();
});

function Probe() {
  const { loading, pages } = usePageList();
  if (loading) return <div data-testid="page-list-skeleton" />;
  return <div data-testid="page-list-content">{[...pages].sort().join(',')}</div>;
}

const { PageListProvider, PUSH_REFRESH_COALESCE_MS, usePageList } = await import(
  './PageListContext'
);
const { emitDocumentsChanged } = await import('@/lib/documents-events');
const { __resetDocumentListInflightForTests, fetchDocumentListShared } = await import(
  '@/lib/documents-fetch'
);

function emitFilesPush() {
  act(() => {
    emitDocumentsChanged(['files']);
  });
}

describe('PageListContext push coalescing', () => {
  test('initial mount load fires immediately, not through the coalescing window', async () => {
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );

    expect(await pendingListings()).toBe(1);

    await settleRound(['A']);
    expect(screen.getByTestId('page-list-content').textContent).toBe('A');
  });

  test('a burst of files pushes coalesces into one trailing refetch', async () => {
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );
    await settleRound(['A']);

    for (let i = 0; i < 5; i++) emitFilesPush();

    expect(await pendingListings()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS - 1);
    });
    expect(await pendingListings()).toBe(0);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(await pendingListings()).toBe(1);

    await settleRound(['A', 'B']);
    expect(screen.getByTestId('page-list-content').textContent).toBe('A,B');

    emitFilesPush();
    act(() => {
      vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS);
    });
    expect(await pendingListings()).toBe(1);
  });

  test('pushes arriving mid-window do not extend it (a storm cannot starve the refresh)', async () => {
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );
    await settleRound(['A']);

    emitFilesPush();
    act(() => {
      vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS / 2);
    });
    emitFilesPush();
    act(() => {
      vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS / 2);
    });

    expect(await pendingListings()).toBe(1);
  });

  test('a files push lists again rather than joining a listing that started before it', async () => {
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );
    await settleRound(['A']);

    void fetchDocumentListShared();
    expect(await pendingListings()).toBe(1);

    emitFilesPush();
    act(() => {
      vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS);
    });
    expect(await pendingListings()).toBe(2);

    const fresh = listingResolvers.pop();
    await act(async () => {
      fresh?.(listingOf(documentRows(['A', 'B'])));
      await Promise.resolve();
    });
    expect(screen.getByTestId('page-list-content').textContent).toBe('A,B');
  });

  test('non-files channels do not arm the window', async () => {
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );
    await settleRound(['A']);

    act(() => {
      emitDocumentsChanged(['backlinks', 'graph']);
    });
    act(() => {
      vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS * 2);
    });
    expect(await pendingListings()).toBe(0);
  });

  test('unmounting while the window is armed cancels the pending refetch', async () => {
    const { unmount } = render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );
    await settleRound(['A']);

    emitFilesPush();
    expect(await pendingListings()).toBe(0);

    unmount();
    act(() => {
      vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS * 2);
    });

    expect(await pendingListings()).toBe(0);
  });

  test('a focus refetch fires immediately even while a push window is armed', async () => {
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );
    await settleRound(['A']);

    emitFilesPush();
    expect(await pendingListings()).toBe(0);

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(await pendingListings()).toBe(1);
  });
});
