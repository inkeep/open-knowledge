import { publicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, symlinkRow } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { PageListProvider, usePageList } from './PageListContext';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));
vi.mock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));

let latest: ReturnType<typeof usePageList> | null = null;

function Probe() {
  const value = usePageList();
  latest = value;
  return value.loading ? null : <div data-testid="settled" />;
}

afterEach(() => {
  cleanup();
  latest = null;
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
});

test('a link in the brain listing is known as no page, asset, folder or file', async () => {
  const listed = { isSymlink: false, canonicalDocName: null, targetPath: null };
  listBrainEntries.mockResolvedValue(
    listingOf([
      { ...listed, kind: 'document', docName: 'docs/a', docExt: '.md', title: 'A' },
      { ...listed, kind: 'folder', path: 'docs', docExt: '.md' },
      {
        ...listed,
        kind: 'asset',
        path: 'docs/logo.png',
        docExt: 'png',
        assetExt: 'png',
        referencedBy: [],
      },
      symlinkRow('notes', 'docs'),
      symlinkRow('logo.png', 'docs/logo.png'),
    ]),
  );

  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await waitFor(() => {
    expect(screen.getByTestId('settled')).not.toBeNull();
  });

  expect([...(latest?.pages ?? [])]).toEqual(['docs/a']);
  expect([...(latest?.assetPaths ?? [])]).toEqual(['docs/logo.png']);
  expect([...(latest?.folderPaths ?? [])]).toEqual(['docs']);
  expect([...(latest?.filePaths ?? [])]).toEqual([]);
});

test('a listing stopped because its brain is no longer shown settles with no error shown or logged', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  listBrainEntries.mockRejectedValue(
    publicApiScopeEnded(new DOMException('The brain is no longer shown.', 'AbortError')),
  );

  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await waitFor(() => {
    expect(screen.getByTestId('settled')).not.toBeNull();
  });

  expect(latest?.error).toBeNull();
  expect(logged).not.toHaveBeenCalled();
});
