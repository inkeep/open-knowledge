import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({ merged: null, projectLocalSynced: true, projectLocalBinding: null }),
}));

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { AssetPreview } = await import('./AssetPreview.tsx');
const { PageListProvider } = await import('./PageListContext.tsx');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { __resetPageListCacheForTests, getPageListCache } = await import('@/editor/page-list-cache');
const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
const { __resetServerCapabilitiesStoreForTests } = await import('@/lib/server-capabilities-store');
const { DESKTOP_CLOUD_ASSET_LINKS, installDesktopCloudHost } = await import(
  '@/lib/desktop-cloud-host.test-helper'
);
const { syncedFolderActive } = await import('@/lib/synced-folder');
await (await import('@/lib/brain-listing-loader')).loadBrainListing();
const { assetRoutePath } = await import('@/test-utils/brain-api-fetch.test-helper');

interface StoredFile {
  readonly path: string;
  readonly size: number;
  readonly body: string;
}

function serveOverEditLimitFile(
  file: StoredFile,
  answerRead: () => Response = () => new Response(file.body),
): void {
  const originalFetch = globalThis.fetch;
  const locationBefore = location.href;
  onTestFinished(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    listBrainEntries.mockReset();
    history.replaceState(null, '', locationBefore);
    setBrowserBrainId(null);
    __resetDocumentListInflightForTests();
    __resetPageListCacheForTests();
    __resetServerCapabilitiesStoreForTests();
  });
  history.replaceState(null, '', '/projects/p1/');
  setBrowserBrainId('p1');
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  listBrainEntries.mockImplementation(async () =>
    listingOf([
      {
        kind: 'asset',
        path: file.path,
        docExt: '',
        assetExt: file.path.slice(file.path.lastIndexOf('.') + 1),
        mediaKind: null,
        size: file.size,
        modified: '2026-10-01T00:00:00.000Z',
        sha256: 'a'.repeat(64),
        assetClass: 'text',
        assetReason: 'over_edit_limit',
      },
    ]),
  );
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const href = input instanceof Request ? input.url : String(input);
    if (assetRoutePath(input) === file.path || href === `${DESKTOP_CLOUD_ASSET_LINKS}${file.path}`)
      return Promise.resolve(answerRead());
    return Promise.resolve(new Response('not stubbed', { status: 404 }));
  }) as typeof globalThis.fetch;
}

async function openPreview(path: string): Promise<HTMLElement> {
  const view = renderWithI18n(
    <TooltipProvider>
      <PageListProvider>
        <AssetPreview assetPath={path} mediaKind={null} />
      </PageListProvider>
    </TooltipProvider>,
  );
  await vi.waitFor(() => expect(getPageListCache()?.assetPaths.has(path)).toBe(true));
  return view.container;
}

interface StartedDownload {
  readonly href: string | null;
  readonly download: string;
}

function clickDownload(): StartedDownload[] {
  const started: StartedDownload[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    started.push({ href: this.getAttribute('href'), download: this.download });
  });
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  } finally {
    click.mockRestore();
  }
  return started;
}

const KIB = 1024;

