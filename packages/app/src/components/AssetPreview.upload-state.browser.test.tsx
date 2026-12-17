import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';

import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AssetPreview } from './AssetPreview';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
let listing: PageList | null = null;

vi.mock(import('@/components/PageListContext'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useOptionalPageList: () => listing,
  };
});

function seedListing(states: [string, 'uploading' | 'incomplete'][]) {
  listing = pageListDouble({
    assetPaths: new Set(states.map(([path]) => path)),
    uploadStates: new Map(states),
  });
}

beforeEach(() => {
  listing = null;
});

afterEach(cleanup);

describe('AssetPreview shows the upload state of the previewed path', () => {
  test('an uploading video shows "Uploading" and no player', () => {
    seedListing([['assets/clip.mp4', 'uploading']]);
    const { container } = renderWithI18n(
      <AssetPreview assetPath="assets/clip.mp4" mediaKind="video" />,
    );

    expect(screen.getByTestId('asset-upload-placeholder').textContent).toBe('Uploading');
    expect(container.querySelector('video')).toBeNull();
  });

  test('a ready image previews its bytes', async ({ onTestFinished }) => {
    await commands.servePathBytes({
      pathname: '/v1/brains/local/assets/download',
      contentType: 'image/png',
      body: { base64: PNG },
    });
    onTestFinished(() => commands.stopServingPathBytes());
    seedListing([['assets/other.png', 'uploading']]);
    const { container } = renderWithI18n(
      <AssetPreview assetPath="assets/pic.png" mediaKind="image" />,
    );

    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      '/v1/brains/local/assets/download?path=assets%2Fpic.png',
    );
    await expect.element(page.getByRole('img')).toHaveProperty('naturalWidth', 1);
  });
});

expectPageListDoublesToConform('useOptionalPageList');
