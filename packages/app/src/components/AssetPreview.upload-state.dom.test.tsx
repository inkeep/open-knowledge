import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';

let listing: PageList | null = null;

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    useOptionalPageList: () => listing,
  };
});

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({
    merged: null,
    projectLocalSynced: true,
    projectLocalBinding: null,
  }),
}));

vi.doMock('@/editor/components/Pdf', () => ({
  PdfViewer: (props: { url?: string }) => <div data-testid="pdf-stub" data-src={props.url} />,
}));

const { AssetPreview } = await import('./AssetPreview');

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
    const { container } = render(<AssetPreview assetPath="assets/clip.mp4" mediaKind="video" />);

    expect(screen.getByTestId('asset-upload-placeholder').textContent).toBe('Uploading');
    expect(container.querySelector('video')).toBeNull();
  });

  test('a ready image previews its bytes', () => {
    seedListing([['assets/other.png', 'uploading']]);
    const { container } = render(<AssetPreview assetPath="assets/pic.png" mediaKind="image" />);

    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      '/v1/brains/local/assets/download?path=assets%2Fpic.png',
    );
  });
});

expectPageListDoublesToConform('useOptionalPageList');
