import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { PageListProvider, usePageList } from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { syncedFolderActive } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { File } from './File';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const LISTED_SIZES: Readonly<Record<string, number>> = {
  'data/over-cap.json': ASSET_TEXT_MAX_BYTES + 1,
  'data/at-cap.json': ASSET_TEXT_MAX_BYTES,
  'data/small.json': 100 * 1024,
  'data/Cargo.lock': 2 * 1024 * 1024,
  'data/settings.toml': 3 * 1024 * 1024,
  'data/archive.zip': 50 * 1024 * 1024,
};

const originalFetch = globalThis.fetch;

const LISTED_TEXT_DOCUMENT = 'report.csv';

function serveListing(): void {
  __resetDocumentListInflightForTests();
  listBrainEntries.mockImplementation(async () =>
    listingOf([
      ...Object.entries(LISTED_SIZES).map(([path, size]) => ({
        kind: 'asset',
        path,
        docExt: path.slice(path.lastIndexOf('.')),
        assetExt: path.slice(path.lastIndexOf('.') + 1),
        size,
        modified: '2026-10-01T00:00:00.000Z',
      })),
      {
        kind: 'document',
        documentPath: LISTED_TEXT_DOCUMENT,
        docExt: '',
        title: LISTED_TEXT_DOCUMENT,
        size: 9,
        modified: '2026-10-01T00:00:00.000Z',
      },
    ]),
  );
  globalThis.fetch = (() =>
    Promise.resolve(new Response('not stubbed', { status: 404 }))) as typeof globalThis.fetch;
}

function ListingLoaded() {
  return usePageList().assetPaths.size > 0 ? <span data-testid="listing-loaded" /> : null;
}

type CardClick =
  | { readonly kind: 'opened'; readonly url: string }
  | { readonly kind: 'downloaded'; readonly href: string | null; readonly name: string };

async function clickCard(src: string): Promise<CardClick> {
  serveListing();
  render(
    <PageListProvider>
      <ListingLoaded />
      <File src={src} />
    </PageListProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('listing-loaded')).not.toBeNull());
  const outcomes: CardClick[] = [];
  const open = vi.spyOn(window, 'open').mockImplementation((url) => {
    outcomes.push({ kind: 'opened', url: String(url) });
    return null;
  });
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    outcomes.push({ kind: 'downloaded', href: this.getAttribute('href'), name: this.download });
  });
  try {
    fireEvent.click(screen.getByRole('link'));
  } finally {
    open.mockRestore();
    anchorClick.mockRestore();
  }
  expect(outcomes, 'the card click did exactly one thing').toHaveLength(1);
  return outcomes[0] as CardClick;
}

afterEach(() => {
  cleanup();
  toast.clearAll();
  globalThis.fetch = originalFetch;
  listBrainEntries.mockReset();
  __resetDocumentListInflightForTests();
  window.history.replaceState(null, '', '/');
});

describe('cloud: clicking a file card for an inline text type', () => {
  test('a json over the 1 MB text-viewer cap downloads as an attachment instead of opening', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    expect(await clickCard('/data/over-cap.json')).toEqual({
      kind: 'downloaded',
      href: '/v1/brains/p1/assets/download?path=%2Fdata%2Fover-cap.json&disposition=attachment&filename=over-cap.json',
      name: 'over-cap.json',
    });
  });

  test('a lock or toml file over the cap downloads too', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    expect(await clickCard('/data/Cargo.lock')).toMatchObject({
      kind: 'downloaded',
      name: 'Cargo.lock',
    });
    cleanup();
    expect(await clickCard('/data/settings.toml')).toMatchObject({
      kind: 'downloaded',
      name: 'settings.toml',
    });
  });

  test('a json at exactly the cap, or well under it, opens as before', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    expect(await clickCard('/data/at-cap.json')).toEqual({
      kind: 'opened',
      url: '/v1/brains/p1/assets/download?path=%2Fdata%2Fat-cap.json',
    });
    cleanup();
    expect(await clickCard('/data/small.json')).toEqual({
      kind: 'opened',
      url: '/v1/brains/p1/assets/download?path=%2Fdata%2Fsmall.json',
    });
  });

  test('a large file of a type that is not inline text opens as before', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    expect(await clickCard('/data/archive.zip')).toEqual({
      kind: 'opened',
      url: '/v1/brains/p1/assets/download?path=%2Fdata%2Farchive.zip',
    });
  });

  test('a json the listing does not report opens as before', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    expect(await clickCard('/elsewhere/unlisted.json')).toEqual({
      kind: 'opened',
      url: '/v1/brains/p1/assets/download?path=%2Felsewhere%2Funlisted.json',
    });
  });
});

