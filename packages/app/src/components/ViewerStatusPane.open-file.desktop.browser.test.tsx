import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { holdShownLocalBrainServer, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import type { DesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import {
  assetRouteBrainId,
  assetRoutePath,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { TextViewer } = await import('./TextViewer.tsx');
const { MermaidFileViewer } = await import('./MermaidFileViewer.tsx');
const { installDesktopCloudHost } = await import('@/lib/desktop-cloud-host.test-helper');
const { syncedFolderActive } = await import('@/lib/synced-folder');

const LOCAL_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const LOCAL_BRAIN_SERVER = 'http://127.0.0.1:5200';
const CONTENT_ORIGIN = 'https://content.example';

const textReads: string[] = [];
const textReadOrigins: string[] = [];
const textReadBrainIds: (string | null)[] = [];

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function answerTextReads(answer: () => Response): typeof globalThis.fetch {
  return ((input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const path = assetRoutePath(url);
    if (path === null) {
      return Promise.resolve(publicApiError(404, 'NOT_FOUND', 'Not found.'));
    }
    textReads.push(path);
    textReadOrigins.push(url.origin);
    textReadBrainIds.push(assetRouteBrainId(url));
    return Promise.resolve(answer());
  }) as typeof globalThis.fetch;
}

function answerStoredFileReads(): typeof globalThis.fetch {
  return ((input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== CONTENT_ORIGIN) {
      return Promise.resolve(publicApiError(404, 'NOT_FOUND', 'Not found.'));
    }
    textReads.push(url.searchParams.get('path') ?? '');
    return Promise.resolve(new Response(new Uint8Array(ASSET_TEXT_MAX_BYTES + 1)));
  }) as typeof globalThis.fetch;
}

function tooLarge(): Response {
  return new Response(new Uint8Array(ASSET_TEXT_MAX_BYTES + 1).fill(0x61));
}

type OpenAssetSpy = ReturnType<typeof vi.fn>;

function installDesktopBridge(): OpenAssetSpy {
  const openAsset = vi.fn(async (_: string) => ({ ok: true }) as const);
  (window as unknown as { okDesktop: unknown }).okDesktop = {
    windowKind: 'main',
    config: {},
    shell: { openAsset, revealAsset: vi.fn(async (_: string) => ({ ok: true }) as const) },
  };
  installClients(
    createDesktopClients({
      ...createLocalEndpointStandIn().inputs,
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      fetch: (url, init) => globalThis.fetch(url, init),
    }),
  );
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(LOCAL_BRAIN_ID)) },
    server: LOCAL_BRAIN_SERVER,
    name: 'logs',
    folder: '/Users/someone/logs',
  });
  return openAsset;
}

async function findErrorPane(container: HTMLElement, attr: string): Promise<void> {
  await waitFor(() => {
    expect(container.querySelector(`[${attr}-state="error"]`)).not.toBeNull();
  });
}

function openFileControl(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-testid="viewer-open-file"]');
}

const SYNC_STOPS = [
  {
    change: 'folder sync is turned off',
    stop: (host: DesktopCloudHost) => host.setBound(false),
    resume: (host: DesktopCloudHost) => host.setBound(true),
  },
  {
    change: 'the sync agent stops',
    stop: (host: DesktopCloudHost) => host.setAgent('stopped'),
    resume: (host: DesktopCloudHost) => host.setAgent('running'),
  },
] as const;

