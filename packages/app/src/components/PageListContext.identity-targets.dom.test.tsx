import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { computeLinkResolutionState } from '@/editor/extensions/link-resolution';
import { __resetPageListCacheForTests, getPageListCache } from '@/editor/page-list-cache';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { resolveNavigationTarget } from './navigation-targets';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));
vi.doMock('@/lib/documents-events', () => ({
  subscribeToDocumentsChanged: () => () => {},
}));

const NFD_DOC = 'People/René';
const NFC_DOC = 'People/René';
const NFD_FOLDER = 'Archivé';
const NFC_FOLDER = 'Archivé';

beforeEach(() => {
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf([
      ...[NFD_DOC, 'README'].map((docName) => ({
        kind: 'document',
        docName,
        title: docName,
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      })),
      { kind: 'folder', path: NFD_FOLDER },
      { kind: 'asset', path: 'Assets/Mixed/pic.png' },
      { kind: 'asset', path: 'media/Cafe\u0301.png' },
      { kind: 'file', path: 'data/Zo\u00eb.csv' },
    ]),
  );
});

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  __resetPageListCacheForTests();
});

function NavigationProbe() {
  const { loading, pages, folderPaths } = usePageList();
  if (loading) return null;
  return (
    <div>
      <output data-testid="doc-target">
        {JSON.stringify(resolveNavigationTarget(NFC_DOC, { pages, folderPaths }))}
      </output>
      <output data-testid="folder-target">
        {JSON.stringify(resolveNavigationTarget(NFC_FOLDER, { pages, folderPaths }))}
      </output>
    </div>
  );
}

const { PageListProvider, usePageList } = await import('./PageListContext');

describe('PageListContext resolves canonically equivalent link targets', () => {
  test('an NFC link to an NFD-named document or folder resolves and navigates to the stored name', async () => {
    render(
      <PageListProvider>
        <NavigationProbe />
      </PageListProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('doc-target').textContent).not.toBe('');
      expect(getPageListCache()?.pages.has(NFD_DOC)).toBe(true);
    });

    const cache = getPageListCache();
    expect(computeLinkResolutionState(`./${NFC_DOC}.md`, 'README', cache)).toBe('resolved');
    expect(computeLinkResolutionState(`./${NFC_DOC}`, 'README', cache)).toBe('resolved');
    expect(computeLinkResolutionState(`./${NFC_FOLDER}`, 'README', cache)).toBe('folder');

    expect(JSON.parse(screen.getByTestId('doc-target').textContent ?? '')).toEqual({
      kind: 'doc',
      target: NFD_DOC,
      docName: NFD_DOC,
    });
    expect(JSON.parse(screen.getByTestId('folder-target').textContent ?? '')).toEqual({
      kind: 'folder',
      target: NFC_FOLDER,
      folderPath: NFD_FOLDER,
    });
  });

  test('an asset link matches the file name case-insensitively but needs its parent folders to match case', async () => {
    render(
      <PageListProvider>
        <NavigationProbe />
      </PageListProvider>,
    );

    await waitFor(() => {
      expect(getPageListCache()?.assetPaths?.has('Assets/Mixed/pic.png')).toBe(true);
    });

    const cache = getPageListCache();
    expect(computeLinkResolutionState('./Assets/Mixed/PIC.png', 'README', cache)).toBe('asset');
    expect(computeLinkResolutionState('./media/Caf\u00e9.png', 'README', cache)).toBe('asset');
    expect(computeLinkResolutionState('./data/zoe\u0308.CSV', 'README', cache)).toBe('asset');
    expect(computeLinkResolutionState('./assets/mixed/pic.png', 'README', cache)).toBe(
      'unresolved',
    );
    expect(computeLinkResolutionState('./Assets/mixed/pic.png', 'README', cache)).toBe(
      'unresolved',
    );
  });
});
