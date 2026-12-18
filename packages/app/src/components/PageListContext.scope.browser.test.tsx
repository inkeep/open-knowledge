import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { PageListProvider, usePageList } from './PageListContext';

const BRAIN_A_ID = '0a0b0c0d-0000-4000-8000-000000000001';
const BRAIN_B_ID = '0a0b0c0d-0000-4000-8000-000000000002';

const BRAIN_C_ID = '0a0b0c0d-0000-4000-8000-000000000003';
const BRAIN_D_ID = '0a0b0c0d-0000-4000-8000-000000000004';
const BRAIN_E_ID = '0a0b0c0d-0000-4000-8000-000000000005';
const BRAIN_F_ID = '0a0b0c0d-0000-4000-8000-000000000006';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

await loadBrainListing();

let latest: ReturnType<typeof usePageList> | null = null;
function Reader() {
  latest = usePageList();
  return null;
}

afterEach(() => {
  cleanup();
  latest = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  listBrainEntries.mockReset();
  setBrowserBrainId(null);
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
});

test('a brain switch drops the old brain file classes even when the new listing fails', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  listBrainEntries.mockImplementation(async () => {
    if (listBrainEntries.mock.calls.length === 1)
      return listingOf([{ kind: 'asset', path: 'src/a.ts', size: 64, assetClass: 'text' }]);
    throw listingUnreachable();
  });
  render(
    <PageListProvider>
      <Reader />
    </PageListProvider>,
  );
  await waitFor(() => expect(latest?.assetClasses.get('src/a.ts')).toBe('text'));

  await act(async () => setBrowserBrainId(BRAIN_B_ID));

  await waitFor(() => expect(latest?.error).not.toBeNull());
  expect(listBrainEntries).toHaveBeenCalledTimes(2);
  expect(latest?.assetClasses.size).toBe(0);
});

function page(documentPath: string, extra: Record<string, unknown> = {}) {
  return { kind: 'document', documentPath, title: documentPath, docExt: '.md', ...extra };
}

function listed(...entries: unknown[]): BrainListing {
  return listingOf(entries);
}

function heldListing() {
  const { promise, resolve: release, reject: fail } = Promise.withResolvers<BrainListing>();
  return {
    promise,
    release: (listing: BrainListing) => release(listing),
    fail: (error: Error) => fail(error),
  };
}

function listings(): number {
  return listBrainEntries.mock.calls.length;
}

async function settle(): Promise<void> {
  await act(async () => {});
}

function Probe() {
  const { pages, loading } = usePageList();
  return <div data-testid="pages">{loading ? 'loading' : [...pages].join(',')}</div>;
}

test('a page list counts as listed only while the current scope has a successful listing', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  listBrainEntries.mockImplementation(async () => {
    if (listings() === 1) return listed(page('old', { title: 'Page' }));
    throw listingUnreachable();
  });
  render(
    <PageListProvider>
      <Reader />
    </PageListProvider>,
  );
  await waitFor(() => expect(latest?.listed).toBe(true));
  await act(async () => latest?.refetch());
  await waitFor(() => expect(latest?.error).not.toBeNull());
  expect(latest?.listed).toBe(true);
  await act(async () => setBrowserBrainId(BRAIN_B_ID));
  expect(latest?.listed).toBe(false);
  await waitFor(() => expect(latest?.loading).toBe(false));
  expect(latest?.error).not.toBeNull();
  expect(latest?.listed).toBe(false);
  act(() => latest?.addPage('created'));
  expect(latest?.error).not.toBeNull();
  expect(latest?.listed).toBe(false);
});

test('only current-scope failures arm recovery and scope change clears the old backoff', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  setBrowserBrainId(BRAIN_A_ID);
  const old = heldListing();
  let currentOffline = false;
  listBrainEntries.mockImplementation(async () => {
    if (listings() === 1) return old.promise;
    if (currentOffline) throw listingUnreachable('Current project offline');
    return listed(page('current', { title: 'Current' }));
  });
  const view = render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await settle();
  await act(async () => setBrowserBrainId(BRAIN_B_ID));
  await settle();
  expect(screen.getByTestId('pages').textContent).toBe('current');
  await act(async () => old.fail(listingUnreachable('Old project offline')));
  await act(async () => vi.advanceTimersByTime(60_000));
  await settle();
  expect(listings()).toBe(2);
  currentOffline = true;
  await act(async () => setBrowserBrainId(BRAIN_C_ID));
  await settle();
  expect(listings()).toBe(3);
  currentOffline = false;
  await act(async () => window.dispatchEvent(new Event('online')));
  await settle();
  expect(screen.getByTestId('pages').textContent).toBe('current');
  expect(listings()).toBe(4);
  currentOffline = true;
  await act(async () => setBrowserBrainId(BRAIN_D_ID));
  await settle();
  currentOffline = false;
  await act(async () => setBrowserBrainId(BRAIN_E_ID));
  await act(async () => vi.advanceTimersByTime(60_000));
  await settle();
  expect(listings()).toBe(6);
  currentOffline = true;
  await act(async () => setBrowserBrainId(BRAIN_F_ID));
  await settle();
  view.unmount();
  await act(async () => vi.advanceTimersByTime(60_000));
  await settle();
  expect(listings()).toBe(7);
});