describe('viewer error pane — "Open file" handoff', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    textReads.length = 0;
    textReadOrigins.length = 0;
    textReadBrainIds.length = 0;
    globalThis.fetch = answerTextReads(tooLarge);
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    switchBrainScope({ brainPath: null });
    delete (window as unknown as { okDesktop?: unknown }).okDesktop;
  });

  test('a too-large read offers the handoff, and it is not an anchor into /api/*', async () => {
    installDesktopBridge();
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/huge.csv" fileName="huge.csv" extension="csv" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(container.textContent).toContain('too large to open in the built-in text editor');
    expect(textReads).toEqual(['logs/huge.csv']);
    expect(textReadOrigins).toEqual([LOCAL_BRAIN_SERVER]);
    const control = openFileControl(container);
    expect(control).not.toBeNull();
    expect(container.querySelector('a[href*="/api/"]')).toBeNull();
    expect(control?.closest('a')).toBeNull();
  });

  test('activating the handoff opens the FILE through the desktop bridge', async () => {
    const openAsset = installDesktopBridge();
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/huge.csv" fileName="huge.csv" extension="csv" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    fireEvent.click(openFileControl(container) as HTMLElement);

    await waitFor(() => {
      expect(openAsset).toHaveBeenCalledTimes(1);
    });
    expect(openAsset).toHaveBeenCalledWith('logs/huge.csv');
  });

  test('a too-large read of a name holding a bidi override shows the name escaped and still opens the stored file', async () => {
    const openAsset = installDesktopBridge();
    const { container, getByRole } = renderWithI18n(
      <TextViewer
        assetPath={'logs/report\u202Efdp.csv'}
        fileName={'report\u202Efdp.csv'}
        extension="csv"
      />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(getByRole('region', { name: 'report\\u202efdp.csv' })).toBeDefined();
    expect(container.textContent).toContain("Couldn't load report\\u202efdp.csv");
    expect(container.textContent).not.toContain('\u202E');

    fireEvent.click(openFileControl(container) as HTMLElement);
    await waitFor(() => {
      expect(openAsset).toHaveBeenCalledTimes(1);
    });
    expect(openAsset).toHaveBeenCalledWith('logs/report\u202Efdp.csv');
  });

  test('404 renders no handoff — the file does not exist', async () => {
    installDesktopBridge();
    globalThis.fetch = answerTextReads(() => new Response('Asset not found.', { status: 404 }));
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/gone.csv" fileName="gone.csv" extension="csv" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(openFileControl(container)).toBeNull();
    expect(container.textContent ?? '').toContain('could not be found');
  });

  test('a refusal other than not-found keeps the handoff — a real file is on disk', async () => {
    installDesktopBridge();
    globalThis.fetch = answerTextReads(() => new Response('Service unavailable', { status: 503 }));
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/blob.bin" fileName="blob.bin" extension="bin" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(container.textContent).toContain('HTTP 503');
    expect(openFileControl(container)).not.toBeNull();
  });

  test('the mermaid file viewer shares the same handoff behavior', async () => {
    const openAsset = installDesktopBridge();
    const { container } = renderWithI18n(
      <MermaidFileViewer assetPath="diagrams/flow.mmd" fileName="flow.mmd" extension="mmd" />,
    );
    await findErrorPane(container, 'data-mermaid-file-viewer');

    expect(container.querySelector('a[href*="/api/"]')).toBeNull();
    fireEvent.click(openFileControl(container) as HTMLElement);
    await waitFor(() => {
      expect(openAsset).toHaveBeenCalledWith('diagrams/flow.mmd');
    });
  });

  test('on desktop, a too-large text file keeps the handoff and its message points at it', async () => {
    installDesktopBridge();
    const { container } = renderWithI18n(
      <MermaidFileViewer assetPath="diagrams/huge.mmd" fileName="huge.mmd" extension="mmd" />,
    );
    await findErrorPane(container, 'data-mermaid-file-viewer');

    expect(container.textContent).toContain('Use Open file below');
    expect(openFileControl(container)).not.toBeNull();
  });
});

