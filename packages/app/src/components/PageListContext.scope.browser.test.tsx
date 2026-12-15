import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { PageListProvider, usePageList } from './PageListContext';

const BRAIN_A_ID = '0a0b0c0d-0000-4000-8000-000000000001';
const BRAIN_B_ID = '0a0b0c0d-0000-4000-8000-000000000002';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

let latest: ReturnType<typeof usePageList> | null = null;
function Reader() {
  latest = usePageList();
  return null;
}

afterEach(() => {
  cleanup();
  latest = null;
  listBrainEntries.mockReset();
  setBrowserBrainId(null);
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
});

test('a brain switch drops the old brain file classes even when the new listing fails', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  listBrainEntries.mockImplementation(async () => {
    if (listBrainEntries.mock.calls.length === 1)
      return listingOf([{ kind: 'asset', path: 'src/a.ts', size: 64, assetClass: 'text' }]);
    throw listingUnreachable();
  });
  render(
    <PageListProvider>
      <Reader />
    </PageListProvider>,
  );
  await waitFor(() => expect(latest?.assetClasses.get('src/a.ts')).toBe('text'));

  await act(async () => setBrowserBrainId(BRAIN_B_ID));

  await waitFor(() => expect(latest?.error).not.toBeNull());
  expect(listBrainEntries).toHaveBeenCalledTimes(2);
  expect(latest?.assetClasses.size).toBe(0);
});
