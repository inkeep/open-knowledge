import { cleanup, screen } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({ merged: null, projectLocalSynced: true, projectLocalBinding: null }),
}));

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { AssetPreview } = await import('./AssetPreview.tsx');
const { PageListProvider } = await import('./PageListContext.tsx');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { __resetPageListCacheForTests, getPageListCache } = await import('@/editor/page-list-cache');
const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
const { __resetServerCapabilitiesStoreForTests } = await import('@/lib/server-capabilities-store');

function openOnCloud(path: string, state: 'uploading' | 'incomplete'): void {
  const originalFetch = globalThis.fetch;
  const locationBefore = location.href;
  onTestFinished(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    listBrainEntries.mockReset();
    history.replaceState(null, '', locationBefore);
    setBrowserBrainId(null);
    __resetDocumentListInflightForTests();
    __resetPageListCacheForTests();
    __resetServerCapabilitiesStoreForTests();
  });
  history.replaceState(null, '', '/projects/p1/');
  setBrowserBrainId('p1');
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  listBrainEntries.mockImplementation(async () =>
    listingOf([
      {
        kind: 'asset',
        path,
        docExt: '',
        assetExt: path.slice(path.lastIndexOf('.') + 1),
        mediaKind: null,
        size: 700 * 1024,
        modified: '2026-10-01T00:00:00.000Z',
        sha256: 'a'.repeat(64),
        assetClass: 'text',
        state,
      },
    ]),
  );
  globalThis.fetch = (() =>
    Promise.resolve(new Response('not stubbed', { status: 404 }))) as typeof globalThis.fetch;
}

describe('a stored text file on the cloud names why it is read-only', () => {
  test.each(['uploading', 'incomplete'] as const)(
    'names no reason while the listing shows the file as %s',
    async (state) => {
      openOnCloud('fixtures.json', state);
      renderWithI18n(
        <PageListProvider>
          <AssetPreview assetPath="fixtures.json" mediaKind={null} />
        </PageListProvider>,
      );
      await vi.waitFor(() =>
        expect(getPageListCache()?.assetPaths.has('fixtures.json')).toBe(true),
      );
      await vi.waitFor(() => expect(screen.getByTestId('asset-upload-placeholder')).toBeTruthy());

      expect(getPageListCache()?.assetSizes.has('fixtures.json')).toBe(false);
      expect(screen.queryAllByTestId('stored-file-reason-note')).toEqual([]);
    },
  );
});