describe('local: clicking a file card for an inline text type', () => {
  test('a json over the cap downloads the file under its name instead of opening', async () => {
    expect(await clickCard('/data/over-cap.json')).toEqual({
      kind: 'downloaded',
      href: '/data/over-cap.json',
      name: 'over-cap.json',
    });
  });

  test('a small json opens as before', async () => {
    expect(await clickCard('/data/small.json')).toEqual({
      kind: 'opened',
      url: '/data/small.json',
    });
  });
});

interface SyncedChip {
  readonly host: DesktopCloudHost;
  readonly tabs: string[];
  readonly chip: HTMLElement;
}

async function renderSyncedChip(src: string): Promise<SyncedChip> {
  const host = installDesktopCloudHost({ bound: true, agent: 'running' });
  const tabs: string[] = [];
  const open = vi.spyOn(window, 'open').mockImplementation((url) => {
    tabs.push(String(url));
    return null;
  });
  onTestFinished(() => {
    open.mockRestore();
    host.uninstall();
  });
  serveListing();
  render(
    <PageListProvider>
      <BaseToaster />
      <ListingLoaded />
      <File src={src} />
    </PageListProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('listing-loaded')).not.toBeNull());
  await waitFor(() => expect(syncedFolderActive()).toBe(true));
  return { host, tabs, chip: screen.getByRole('link') };
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Cloud Desktop with folder sync running: clicking a file card', () => {
  test('opens the synced copy in its default app and downloads nothing', async () => {
    const { host, tabs, chip } = await renderSyncedChip('/data/archive.zip');

    fireEvent.click(chip);

    await waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'data/archive.zip' }]),
    );
    await nextTask();
    expect({ downloads: host.downloads, tabs }).toEqual({ downloads: [], tabs: [] });
  });

  test('a card whose file is a code, config or data document opens the synced copy of that document', async () => {
    const { host, tabs, chip } = await renderSyncedChip(`/${LISTED_TEXT_DOCUMENT}`);

    fireEvent.click(chip);

    await waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'document', documentPath: LISTED_TEXT_DOCUMENT }]),
    );
    await nextTask();
    expect({ downloads: host.downloads, tabs }).toEqual({ downloads: [], tabs: [] });
  });

  test('a card whose text file is a stored file still opens the synced copy of that file', async () => {
    const { host, chip } = await renderSyncedChip('/data/small.json');

    fireEvent.click(chip);

    await waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'data/small.json' }]),
    );
  });

  test.each(['extension-blocked', 'not-a-file'] as const)(
    'refused as %s, it opens nothing, as the local file card does',
    async (reason) => {
      const { host, tabs, chip } = await renderSyncedChip('/data/archive.zip');
      host.answerSyncedOpen({ ok: false, reason });

      fireEvent.click(chip);

      await waitFor(() =>
        expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'data/archive.zip' }]),
      );
      await nextTask();
      expect({ downloads: host.downloads, tabs, revealed: host.syncedReveals }).toEqual({
        downloads: [],
        tabs: [],
        revealed: [],
      });
    },
  );
});
