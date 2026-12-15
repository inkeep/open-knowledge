import { HocuspocusProvider } from '@hocuspocus/provider';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ListedAssetReplaceStub } from './listed-asset-replace.test-helper';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('@/components/listed-asset-replace.test-helper')).brainListingFake,
);

const { PageHeader } = await import('./PageHeader');
const { PageListProvider } = await import('./PageListContext');
const { expectSameAssetRequest, REPLACE_MODES, stubListedAssetReplace } = await import(
  './listed-asset-replace.test-helper'
);

const COVER = 'assets/cover.png';
const ICON = 'assets/icon.png';
const providers: HocuspocusProvider[] = [];

function pageWithCoverAndIcon(): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: 'ws://localhost:1/collab',
    name: `replaced-cover-${providers.length}`,
  });
  providers.push(provider);
  provider.document.transact(() => {
    provider.document
      .getText('source')
      .insert(0, `---\ncover: /${COVER}\nicon: /${ICON}\n---\n\nBody\n`);
  });
  return provider;
}

interface HeaderImage {
  readonly name: string;
  readonly path: string;
  readonly requestUrl: (container: HTMLElement) => string | null;
}

const HEADER_IMAGES: HeaderImage[] = [
  {
    name: 'cover',
    path: COVER,
    requestUrl: (container) =>
      container.querySelector('[data-testid="page-header-cover"] img')?.getAttribute('src') ?? null,
  },
  {
    name: 'icon',
    path: ICON,
    requestUrl: (container) =>
      container.querySelector('[data-testid="page-header-icon"] img')?.getAttribute('src') ?? null,
  },
];

describe.each(REPLACE_MODES)(
  '%s: a page header image whose bytes are replaced under the same path',
  (mode) => {
    let stub: ListedAssetReplaceStub;

    beforeEach(() => {
      stub = stubListedAssetReplace(mode, { [COVER]: '', [ICON]: '' });
    });

    afterEach(() => {
      cleanup();
      stub.uninstall();
      for (const provider of providers.splice(0)) provider.destroy();
    });

    test.each(HEADER_IMAGES)(
      'the page $name requests the new bytes of the same asset once the listing reports them, and nothing new while they are unchanged',
      async (image) => {
        const { container } = render(
          <PageListProvider>
            <PageHeader provider={pageWithCoverAndIcon()} />
          </PageListProvider>,
        );
        await stub.announceFilesChanged();
        const before = image.requestUrl(container);
        expect(before, `the page ${image.name} rendered a request`).not.toBeNull();

        await stub.announceFilesChanged();
        expect(
          image.requestUrl(container),
          'a re-read with unchanged bytes keeps the request',
        ).toBe(before);

        stub.replaceBytes(image.path);
        await stub.announceFilesChanged();

        await waitFor(() =>
          expect(
            image.requestUrl(container),
            `page ${image.name} request after the bytes changed`,
          ).not.toBe(before),
        );
        expectSameAssetRequest(before ?? '', image.requestUrl(container) ?? '', image.path);
      },
    );
  },
);
