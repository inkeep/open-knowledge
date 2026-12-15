import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

const requestedUrls: string[] = [];

vi.doMock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.stub.mjs' },
  getDocument: ({ url }: { url: string }) => {
    requestedUrls.push(url);
    return { promise: new Promise(() => {}), destroy: async () => {} };
  },
}));

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({ merged: {}, projectLocalSynced: true, projectLocalBinding: null }),
}));

const { AssetPreview } = await import('@/components/AssetPreview');
const { PageListProvider } = await import('@/components/PageListContext');
const { Pdf } = await import('./Pdf');

const PDF_PATH = 'docs/paper.pdf';
const CHANGE_KEY = '00000000000000a1';

const SURFACES: readonly { name: string; surface: ReactNode; versionParam: 'v' | 'etag' }[] = [
  { name: 'editor PDF block', surface: <Pdf src={`/${PDF_PATH}`} />, versionParam: 'v' },
  {
    name: 'PDF preview',
    surface: <AssetPreview assetPath={PDF_PATH} mediaKind="pdf" />,
    versionParam: 'etag',
  },
];

describe('local: a PDF shown while the first listing is in flight', () => {
  let releaseListing: () => void = () => {};

  beforeEach(() => {
    const { promise: listingHeld, resolve } = Promise.withResolvers<void>();
    releaseListing = resolve;
    __resetDocumentListInflightForTests();
    listBrainEntries.mockImplementation(async () => {
      await listingHeld;
      return listingOf([
        {
          kind: 'asset',
          docName: PDF_PATH,
          path: PDF_PATH,
          docExt: '.pdf',
          assetExt: '.pdf',
          mediaKind: 'pdf',
          referencedBy: [],
          size: 4096,
          modified: '2026-10-01T00:00:00.000Z',
          changeKey: CHANGE_KEY,
          isSymlink: false,
          canonicalDocName: null,
          targetPath: null,
        },
      ]);
    });
  });

  afterEach(() => {
    cleanup();
    listBrainEntries.mockReset();
    requestedUrls.length = 0;
    __resetDocumentListInflightForTests();
  });

  test.each(SURFACES)(
    'the $name shows its loading text and requests nothing until the listing lands, then requests the listed version',
    async ({ surface, versionParam }) => {
      render(<PageListProvider>{surface}</PageListProvider>);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getByText('Loading PDF')).toBeTruthy();
      expect(requestedUrls).toEqual([]);

      await act(async () => {
        releaseListing();
      });

      await waitFor(() => expect(requestedUrls).toHaveLength(1));
      const requested = new URL(requestedUrls[0] ?? '', 'http://localhost');
      expect(requested.searchParams.get(versionParam)).toBe(CHANGE_KEY);
      expect(decodeURIComponent(requested.href)).toContain(PDF_PATH);
    },
  );
});
