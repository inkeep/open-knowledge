import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';

vi.doMock('@/editor/page-list-cache', () => ({
  shownSoleDocument: () => null,
  onPageListRefreshRequested: () => () => {},
  subscribeDocumentIndex: () => () => {},
  beginPageListRefresh: () => 1,
  buildPageIconsIndex: () => new Map<string, string>(),
  buildPagesBySlugIndex: () => new Map<string, string>(),
  buildPagesByBasenameIndex: () => new Map<string, string>(),
  cancelScheduledPageListRefresh: () => {},
  endPageListRefresh: () => {},
  publishPageListRefreshOutcome: () => {},
  schedulePageListRefresh: () => {},
  setPageListCache: () => {},
}));

const listBrainEntries = vi.fn(async (_query: BrainListingQuery, _signal?: AbortSignal) =>
  listingOf([
    {
      kind: 'document',
      documentPath: 'a',
      title: 'a',
      size: 1,
      modified: '2026-01-01T00:00:00.000Z',
    },
  ]),
);
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

function listings(): number {
  return listBrainEntries.mock.calls.length;
}

const { PageListProvider, PUSH_REFRESH_COALESCE_MS, usePageList } = await import(
  './PageListContext'
);
const { emitDocumentsChanged } = await import('@/lib/documents-events');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { bindSystemChannel } = await import('@/lib/system-channel-liveness');

const RESYNC_CHANNELS = [
  'files',
  'backlinks',
  'graph',
  'local-targets',
  'sync-status',
  'comments',
] as const;

function Probe() {
  const { loading, pages } = usePageList();
  return <output data-loading={loading}>{[...pages].sort().join(',')}</output>;
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
}

function returnToTab(): void {
  window.dispatchEvent(new Event('blur'));
  setVisibility('hidden');
  setVisibility('visible');
  window.dispatchEvent(new Event('focus'));
}

async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, PUSH_REFRESH_COALESCE_MS + 100));
}

async function mountLoaded(): Promise<void> {
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await waitFor(() => expect(screen.getByRole('status').dataset.loading).toBe('false'));
  await settled();
  listBrainEntries.mockClear();
}

beforeEach(() => {
  listBrainEntries.mockClear();
  __resetDocumentListInflightForTests();
});

afterEach(() => {
  cleanup();
  setVisibility('visible');
});

describe('the page list when the tab is resumed', () => {
  test('while the system socket stays live, tab switches and focus never refetch the project listing', async () => {
    const socket = { connected: true };
    const channel = bindSystemChannel(() => socket.connected);
    channel.live();
    await mountLoaded();

    for (let switches = 0; switches < 5; switches += 1) returnToTab();
    window.dispatchEvent(new Event('focus'));
    await settled();

    expect(listings()).toBe(0);
    channel.release();
  });

  test('a socket that dropped refreshes the page list exactly once, when it resyncs', async () => {
    const socket = { connected: true };
    const channel = bindSystemChannel(() => socket.connected);
    channel.live();
    await mountLoaded();

    socket.connected = false;
    returnToTab();
    await settled();
    socket.connected = true;
    channel.live();
    emitDocumentsChanged([...RESYNC_CHANNELS]);
    await settled();
    returnToTab();
    await settled();

    expect(listings()).toBe(1);
    channel.release();
  });

  test('a page list loaded before the socket synced is refetched once on the next return', async () => {
    const socket = { connected: false };
    const channel = bindSystemChannel(() => socket.connected);
    await mountLoaded();
    socket.connected = true;
    channel.live();

    returnToTab();
    await settled();
    returnToTab();
    await settled();

    expect(listings()).toBe(1);
    channel.release();
  });

  test('without a system socket one tab switch refreshes the page list once, not once per event', async () => {
    await mountLoaded();

    returnToTab();
    await settled();

    expect(listings()).toBe(1);
  });
});
