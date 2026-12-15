import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { PageListProvider, usePageList } from './PageListContext';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

await loadBrainListing();

function Reader() {
  const { assetPaths, assetSizes, assetVersions, filePaths, storedFileReasons, uploadStates } =
    usePageList();
  return (
    <>
      <span data-testid="asset-paths">{[...assetPaths].sort().join(',')}</span>
      <span data-testid="file-paths">{[...filePaths].sort().join(',')}</span>
      <span data-testid="asset-sizes">
        {[...assetSizes]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, size]) => `${path}=${size}`)
          .join(',')}
      </span>
      <span data-testid="asset-versions">
        {[...assetVersions]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, version]) => `${path}=${version}`)
          .join(',')}
      </span>
      <span data-testid="stored-file-reasons">
        {[...storedFileReasons].map(([path, reason]) => `${path}=${reason}`).join(',')}
      </span>
      <span data-testid="upload-states">
        {[...uploadStates]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, state]) => `${path}=${state}`)
          .join(',')}
      </span>
    </>
  );
}

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
});

function storedFile(path: string, assetReason: string) {
  return {
    kind: 'asset',
    path,
    assetExt: 'svg',
    referencedBy: [],
    size: 64,
    assetClass: 'text',
    assetReason,
  };
}

test('a stored file whose reason this app does not know is listed without a reason', async () => {
  listBrainEntries.mockResolvedValue(
    listingOf([storedFile('art/logo.svg', 'svg'), storedFile('art/scan.svg', 'quarantined')]),
  );
  render(
    <PageListProvider>
      <Reader />
    </PageListProvider>,
  );

  await waitFor(() =>
    expect(screen.getByTestId('asset-paths').textContent).toBe('art/logo.svg,art/scan.svg'),
  );
  expect(screen.getByTestId('stored-file-reasons').textContent).toBe('art/logo.svg=svg');
});

test('an asset in an upload state this app does not know is listed as uploading', async () => {
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'asset',
        path: 'art/coming.png',
        assetExt: 'png',
        referencedBy: [],
        state: 'scanning',
      },
      {
        kind: 'asset',
        path: 'art/paused.png',
        assetExt: 'png',
        referencedBy: [],
        state: 'incomplete',
      },
    ]),
  );
  render(
    <PageListProvider>
      <Reader />
    </PageListProvider>,
  );

  await waitFor(() =>
    expect(screen.getByTestId('upload-states').textContent).toBe(
      'art/coming.png=uploading,art/paused.png=incomplete',
    ),
  );
});

test('an entry of a kind this app does not know is listed as a file, as the file tree shows it', async () => {
  listBrainEntries.mockResolvedValue(
    listingOf([
      { kind: 'file', path: 'notes/config.json', size: 4, changeKey: 'k1' },
      { kind: 'mount', path: 'shared/drive.bin', size: 8, changeKey: 'k2' },
    ]),
  );
  render(
    <PageListProvider>
      <Reader />
    </PageListProvider>,
  );

  await waitFor(() =>
    expect(screen.getByTestId('file-paths').textContent).toContain('notes/config.json'),
  );
  expect(screen.getByTestId('file-paths').textContent).toBe('notes/config.json,shared/drive.bin');
  expect(screen.getByTestId('asset-paths').textContent).toBe('');
  expect(screen.getByTestId('asset-sizes').textContent).toBe(
    'notes/config.json=4,shared/drive.bin=8',
  );
  expect(screen.getByTestId('asset-versions').textContent).toBe(
    'notes/config.json=k1,shared/drive.bin=k2',
  );
});