describe('a text read on a desktop local brain', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    textReads.length = 0;
    textReadOrigins.length = 0;
    textReadBrainIds.length = 0;
    installDesktopBridge();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    switchBrainScope({ brainPath: null });
    delete (window as unknown as { okDesktop?: unknown }).okDesktop;
  });

  function retryControl(container: HTMLElement): HTMLElement | null {
    return within(container).queryByRole('button', { name: 'Retry' });
  }

  test("shows the file's text, read from the brain server's path download route", async () => {
    globalThis.fetch = answerTextReads(() => new Response('first line\nsecond line\n'));
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/app.log" fileName="app.log" extension="log" />,
    );

    await waitFor(() =>
      expect(
        container.querySelector('[data-text-viewer-state="loaded"] .cm-content')?.textContent,
      ).toContain('second line'),
    );
    expect(textReads).toEqual(['logs/app.log']);
    expect(textReadOrigins).toEqual([LOCAL_BRAIN_SERVER]);
    expect(textReadBrainIds).toEqual([LOCAL_BRAIN_ID]);
  });

  test('a file whose bytes hold a NUL says it is not text and offers no retry', async () => {
    globalThis.fetch = answerTextReads(() => new Response(Uint8Array.of(0x61, 0x00, 0x62)));
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/blob.log" fileName="blob.log" extension="log" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(container.textContent).toContain(
      "This file holds binary data or text in an encoding other than UTF-8, so it can't be shown as text.",
    );
    expect(textReads).toEqual(['logs/blob.log']);
    expect(retryControl(container)).toBeNull();
  });

  test('a file outside the brain server’s content scope is refused, with no retry and no Open file', async () => {
    globalThis.fetch = answerTextReads(
      () =>
        new Response(
          JSON.stringify({
            type: 'urn:openknowledge:error:path-escape',
            title: 'Path is outside this server’s content scope.',
            status: 403,
          }),
          { status: 403, headers: { 'content-type': 'application/problem+json' } },
        ),
    );
    const { container } = renderWithI18n(
      <TextViewer assetPath="nested/notes.txt" fileName="notes.txt" extension="txt" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(container.textContent).toContain(
      "This file is outside what's open here. To view it, open the brain or folder that holds it.",
    );
    expect(textReads).toEqual(['nested/notes.txt']);
    expect(retryControl(container)).toBeNull();
    expect(openFileControl(container)).toBeNull();
  });

  test('a file over the text limit offers no retry', async () => {
    globalThis.fetch = answerTextReads(tooLarge);
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/huge.log" fileName="huge.log" extension="log" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(container.textContent).toContain('too large to open in the built-in text editor');
    expect(retryControl(container)).toBeNull();
  });

  test('a server error offers a retry, which reads the file again', async () => {
    let answer = () => new Response('Service unavailable', { status: 503 });
    globalThis.fetch = answerTextReads(() => answer());
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/app.log" fileName="app.log" extension="log" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    answer = () => new Response('recovered\n');
    fireEvent.click(retryControl(container) as HTMLElement);

    await waitFor(() =>
      expect(
        container.querySelector('[data-text-viewer-state="loaded"] .cm-content')?.textContent,
      ).toContain('recovered'),
    );
    expect(textReads).toEqual(['logs/app.log', 'logs/app.log']);
  });

  test('while the brain server is being reconnected, nothing is read, and a retry once it is back reads the file from it', async () => {
    let answer = () =>
      new Response('<!doctype html><html><body>Open Knowledge</body></html>', {
        headers: { 'content-type': 'text/html' },
      });
    globalThis.fetch = answerTextReads(() => answer());
    const release = holdShownLocalBrainServer();
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/app.log" fileName="app.log" extension="log" />,
    );
    await findErrorPane(container, 'data-text-viewer');

    expect(container.textContent).toContain('Failed to load file');
    expect(textReads).toEqual([]);

    release();
    answer = () => new Response('first line\n');
    fireEvent.click(retryControl(container) as HTMLElement);

    await waitFor(() =>
      expect(
        container.querySelector('[data-text-viewer-state="loaded"] .cm-content')?.textContent,
      ).toContain('first line'),
    );
    expect(textReads).toEqual(['logs/app.log']);
    expect(textReadOrigins).toEqual([LOCAL_BRAIN_SERVER]);
    expect(textReadBrainIds).toEqual([LOCAL_BRAIN_ID]);
  });
});

describe('viewer error pane in a Cloud Desktop window whose folder sync runs', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    textReads.length = 0;
    globalThis.fetch = answerStoredFileReads();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  async function renderSyncedErrorPane(): Promise<{
    readonly host: DesktopCloudHost;
    readonly control: HTMLElement;
  }> {
    const host = installDesktopCloudHost({ bound: true, agent: 'running' });
    host.endpoint.answerCloud('brains.assets.lookup', () =>
      assetItem('logs/huge.csv', {
        path: 'logs/huge.csv',
        id: assetIdOf('logs/huge.csv'),
        contentType: 'text/csv',
        size: ASSET_TEXT_MAX_BYTES + 1,
        etag: '"huge"',
        link: `${CONTENT_ORIGIN}/signed?path=logs%2Fhuge.csv`,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      }),
    );
    onTestFinished(() => {
      host.uninstall();
    });
    const { container } = renderWithI18n(
      <TextViewer assetPath="logs/huge.csv" fileName="huge.csv" extension="csv" />,
    );
    await findErrorPane(container, 'data-text-viewer');
    await waitFor(() => expect(syncedFolderActive()).toBe(true));
    return { host, control: openFileControl(container) as HTMLElement };
  }

  test('a too-large text file offers Open file, which opens the synced copy and downloads nothing', async () => {
    const { host, control } = await renderSyncedErrorPane();
    expect(control.textContent).toBe('Open file');

    fireEvent.click(control);

    await waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'logs/huge.csv' }]),
    );
    expect(host.downloads).toEqual([]);
  });

  test.each(SYNC_STOPS)(
    'when $change, Open file turns back into Download without reloading, and back when sync runs again',
    async ({ stop, resume }) => {
      const { host, control } = await renderSyncedErrorPane();

      act(() => stop(host));
      expect(control.textContent).toBe('Download');

      act(() => resume(host));
      await waitFor(() => expect(control.textContent).toBe('Open file'));
      expect(textReads).toEqual(['logs/huge.csv']);
      expect(host.syncedOpens).toEqual([]);
    },
  );
});
