import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ListedAssetReplaceStub, LocalRowVersion } from './listed-asset-replace.test-helper';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('@/components/listed-asset-replace.test-helper')).brainListingFake,
);

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({ merged: {}, projectLocalSynced: true, projectLocalBinding: null }),
}));

const { AssetPreview } = await import('./AssetPreview');
const { PageListProvider } = await import('./PageListContext');
const { expectSameAssetRequest, stubListedAssetReplace } = await import(
  './listed-asset-replace.test-helper'
);

const IMAGE_PATH = 'scratch/unreferenced.png';
const TEXT_PATH = 'scratch/unreferenced.json';

const LOCAL_SERVERS: readonly [string, LocalRowVersion][] = [
  ['a change key, with size and modified time unchanged', 'change-key'],
  ['only size and modified time, as an older server does', 'size-modified'],
];

describe.each(LOCAL_SERVERS)(
  'local: an unreferenced file, listed as a file row with %s, whose bytes are replaced under the same path',
  (_, localVersion) => {
    let stub: ListedAssetReplaceStub;

    beforeEach(() => {
      stub = stubListedAssetReplace(
        'local',
        { [IMAGE_PATH]: '', [TEXT_PATH]: '{"version": "old"}' },
        'file',
        localVersion,
      );
    });

    afterEach(() => {
      cleanup();
      stub.uninstall();
    });

    test('its image preview requests the new bytes of the same file once the listing reports the change, and nothing new while it is unchanged', async () => {
      const { container } = render(
        <PageListProvider>
          <AssetPreview assetPath={IMAGE_PATH} mediaKind="image" />
        </PageListProvider>,
      );
      const requestUrl = () => container.querySelector('section img')?.getAttribute('src') ?? null;
      await stub.announceFilesChanged();
      const before = requestUrl();
      expect(before, 'the image preview rendered a request').not.toBeNull();

      await stub.announceFilesChanged();
      expect(requestUrl(), 'a re-read with an unchanged file keeps the request').toBe(before);

      stub.replaceBytes(IMAGE_PATH);
      await stub.announceFilesChanged();

      await waitFor(() =>
        expect(requestUrl(), 'image preview request after the file changed').not.toBe(before),
      );
      expectSameAssetRequest(before ?? '', requestUrl() ?? '', IMAGE_PATH);
    });

    test('its text preview shows the new contents once the listing reports the change, and reads nothing new while it is unchanged', async () => {
      const { container } = render(
        <PageListProvider>
          <AssetPreview assetPath={TEXT_PATH} mediaKind="text" />
        </PageListProvider>,
      );
      const shownText = () => container.querySelector('[data-text-viewer]')?.textContent ?? '';
      await waitFor(() => expect(shownText()).toContain('"old"'));
      await stub.announceFilesChanged();
      const readsBefore = stub.textReads(TEXT_PATH);

      await stub.announceFilesChanged();
      expect(stub.textReads(TEXT_PATH), 'a re-read with an unchanged file reads no text').toBe(
        readsBefore,
      );

      stub.replaceBytes(TEXT_PATH, '{"version": "new"}');
      await stub.announceFilesChanged();

      await waitFor(() =>
        expect(shownText(), 'the text preview after the file changed').toContain('"new"'),
      );
    });
  },
);
