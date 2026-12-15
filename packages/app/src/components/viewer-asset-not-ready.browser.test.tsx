import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const listingListeners = new Set<() => void>();
let listing: PageList | null = null;

function showListing(next: PageList | null): void {
  listing = next;
  for (const listener of listingListeners) listener();
}

function subscribeToListing(listener: () => void): () => void {
  listingListeners.add(listener);
  return () => listingListeners.delete(listener);
}

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  const { useSyncExternalStore } = await import('react');
  return {
    ...actual,
    useOptionalPageList: () => useSyncExternalStore(subscribeToListing, () => listing),
  };
});

const { TextViewer } = await import('./TextViewer.tsx');
const { AssetPreview } = await import('./AssetPreview.tsx');

const originalFetch = globalThis.fetch;

function serve(answer: () => Response): void {
  globalThis.fetch = ((input: RequestInfo | URL) =>
    Promise.resolve(
      assetRoutePath(input) === null ? new Response('Not found', { status: 404 }) : answer(),
    )) as typeof globalThis.fetch;
}

function placeholderState(container: HTMLElement): string | null {
  return (
    container
      .querySelector('[data-testid="asset-upload-placeholder"]')
      ?.getAttribute('data-upload-state') ?? null
  );
}

async function shownReadError(container: HTMLElement, fileName: string): Promise<void> {
  await expect.element(page.getByText(`Couldn't load ${fileName}`)).toBeInTheDocument();
  expect(container.querySelector('[data-text-viewer-state="error"]')).not.toBeNull();
}

beforeEach(() => {
  showListing(null);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('TextViewer on a text read that answers 409', () => {
  test('the conflict is a load error, not an upload placeholder', async () => {
    serve(
      () =>
        new Response(
          JSON.stringify({
            type: 'urn:openknowledge:error:asset-not-ready',
            title: 'Asset not ready',
            status: 409,
            state: 'incomplete',
          }),
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
    );
    const { container } = renderWithI18n(
      <TextViewer assetPath="notes/log.txt" fileName="log.txt" extension="txt" />,
    );
    await shownReadError(container, 'log.txt');
    await expect
      .element(page.getByText('Something went wrong opening this file (HTTP 409).'))
      .toBeInTheDocument();
    expect(placeholderState(container)).toBeNull();
  });
});

describe('AssetPreview reads again once the listing learns the path', () => {
  test('a preview opened before its listing refresh shows the read failure, then the text', async () => {
    let answer: () => Response = () => new Response('Asset not found.', { status: 404 });
    serve(() => answer());
    showListing(pageListDouble());
    const { container } = renderWithI18n(
      <AssetPreview assetPath="notes/log.txt" mediaKind="text" />,
    );
    await shownReadError(container, 'log.txt');
    expect(container.textContent).toContain('could not be found');

    answer = () => new Response('first line');
    act(() => showListing(pageListDouble({ assetPaths: new Set(['notes/log.txt']) })));
    await expect.element(page.getByRole('textbox')).toHaveTextContent('first line');
    await expect
      .poll(() => container.querySelector('[data-text-viewer-state="loaded"]'))
      .not.toBeNull();
    expect(container.textContent).toContain('first line');
    expect(placeholderState(container)).toBeNull();
  });
});

expectPageListDoublesToConform('useOptionalPageList');
