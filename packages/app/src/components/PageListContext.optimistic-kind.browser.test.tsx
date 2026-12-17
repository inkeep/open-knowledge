import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

await loadBrainListing();
const { PageListProvider, usePageList } = await import('./PageListContext');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { getPageListCache } = await import('@/editor/page-list-cache');
const { listedDocumentEditorKind } = await import('./document-editor-kind');

let latestPageList: ReturnType<typeof usePageList> | null = null;
function PageListReader() {
  latestPageList = usePageList();
  return null;
}

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  latestPageList = null;
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
});

async function renderPlacedListing(): Promise<void> {
  listBrainEntries.mockResolvedValue(listingOf([]));
  render(
    <PageListProvider>
      <PageListReader />
    </PageListProvider>,
  );
  await waitFor(() => expect(getPageListCache()?.scope).toBeDefined());
}

test('a Makefile added in this client as a text document opens as one before the next listing holds it', async () => {
  await renderPlacedListing();

  act(() => latestPageList?.addPage('tools/Makefile', ''));

  await waitFor(() => expect(getPageListCache()?.pages.has('tools/Makefile')).toBe(true));
  expect(listedDocumentEditorKind('tools/Makefile')).toBe('text');
});

test('a page added in this client keeps its Markdown kind even when its name ends in a code extension', async () => {
  await renderPlacedListing();

  act(() => latestPageList?.addPage('notes/test.py', '.md'));

  await waitFor(() => expect(getPageListCache()?.pages.has('notes/test.py')).toBe(true));
  expect(listedDocumentEditorKind('notes/test.py')).toBe('markdown');
});

function documentEntry(documentPath: string, docExt: string) {
  return { kind: 'document', documentPath, docExt, size: 1, modified: '2026-10-25T00:00:00.000Z' };
}

test('a name added again as a page after its text document was confirmed and removed opens as a page', async () => {
  await renderPlacedListing();

  act(() => latestPageList?.addPage('tools/Makefile', ''));
  listBrainEntries.mockResolvedValue(listingOf([documentEntry('tools/Makefile', '')]));
  await act(async () => latestPageList?.refetch());
  listBrainEntries.mockResolvedValue(listingOf([]));
  await act(async () => latestPageList?.refetch());
  await waitFor(() => expect(getPageListCache()?.pages.has('tools/Makefile')).toBe(false));

  act(() => latestPageList?.addPage('tools/Makefile'));

  await waitFor(() => expect(getPageListCache()?.pages.has('tools/Makefile')).toBe(true));
  expect(listedDocumentEditorKind('tools/Makefile')).toBe('markdown');
});
