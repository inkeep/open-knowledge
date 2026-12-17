import { cleanup, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { PIXEL_PNG } from '@/lib/cloud-media-window.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AssetPreview } from './AssetPreview';
import {
  expectSameAssetRequest,
  type ListedAssetReplaceStub,
  type LocalRowVersion,
  stubListedAssetReplace,
} from './listed-asset-replace.test-helper';
import { PageListProvider } from './PageListContext';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('@/components/listed-asset-replace.test-helper')).brainListingFake,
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
      const runnerUrl = location.href;
      stub = stubListedAssetReplace(
        'local',
        { [IMAGE_PATH]: '', [TEXT_PATH]: '{"version": "old"}' },
        'file',
        localVersion,
      );
      onTestFinished(() => {
        cleanup();
        stub.uninstall();
        history.replaceState(null, '', runnerUrl);
      });
    });

    test('its image preview requests the new bytes of the same file once the listing reports the change, and nothing new while it is unchanged', async () => {
      onTestFinished(() => commands.stopServingPathBytes());
      await commands.servePathBytes({
        pathname: '/v1/brains/local/assets/download',
        contentType: 'image/png',
        body: { base64: PIXEL_PNG.replace('data:image/png;base64,', '') },
      });
      renderWithI18n(
        <PageListProvider>
          <AssetPreview assetPath={IMAGE_PATH} mediaKind="image" />
        </PageListProvider>,
      );
      const image = page.getByRole('region', { name: 'unreferenced.png' }).getByRole('img');
      await expect.element(image).toBeVisible();
      await waitFor(() => {
        const element = image.element();
        expect(element).toBeInstanceOf(HTMLImageElement);
        expect(element).toHaveProperty('naturalWidth', 1);
      });
      await stub.announceFilesChanged();
      const before = image.element().getAttribute('src');
      expect(before, 'the image preview rendered a request').toBeTruthy();

      await stub.announceFilesChanged();
      expect(image.element().getAttribute('src')).toBe(before);

      stub.replaceBytes(IMAGE_PATH);
      await stub.announceFilesChanged();

      await expect.element(image).not.toHaveAttribute('src', before ?? '');
      expectSameAssetRequest(before ?? '', image.element().getAttribute('src') ?? '', IMAGE_PATH);
    });

    test('its text preview shows the new contents once the listing reports the change, and reads nothing new while it is unchanged', async () => {
      const { container } = renderWithI18n(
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
