import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { bindSystemChannel } from '@/lib/system-channel-liveness';
import { PageListProvider, PUSH_REFRESH_COALESCE_MS, usePageList } from './PageListContext';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries: vi.fn<typeof import('@/lib/brain-listing').listBrainEntries>(),
}));
vi.mock(import('@/lib/brain-listing'), async (importOriginal) => ({
  ...(await importOriginal()),
  listBrainEntries,
}));

await loadBrainListing();

function listings(): number {
  return listBrainEntries.mock.calls.length;
}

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

function visibilityChanges() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  onTestFinished(() => visibility.mockRestore());
  return (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  };
}

async function settle(action: () => void) {
  await act(async () => {
    action();
    await vi.advanceTimersByTimeAsync(PUSH_REFRESH_COALESCE_MS);
    await vi.runOnlyPendingTimersAsync();
  });
}

async function mountLoaded() {
  const setVisibility = visibilityChanges();
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  expect((await screen.findByText('a')).dataset.loading).toBe('false');
  expect(listings()).toBe(1);
  listBrainEntries.mockClear();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  return () => {
    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    setVisibility('visible');
    window.dispatchEvent(new Event('focus'));
  };
}

beforeEach(() => {
  listBrainEntries.mockResolvedValue(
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
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  listBrainEntries.mockReset();
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
});

describe('the page list when the tab is resumed', () => {
  test('while the system socket stays live, tab switches and focus never refetch the project listing', async () => {
    const socket = { connected: true };
    const channel = bindSystemChannel(() => socket.connected);
    onTestFinished(channel.release);
    channel.live();
    const returnToTab = await mountLoaded();

    for (let switches = 0; switches < 5; switches += 1) await settle(returnToTab);
    await settle(() => window.dispatchEvent(new Event('focus')));

    expect(listings()).toBe(0);
  });

  test('a socket that dropped refreshes the page list exactly once, when it resyncs', async () => {
    const socket = { connected: true };
    const channel = bindSystemChannel(() => socket.connected);
    onTestFinished(channel.release);
    channel.live();
    const returnToTab = await mountLoaded();

    socket.connected = false;
    await settle(returnToTab);
    expect(listings()).toBe(0);

    await settle(() => {
      socket.connected = true;
      channel.live();
      emitDocumentsChanged([...RESYNC_CHANNELS]);
    });
    expect(listings()).toBe(1);

    await settle(returnToTab);

    expect(listings()).toBe(1);
  });

  test('a page list loaded before the socket synced is refetched once on the next return', async () => {
    const socket = { connected: false };
    const channel = bindSystemChannel(() => socket.connected);
    onTestFinished(channel.release);
    const returnToTab = await mountLoaded();
    socket.connected = true;
    channel.live();

    await settle(returnToTab);
    await settle(returnToTab);

    expect(listings()).toBe(1);
  });

  test('without a system socket one tab switch refreshes the page list once, not once per event', async () => {
    const returnToTab = await mountLoaded();

    await settle(returnToTab);

    expect(listings()).toBe(1);
  });
});
