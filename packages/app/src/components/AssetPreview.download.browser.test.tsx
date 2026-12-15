import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import type { DesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { toast } from '@/lib/toast';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({ merged: null, projectLocalSynced: true, projectLocalBinding: null }),
}));

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { AssetPreview } = await import('./AssetPreview.tsx');
const { BaseToaster } = await import('@/components/ui/base-toast');
const { installDesktopCloudHost } = await import('@/lib/desktop-cloud-host.test-helper');
const { PageListProvider } = await import('./PageListContext.tsx');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { getPageListCache } = await import('@/editor/page-list-cache');
const { syncedFolderActive } = await import('@/lib/synced-folder');

interface StartedDownload {
  readonly href: string | null;
  readonly download: string;
}

function downloadFromPreview(assetPath: string): StartedDownload {
  const started: StartedDownload[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    started.push({ href: this.getAttribute('href'), download: this.download });
  });
  try {
    render(<AssetPreview assetPath={assetPath} mediaKind={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  } finally {
    click.mockRestore();
  }
  expect(started, 'the Download button started exactly one download').toHaveLength(1);
  return started[0] as StartedDownload;
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  toast.clearAll();
  globalThis.fetch = originalFetch;
  listBrainEntries.mockReset();
  __resetDocumentListInflightForTests();
  window.history.replaceState(null, '', '/');
});

describe('asset preview Download button', () => {
  test('a non-media file in a cloud project downloads as an attachment under its real file name', () => {
    window.history.replaceState(null, '', '/projects/p1/');
    expect(downloadFromPreview('exports/Q3 deck.zip')).toEqual({
      href: '/v1/brains/p1/assets/download?path=exports%2FQ3%20deck.zip&disposition=attachment&filename=Q3%20deck.zip',
      download: 'Q3 deck.zip',
    });
  });

  test('a non-media file in a local project downloads the asset route under its real file name', () => {
    expect(downloadFromPreview('docs/report.docx')).toEqual({
      href: '/v1/brains/local/assets/download?path=docs%2Freport.docx',
      download: 'report.docx',
    });
  });

  test('sits beside View as text and Open file', () => {
    render(<AssetPreview assetPath="docs/report.docx" mediaKind={null} />);
    expect(
      screen.getAllByRole('button').map((button) => button.textContent?.trim().toLowerCase()),
    ).toEqual(['view as text', 'open file', 'download']);
  });

  test('a Cloud Desktop window offers only Download, since opening the file would save it too', () => {
    const host = installDesktopCloudHost({ bound: false });
    try {
      render(<AssetPreview assetPath="exports/Q3 deck.zip" mediaKind={null} />);
      expect(
        screen.getAllByRole('button').map((button) => button.textContent?.trim().toLowerCase()),
      ).toEqual(['view as text', 'download']);
    } finally {
      host.uninstall();
    }
  });

  test('a media preview offers no Download button', () => {
    render(<AssetPreview assetPath="clips/intro.mp4" mediaKind="video" />);
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  });
});

describe('a json too large for the text viewer, opened from its preview', () => {
  test('shows the file card, whose Download downloads it instead of opening it in a tab', async () => {
    __resetDocumentListInflightForTests();
    listBrainEntries.mockImplementation(async () =>
      listingOf([
        {
          kind: 'asset',
          path: 'data/export.json',
          docExt: '.json',
          assetExt: 'json',
          size: ASSET_TEXT_MAX_BYTES + 1,
          modified: '2026-10-01T00:00:00.000Z',
        },
      ]),
    );
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (assetRoutePath(input) !== null)
        return Promise.resolve(new Response(new Uint8Array(ASSET_TEXT_MAX_BYTES + 1).fill(0x61)));
      return Promise.resolve(new Response('not stubbed', { status: 404 }));
    }) as typeof globalThis.fetch;

    render(
      <PageListProvider>
        <AssetPreview assetPath="data/export.json" mediaKind="text" />
      </PageListProvider>,
    );
    await vi.waitFor(() =>
      expect(getPageListCache()?.assetSizes?.get('data/export.json')).toBe(
        ASSET_TEXT_MAX_BYTES + 1,
      ),
    );
    const openFile = await screen.findByRole('button', { name: 'Download' });
    const card = openFile.closest('section');
    expect(card?.textContent).toContain('export.json');
    expect(card?.querySelector('[data-text-viewer]')).toBeNull();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();

    const started: StartedDownload[] = [];
    const opened: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      started.push({ href: this.getAttribute('href'), download: this.download });
    });
    const open = vi.spyOn(window, 'open').mockImplementation((url) => {
      opened.push(String(url));
      return null;
    });
    try {
      fireEvent.click(openFile);
      await vi.waitFor(() => expect(started.length + opened.length).toBeGreaterThan(0));
    } finally {
      click.mockRestore();
      open.mockRestore();
    }
    expect({ started, opened }).toEqual({
      started: [
        {
          href: '/v1/brains/local/assets/download?path=data%2Fexport.json',
          download: 'export.json',
        },
      ],
      opened: [],
    });
  });
});

function previewButtons(): (string | undefined)[] {
  return screen.getAllByRole('button').map((button) => button.textContent?.trim().toLowerCase());
}

async function renderSyncedPreview(assetPath: string): Promise<DesktopCloudHost> {
  const host = installDesktopCloudHost({ bound: true, agent: 'running' });
  onTestFinished(() => {
    host.uninstall();
  });
  render(
    <>
      <BaseToaster />
      <AssetPreview assetPath={assetPath} mediaKind={null} />
    </>,
  );
  await vi.waitFor(() => expect(syncedFolderActive()).toBe(true));
  return host;
}

describe('asset preview in a Cloud Desktop window whose folder sync runs', () => {
  test('offers Open file in place of Download, which opens the synced copy and downloads nothing', async () => {
    const host = await renderSyncedPreview('exports/Q3 deck.zip');
    expect(previewButtons()).toEqual(['view as text', 'open file']);

    fireEvent.click(screen.getByRole('button', { name: 'Open file' }));

    await vi.waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'exports/Q3 deck.zip' }]),
    );
    expect(host.downloads).toEqual([]);
  });
});
