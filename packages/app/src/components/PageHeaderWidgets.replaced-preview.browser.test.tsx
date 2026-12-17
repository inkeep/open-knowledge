import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  expectSameAssetRequest,
  type ListedAssetReplaceStub,
  REPLACE_MODES,
  stubListedAssetReplace,
} from './listed-asset-replace.test-helper';
import { PageCoverWidget, PageIconWidget } from './PageHeaderWidgets';
import { PageListProvider } from './PageListContext';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('@/components/listed-asset-replace.test-helper')).brainListingFake,
);
await loadBrainListing();

const ICON = 'assets/icon.png';
const COVER = 'assets/cover.png';

interface WidgetPreview {
  readonly name: string;
  readonly path: string;
  readonly widget: ReactNode;
  readonly requestUrl: (container: HTMLElement) => string | null;
}

const PREVIEWS: WidgetPreview[] = [
  {
    name: 'icon',
    path: ICON,
    widget: <PageIconWidget keyName="icon" value={`/${ICON}`} onCommit={() => {}} />,
    requestUrl: (container) =>
      container.querySelector('[data-testid="page-icon-preview"] img')?.getAttribute('src') ?? null,
  },
  {
    name: 'cover',
    path: COVER,
    widget: <PageCoverWidget keyName="cover" value={`/${COVER}`} onCommit={() => {}} />,
    requestUrl: (container) =>
      container.querySelector('[data-testid="page-cover-preview"] img')?.getAttribute('src') ??
      null,
  },
];

describe.each(REPLACE_MODES)(
  '%s: a property-panel image preview whose bytes are replaced under the same path',
  (mode) => {
    let stub: ListedAssetReplaceStub;

    beforeEach(() => {
      stub = stubListedAssetReplace(mode, { [ICON]: '', [COVER]: '' });
    });

    afterEach(() => {
      cleanup();
      stub.uninstall();
    });

    test.each(PREVIEWS)(
      'the $name widget preview requests the new bytes of the same asset once the listing reports them, and nothing new while they are unchanged',
      async (preview) => {
        const { container } = render(<PageListProvider>{preview.widget}</PageListProvider>);
        await stub.announceFilesChanged();
        const before = preview.requestUrl(container);
        expect(before, `the ${preview.name} widget rendered a preview request`).not.toBeNull();

        await stub.announceFilesChanged();
        expect(
          preview.requestUrl(container),
          'a re-read with unchanged bytes keeps the request',
        ).toBe(before);

        stub.replaceBytes(preview.path);
        await stub.announceFilesChanged();

        await waitFor(() =>
          expect(
            preview.requestUrl(container),
            `${preview.name} widget preview request after the bytes changed`,
          ).not.toBe(before),
        );
        expectSameAssetRequest(before ?? '', preview.requestUrl(container) ?? '', preview.path);
      },
    );
  },
);
