import { publicApiNotFoundResource } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { documentPathOf } from '@/lib/document-paths';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { PageListProvider, PUSH_REFRESH_COALESCE_MS, usePageList } from './PageListContext';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

function documentRows(documentPaths: readonly string[]) {
  return listingOf(
    documentPaths.map((documentPath) => ({
      kind: 'document',
      documentPath,
      path: documentPath,
      docExt: '.md',
      title: documentPath,
      size: 1,
      modified: '2026-01-01T00:00:00.000Z',
    })),
  );
}

let pageList: ReturnType<typeof usePageList> | null = null;

function Probe() {
  pageList = usePageList();
  return null;
}

async function settle() {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

function readOutcome(read: Promise<string>): () => string {
  let outcome = 'pending';
  void read.then(
    (path) => {
      outcome = path;
    },
    (error: unknown) => {
      outcome = publicApiNotFoundResource(error) === 'document' ? 'missing' : 'failed';
    },
  );
  return () => outcome;
}

beforeEach(() => {
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  pageList = null;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  listBrainEntries.mockReset();
  vi.restoreAllMocks();
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
});

test('a listing started before a local move cannot republish the old paths while the follow-up is queued', async () => {
  listBrainEntries.mockResolvedValueOnce(documentRows(['initial.md']));
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await settle();
  const stale = Promise.withResolvers<BrainListing>();
  listBrainEntries.mockReturnValueOnce(stale.promise);
  act(() => {
    void pageList?.refetch();
  });
  await settle();
  act(() => {
    emitDocumentsChanged(['files'], { dirs: [] });
  });
  stale.resolve(documentRows(['old.md']));
  await settle();
  expect(pageList?.pages.has('old.md')).toBe(false);
  listBrainEntries.mockResolvedValueOnce(documentRows(['moved.md']));
  await act(async () => {
    vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS);
  });
  await settle();
  expect(pageList?.pages.has('moved.md')).toBe(true);
});

test('a read owed a files-change refresh keeps waiting through a direct refresh that fails, then answers from the owed one', async () => {
  listBrainEntries.mockResolvedValueOnce(documentRows(['A.md']));
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await settle();

  act(() => {
    emitDocumentsChanged(['files']);
  });
  const outcome = readOutcome(documentPathOf('B.md'));
  await settle();
  expect(outcome()).toBe('pending');

  listBrainEntries.mockRejectedValueOnce(new Error('listing refused'));
  await act(async () => {
    await pageList?.refetch();
  });
  await settle();
  expect(outcome()).toBe('pending');

  listBrainEntries.mockResolvedValueOnce(documentRows(['A.md', 'B.md']));
  await act(async () => {
    vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS);
  });
  await settle();
  expect(outcome()).toBe('B.md');
});

test('a read owed a files-change refresh keeps waiting while this window adds an unrelated page, then settles on the owed listing', async () => {
  listBrainEntries.mockResolvedValueOnce(documentRows(['A.md']));
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await settle();

  act(() => {
    emitDocumentsChanged(['files']);
  });
  const outcome = readOutcome(documentPathOf('B.md'));
  await settle();
  expect(outcome()).toBe('pending');

  act(() => {
    pageList?.addPage('C.md', '.md');
  });
  await settle();
  expect(outcome()).toBe('pending');

  listBrainEntries.mockResolvedValueOnce(documentRows(['A.md', 'C.md']));
  await act(async () => {
    vi.advanceTimersByTime(PUSH_REFRESH_COALESCE_MS);
  });
  await settle();
  expect(outcome()).toBe('missing');
});
