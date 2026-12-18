import { ARRIVING_ASSET_LINK_GRACE_MS } from '@inkeep/openknowledge-core';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

const listingRequests: ((listed: readonly string[], texts: readonly string[]) => void)[] = [];

const listBrainEntries = vi.fn(
  (_query: BrainListingQuery, _signal?: AbortSignal) =>
    new Promise<BrainListing>((resolve) => {
      listingRequests.push((listed, texts) =>
        resolve(listingOf([...listed.map(assetRow), ...texts.map(textDocumentRow)])),
      );
    }),
);
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { loadBrainListing } = await import('@/lib/brain-listing-loader');
await loadBrainListing();
const { PageListProvider, PUSH_REFRESH_COALESCE_MS } = await import('@/components/PageListContext');
const { __resetDocumentListInflightForTests, fetchDocumentListShared } = await import(
  '@/lib/documents-fetch'
);
const { emitDocumentsChanged } = await import('@/lib/documents-events');
const {
  noteArrivedAssetLinks,
  noteSettledAssetUploads,
  resetArrivingAssetLinks,
  useSettledAssetRows,
} = await import('@/lib/arriving-asset-links');
const { BareImg } = await import('./Image');
const { File: FileBlock } = await import('./File');

const FRESH = 'fresh.png';

const FRESH_TEXT = 'fresh.csv';

function textDocumentRow(documentPath: string) {
  return {
    kind: 'document' as const,
    documentPath,
    docExt: '',
    title: documentPath,
    size: 5,
    modified: '2026-01-01T00:00:00.000Z',
  };
}

function assetRow(path: string) {
  return {
    kind: 'asset' as const,
    documentPath: path,
    path,
    docExt: '.png',
    assetExt: '.png',
    mediaKind: 'image',
    size: 5,
    modified: '2026-01-01T00:00:00.000Z',
    isSymlink: false,
    targetPath: null,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function elapse(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

async function answerListing(
  listed: readonly string[],
  texts: readonly string[] = [],
): Promise<void> {
  const answer = listingRequests.shift();
  if (answer === undefined) throw new Error('no listing request is waiting for an answer');
  answer(listed, texts);
  await flush();
}

function Page({ link }: { link: boolean }) {
  return <PageListProvider>{link ? <BareImg src={`/${FRESH}`} alt="" /> : null}</PageListProvider>;
}

async function openPage(link: boolean, listed: readonly string[] = []) {
  const view = render(<Page link={link} />);
  await flush();
  expect(listingRequests).toHaveLength(1);
  await answerListing(listed);
  return view;
}

async function linkArrives(view: ReturnType<typeof render>): Promise<void> {
  act(() => noteArrivedAssetLinks([FRESH]));
  view.rerender(<Page link />);
  await flush();
}

function shown(): 'uploading' | 'not-found' | 'image' | 'nothing' {
  const placeholder = document.querySelector('[data-testid="asset-upload-placeholder"]');
  if (placeholder !== null) return placeholder.getAttribute('data-upload-state') as 'uploading';
  if (document.querySelector('[data-image-error-kind="not-found"]') !== null) return 'not-found';
  return document.querySelector('img') === null ? 'nothing' : 'image';
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  __resetDocumentListInflightForTests();
  listingRequests.length = 0;
  listBrainEntries.mockClear();
});

afterEach(() => {
  cleanup();
  resetArrivingAssetLinks();
  vi.useRealTimers();
});

describe('in a cloud project, an asset link that arrives in a page change before the listing knows its path', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  test('shows Uploading until a listing fetched after the change still lacks it, plus the grace, then not found', async () => {
    const view = await openPage(false);

    await linkArrives(view);
    expect(shown()).toBe('uploading');

    await elapse(PUSH_REFRESH_COALESCE_MS);
    expect(listingRequests).toHaveLength(1);
    await answerListing([]);
    expect(shown()).toBe('uploading');

    await elapse(ARRIVING_ASSET_LINK_GRACE_MS - 1);
    expect(shown()).toBe('uploading');

    await elapse(1);
    expect(shown()).toBe('not-found');
  });

  test('shows the image once a listing fetched after the change includes the path', async () => {
    const view = await openPage(false);

    await linkArrives(view);
    expect(shown()).toBe('uploading');

    await elapse(PUSH_REFRESH_COALESCE_MS);
    await answerListing([FRESH]);
    expect(shown()).toBe('image');

    await elapse(ARRIVING_ASSET_LINK_GRACE_MS);
    expect(shown()).toBe('image');
  });

  test('a link whose path the listing already holds in another case renders the image at once', async () => {
    const view = await openPage(false, ['Fresh.png']);

    await linkArrives(view);

    expect(shown()).toBe('image');
  });

  test('a listing already in flight when the link arrives does not start the grace', async () => {
    const view = await openPage(false);
    act(() => emitDocumentsChanged(['files']));
    await elapse(PUSH_REFRESH_COALESCE_MS);
    expect(listingRequests).toHaveLength(1);

    await linkArrives(view);
    await answerListing([]);
    await elapse(ARRIVING_ASSET_LINK_GRACE_MS + PUSH_REFRESH_COALESCE_MS);
    expect(shown()).toBe('uploading');

    expect(listingRequests).toHaveLength(1);
    await answerListing([]);
    await elapse(ARRIVING_ASSET_LINK_GRACE_MS);
    expect(shown()).toBe('not-found');
  });

  test('a listing another view started before the change does not confirm it, and the page lists again for itself', async () => {
    const view = await openPage(false);
    const sidebarListing = fetchDocumentListShared();
    await flush();
    expect(listingRequests).toHaveLength(1);

    await linkArrives(view);
    await elapse(PUSH_REFRESH_COALESCE_MS);
    expect(listingRequests).toHaveLength(2);
    await answerListing([]);
    await sidebarListing;
    await elapse(ARRIVING_ASSET_LINK_GRACE_MS);
    expect(shown()).toBe('uploading');

    await answerListing([]);
    await elapse(ARRIVING_ASSET_LINK_GRACE_MS);
    expect(shown()).toBe('not-found');
  });
});

describe('in a cloud project, a file link to a text document that arrives before the listing knows it', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  function FilePage({ link }: { link: boolean }) {
    return (
      <PageListProvider>{link ? <FileBlock src={`/${FRESH_TEXT}`} /> : null}</PageListProvider>
    );
  }

  function fileShown(): 'uploading' | 'file' | 'nothing' {
    if (document.querySelector('[data-testid="asset-upload-placeholder"]') !== null)
      return 'uploading';
    return document.querySelector('a.ok-file-attachment') === null ? 'nothing' : 'file';
  }

  test('shows the file as soon as a listing fetched after the change holds the document', async () => {
    const view = render(<FilePage link={false} />);
    await flush();
    expect(listingRequests).toHaveLength(1);
    await answerListing([]);

    act(() => noteArrivedAssetLinks([FRESH_TEXT]));
    view.rerender(<FilePage link />);
    await flush();
    expect(fileShown()).toBe('uploading');

    await elapse(PUSH_REFRESH_COALESCE_MS);
    await answerListing([], [FRESH_TEXT]);
    expect(fileShown()).toBe('file');
  });
});

