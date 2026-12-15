import { afterEach, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from './brain-listing';
import { listingOf, symlinkRow } from './brain-listing.test-helper';
import { __resetDocumentListInflightForTests, fetchDocumentListShared } from './documents-fetch';
import { listedAssetsForWrite } from './listed-assets';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

afterEach(() => {
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
});

test('a link in the listing is offered to an asset write as no asset', async () => {
  const sha256 = 'a'.repeat(64);
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'asset',
        path: 'img/logo.png',
        assetExt: 'png',
        referencedBy: [],
        sha256,
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
      },
      symlinkRow('img/alias.png', 'logo.png'),
      symlinkRow('pictures', 'img'),
    ]),
  );
  await fetchDocumentListShared();

  expect(listedAssetsForWrite()).toEqual([{ path: 'img/logo.png', sha256 }]);
});
