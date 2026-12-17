import { act, cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { AssetPreview } from '@/components/AssetPreview';
import { PageListProvider } from '@/components/PageListContext';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

import { Pdf } from './Pdf';

const { listBrainEntries, getDocument } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
  getDocument: vi.fn<(source: { url: string }) => unknown>(),
}));

vi.mock(import('@/lib/brain-listing'), async (importOriginal) => ({
  ...(await importOriginal()),
  listBrainEntries,
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.stub.mjs' },
  getDocument,
}));

await import('pdfjs-dist');
await import('@/lib/brain-listing');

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
  test.for(SURFACES)(
    'the $name shows its loading text and requests nothing until the listing lands, then requests the listed version',
    async ({ surface, versionParam }, { onTestFinished }) => {
      const listing = Promise.withResolvers<BrainListing>();
      const loadingPdf = Promise.withResolvers<{ numPages: number }>();
      __resetDocumentListInflightForTests();
      listBrainEntries.mockReturnValue(listing.promise);
      const loadingTask = {
        destroyed: false,
        promise: loadingPdf.promise,
        destroy: async () => {
          loadingTask.destroyed = true;
          loadingPdf.promise.catch(() => {});
          loadingPdf.reject(new Error('Loading aborted'));
        },
      };
      getDocument.mockReturnValue(loadingTask);
      onTestFinished(() => {
        cleanup();
        listing.resolve(listingOf([]));
        loadingPdf.resolve({ numPages: 0 });
        listBrainEntries.mockReset();
        getDocument.mockReset();
        __resetDocumentListInflightForTests();
      });

      renderWithI18n(<PageListProvider>{surface}</PageListProvider>);
      await waitFor(() => expect(listBrainEntries).toHaveBeenCalled());
      await expect.element(page.getByText('Loading PDF')).toBeVisible();
      expect(getDocument).not.toHaveBeenCalled();

      await act(async () => {
        listing.resolve(
          listingOf([
            {
              kind: 'asset',
              documentPath: PDF_PATH,
              path: PDF_PATH,
              docExt: '.pdf',
              assetExt: '.pdf',
              mediaKind: 'pdf',
              referencedBy: [],
              size: 4096,
              modified: '2026-10-01T00:00:00.000Z',
              changeKey: CHANGE_KEY,
              isSymlink: false,
              targetPath: null,
            },
          ]),
        );
      });

      await waitFor(() => expect(getDocument).toHaveBeenCalledOnce());
      const request = getDocument.mock.calls[0]?.[0];
      if (request === undefined) throw new Error('PDF load did not provide a URL');
      const requested = new URL(request.url, location.href);
      expect(requested.searchParams.get(versionParam)).toBe(CHANGE_KEY);
      expect(decodeURIComponent(requested.href)).toContain(PDF_PATH);
    },
  );
});