describe('in a cloud project, the sidebar row kept for an upload this window saw settle', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  test('stays until a listing fetched after the settle has answered, plus the grace', async () => {
    const rows = renderHook(() => useSettledAssetRows(), { wrapper: PageListProvider });
    await flush();
    expect(listingRequests).toHaveLength(1);
    await answerListing([]);

    act(() => noteSettledAssetUploads([FRESH], FRESH));
    expect([...rows.result.current]).toEqual([FRESH]);

    await elapse(PUSH_REFRESH_COALESCE_MS);
    expect(listingRequests).toHaveLength(1);
    await answerListing([FRESH]);
    await elapse(ARRIVING_ASSET_LINK_GRACE_MS - 1);
    expect([...rows.result.current]).toEqual([FRESH]);

    await elapse(1);
    expect([...rows.result.current]).toEqual([]);
  });
});

describe('an asset link that arrives in a page change in a project without a cloud', () => {
  test('shows not found at once when the listing lacks its path, as at first render', async () => {
    const view = await openPage(false);

    await linkArrives(view);

    expect(shown()).toBe('not-found');
    await elapse(PUSH_REFRESH_COALESCE_MS);
    expect(listingRequests).toHaveLength(0);
  });
});

describe('an asset link already in the page when it first renders', () => {
  test('shows not found at once when the listing lacks its path, as before', async () => {
    await openPage(true);

    expect(shown()).toBe('not-found');
    await elapse(PUSH_REFRESH_COALESCE_MS);
    expect(listingRequests).toHaveLength(0);
  });

  test('shows the image when the listing has its path', async () => {
    await openPage(true, [FRESH]);

    expect(shown()).toBe('image');
  });
});