test.each([
  { change: 'project switch', rejected: false },
  { change: 'project switch', rejected: true },
])(
  'reloads after $change discards an in-flight listing (rejected: $rejected)',
  async ({ rejected }) => {
    setBrowserBrainId(BRAIN_A_ID);
    const held = heldListing();
    const named = (name: string) =>
      listed(page(name, { docExt: '.mdx', size: 1, modified: '2026-10-01' }));
    listBrainEntries.mockImplementation(async () =>
      listings() === 1 ? held.promise : named('current'),
    );
    render(
      <PageListProvider>
        <Probe />
      </PageListProvider>,
    );
    await waitFor(() => expect(listings()).toBe(1));
    act(() => setBrowserBrainId(BRAIN_B_ID));
    await act(async () => {
      if (rejected) held.fail(new Error('Old scope unavailable'));
      else held.release(named('stale'));
    });
    await waitFor(() => expect(screen.getByTestId('pages').textContent).toBe('current'));
    expect(listings()).toBe(2);
  },
);

test('unmounted providers do not reload a stale scope after a late response', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  const held = heldListing();
  listBrainEntries.mockImplementation(() => held.promise);
  const { unmount } = render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await waitFor(() => expect(listings()).toBe(1));
  unmount();
  setBrowserBrainId(BRAIN_B_ID);
  await act(async () => {
    held.release(listed());
  });
  expect(listings()).toBe(1);
});

test('a new project loads without waiting for the old listing and ignores its late response', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  const old = heldListing();
  listBrainEntries.mockImplementation(async () =>
    listings() === 1 ? old.promise : listed(page('current')),
  );
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await waitFor(() => expect(listings()).toBe(1));
  act(() => setBrowserBrainId(BRAIN_B_ID));
  await waitFor(() => expect(screen.getByTestId('pages').textContent).toBe('current'));
  await act(async () => {
    old.release(listed(page('stale')));
  });
  await waitFor(() => expect(screen.getByTestId('pages').textContent).toBe('current'));
  expect(listings()).toBe(2);
});

test('the old project listing is aborted when the project switches', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  const old = heldListing();
  listBrainEntries.mockImplementation(async () =>
    listings() === 1 ? old.promise : listed(page('current')),
  );
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await waitFor(() => expect(listings()).toBe(1));
  const oldSignal = listBrainEntries.mock.calls[0]?.[1];
  act(() => setBrowserBrainId(BRAIN_B_ID));
  await waitFor(() => expect(screen.getByTestId('pages').textContent).toBe('current'));
  expect(oldSignal?.aborted).toBe(true);
});

function AssetStateProbe() {
  const { assetVersions, uploadStates } = usePageList();
  return (
    <div data-testid="asset-state">
      {`${assetVersions.get('assets/pic.png') ?? 'none'}|${uploadStates.get('assets/up.png') ?? 'none'}`}
    </div>
  );
}

test('a project switch drops the old project asset versions and upload states before the new listing lands', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  const sha = 'a'.repeat(64);
  listBrainEntries.mockImplementation(async () => {
    if (listings() > 1) return new Promise<BrainListing>(() => {});
    return listed(
      { kind: 'asset', path: 'assets/pic.png', sha256: sha },
      { kind: 'asset', path: 'assets/up.png', state: 'uploading' },
    );
  });
  render(
    <PageListProvider>
      <AssetStateProbe />
    </PageListProvider>,
  );
  await waitFor(() =>
    expect(screen.getByTestId('asset-state').textContent).toBe(`${sha}|uploading`),
  );

  await act(async () => setBrowserBrainId(BRAIN_B_ID));
  await settle();

  expect(listings()).toBe(2);
  expect(screen.getByTestId('asset-state').textContent).toBe('none|none');
});