describe('a stored text file over the 512 KiB editing limit offers the Download its note asks for', () => {
  test.each([
    {
      view: 'text',
      file: {
        path: 'poetry.lock',
        size: Math.round(607.1 * KIB),
        body: `[[package]]\nname = "x"\n${'a'.repeat(Math.round(607.1 * KIB) - 40)}\n`,
      },
      viewer: '[data-text-viewer-state="loaded"] .cm-content',
      href: '/v1/brains/p1/assets/download?path=poetry.lock&disposition=attachment&filename=poetry.lock',
      download: 'poetry.lock',
    },
    {
      view: 'mermaid',
      file: {
        path: 'diagrams/flow.mmd',
        size: 700 * KIB,
        body: `flowchart TD\n  A-->B\n%% ${'a'.repeat(700 * KIB - 40)}\n`,
      },
      viewer: '[data-mermaid-file-viewer-state="loaded"]',
      href: '/v1/brains/p1/assets/download?path=diagrams%2Fflow.mmd&disposition=attachment&filename=flow.mmd',
      download: 'flow.mmd',
    },
    {
      view: 'excalidraw as text',
      file: {
        path: 'boards/plan.excalidraw',
        size: 800 * KIB,
        body: `{"type":"excalidraw","elements":[],"pad":"${'a'.repeat(800 * KIB - 60)}"}`,
      },
      viewer: '[data-text-viewer-state="loaded"] .cm-content',
      href: '/v1/brains/p1/assets/download?path=boards%2Fplan.excalidraw&disposition=attachment&filename=plan.excalidraw',
      download: 'plan.excalidraw',
    },
  ])(
    'in the $view view, Download starts the attachment download',
    async ({ file, viewer, href, download }) => {
      serveOverEditLimitFile(file);
      const container = await openPreview(file.path);
      await waitFor(() => expect(container.querySelector(viewer)).not.toBeNull(), {
        timeout: 10_000,
      });
      expect(screen.getByTestId('stored-file-reason-note').textContent).toContain('Download it');

      expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Open file' })).toBeNull();
      expect(clickDownload()).toEqual([{ href, download }]);
    },
  );

  test.each([
    { view: 'text', path: 'poetry.lock', viewer: 'data-text-viewer' },
    { view: 'mermaid', path: 'diagrams/flow.mmd', viewer: 'data-mermaid-file-viewer' },
  ])(
    "when the $view read fails, the error message's file action is the only one",
    async ({ path, viewer }) => {
      serveOverEditLimitFile(
        { path, size: 600 * KIB, body: '' },
        () => new Response('unavailable', { status: 503 }),
      );
      const container = await openPreview(path);
      const pane = await waitFor(() => {
        const found = container.querySelector(`[${viewer}-state="error"]`);
        if (!(found instanceof HTMLElement)) throw new Error(`no ${viewer} error message yet`);
        return found;
      });

      const fileAction = { name: /^(Download|Open file)$/ };
      expect(screen.getAllByRole('button', fileAction)).toEqual([
        within(pane).getByRole('button', fileAction),
      ]);
    },
  );

  test("when the Mermaid source read fails after the diagram loaded, the error message's file action is the only one", async () => {
    const body = 'flowchart TD\n  A-->B\n';
    let reads = 0;
    serveOverEditLimitFile({ path: 'diagrams/flow.mmd', size: 700 * KIB, body }, () => {
      reads += 1;
      return reads === 1 ? new Response(body) : new Response('unavailable', { status: 503 });
    });
    const container = await openPreview('diagrams/flow.mmd');
    await waitFor(() => {
      if (container.querySelector('[data-mermaid-file-viewer-state="loaded"]') === null)
        throw new Error('no loaded diagram yet');
    });
    expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(1);

    fireEvent.click(screen.getByRole('radio', { name: 'Show source' }));
    const pane = await waitFor(() => {
      const found = container.querySelector('[data-text-viewer-state="error"]');
      if (!(found instanceof HTMLElement)) throw new Error('no source read error yet');
      return found;
    });

    const fileAction = { name: /^(Download|Open file)$/ };
    expect(screen.getAllByRole('button', fileAction)).toEqual([
      within(pane).getByRole('button', fileAction),
    ]);
  });

  test('in the Mermaid source view, Download starts the attachment download', async () => {
    serveOverEditLimitFile({
      path: 'diagrams/flow.mmd',
      size: 700 * KIB,
      body: 'flowchart TD\n  A-->B\n',
    });
    const container = await openPreview('diagrams/flow.mmd');
    await waitFor(() => {
      if (container.querySelector('[data-mermaid-file-viewer-state="loaded"]') === null)
        throw new Error('no loaded diagram yet');
    });

    fireEvent.click(screen.getByRole('radio', { name: 'Show source' }));
    await waitFor(
      () =>
        expect(
          container.querySelector('[data-text-viewer-state="loaded"] .cm-content'),
        ).not.toBeNull(),
      { timeout: 10_000 },
    );
    expect(screen.getByTestId('stored-file-reason-note').textContent).toContain('Download it');

    expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(1);
    expect(clickDownload()).toEqual([
      {
        href: '/v1/brains/p1/assets/download?path=diagrams%2Fflow.mmd&disposition=attachment&filename=flow.mmd',
        download: 'flow.mmd',
      },
    ]);
  });

  test('over the 1 MiB viewer limit, the file card keeps exactly one Download', async () => {
    serveOverEditLimitFile({ path: 'huge.json', size: 2 * 1024 * KIB, body: '[]' });
    await openPreview('huge.json');
    await screen.findByRole('button', { name: 'Download' });
    expect(screen.getByTestId('stored-file-reason-note').textContent).toContain('Download it');

    expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(1);
    expect(clickDownload()).toEqual([
      {
        href: '/v1/brains/p1/assets/download?path=huge.json&disposition=attachment&filename=huge.json',
        download: 'huge.json',
      },
    ]);
  });

  test('with Cloud Desktop folder sync running, the text view offers Download, which saves the Cloud file, and its note changes when sync stops', async () => {
    const host = installDesktopCloudHost({ bound: true, agent: 'running' });
    onTestFinished(() => host.uninstall());
    host.answerDownload({ status: 'cancelled' });
    const size = Math.round(607.1 * KIB);
    serveOverEditLimitFile({
      path: 'poetry.lock',
      size,
      body: `[[package]]\nname = "x"\n${'a'.repeat(size - 40)}\n`,
    });
    const container = await openPreview('poetry.lock');
    await expect.poll(() => syncedFolderActive()).toBe(true);
    await waitFor(
      () =>
        expect(
          container.querySelector('[data-text-viewer-state="loaded"] .cm-content'),
        ).not.toBeNull(),
      { timeout: 10_000 },
    );

    const fileActions = () =>
      screen.getAllByRole('button').map((button) => button.textContent?.trim().toLowerCase());
    const notes = () =>
      [screen.getByTestId('stored-file-reason-note'), screen.getByRole('status')].map(
        (note) => note.textContent ?? '',
      );
    const outsideSyncedFolder = 'Download it to a folder outside your synced folder';
    await expect
      .poll(notes)
      .toEqual([
        expect.stringContaining(outsideSyncedFolder),
        expect.stringContaining(outsideSyncedFolder),
      ]);
    expect(fileActions()).toEqual(['download']);
    const action = screen.getByRole('button', { name: 'Download' });
    action.focus();
    expect(document.activeElement).toBe(action);

    fireEvent.click(action);
    await expect
      .poll(() => host.downloads)
      .toEqual([{ name: 'poetry.lock', source: { host: 'cloud', path: 'poetry.lock' } }]);
    expect(host.syncedOpens).toEqual([]);

    host.setAgent('stopped');
    await expect
      .poll(notes)
      .toEqual([expect.stringContaining('Download it,'), expect.stringContaining('Download it,')]);
    expect(notes().some((note) => note.includes(outsideSyncedFolder))).toBe(false);
    expect(fileActions()).toEqual(['download']);
    expect(document.activeElement).toBe(action);
  });
});
