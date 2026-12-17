import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { FileViewerRegion } from '@/components/file-viewer-region';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  assetIdOf,
  assetLookupAnswer,
  assetRestoreAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const pdfRequests: string[] = [];

vi.doMock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.stub.mjs' },
  getDocument: ({ url }: { url: string }) => {
    pdfRequests.push(url);
    return { promise: new Promise(() => {}), destroy: async () => {} };
  },
}));

const { FileTimeline } = await import('./FileTimeline');
const { FileVersionPreviewHost } = await import('./FileVersionPreviewHost');

const BRAIN = 'p1';
const PATH = 'images/diagram.png';
const FILE_NAME = 'diagram.png';
const ASSET_ID = assetIdOf(PATH);

function version(id: string, minutesAgo: number, overrides: Partial<AssetVersion> = {}) {
  return {
    brainId: BRAIN,
    assetId: ASSET_ID,
    version: id,
    name: FILE_NAME,
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'image/png',
    assetClass: 'png',
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  } satisfies AssetVersion;
}

const V3 = version(versionIdOf('v3'), 1, { current: true });
const V2 = version(versionIdOf('v2'), 60);
const V1 = version(versionIdOf('v1'), 600);

function versionAddress(versionId: string): string {
  return `/v1/brains/${BRAIN}/assets/${ASSET_ID}/versions/${versionId}/download`;
}

const VERSION_DOWNLOAD = new RegExp(
  `^/v1/brains/${BRAIN}/assets/${ASSET_ID}/versions/([^/]+)/download$`,
);

type Answer = Response | Promise<Response>;

interface RestoreRequest {
  readonly version: string;
  readonly assetId: string;
  readonly ifMatch: string;
}

interface History {
  list: (cursor: string | null) => Answer;
  bytes: (versionId: string, method: string) => Answer;
  restore: (body: RestoreRequest) => Answer;
}

let history: History;
let served: AssetVersion[] = [V3, V2, V1];
let listCalls = 0;
let restoreBodies: RestoreRequest[] = [];
let restoreRequests = 0;
const originalUrl = window.location.href;
const originalFetch = globalThis.fetch;

function servedHistory(overrides: Partial<History> = {}): History {
  return {
    list: () => Response.json({ items: served, nextCursor: null }),
    bytes: () => new Response(null, { status: 200 }),
    restore: (body) => {
      const source = served.find((candidate) => candidate.version === body.version);
      if (source === undefined)
        return publicApiError(404, 'NOT_FOUND', 'No version', { resource: 'version' });
      const restored = version(versionIdOf('v4'), 0, {
        current: true,
        etag: source.etag,
        source: 'restored',
        restoredFrom: body.version,
      });
      served = [restored, ...served.map((entry) => ({ ...entry, current: false }))];
      return assetRestoreAnswer(PATH, { version: restored.version, etag: restored.etag });
    },
    ...overrides,
  };
}

function installFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request =
      input instanceof Request
        ? input
        : new Request(new URL(String(input), 'http://localhost'), init);
    const url = new URL(request.url);
    const versions = assetVersionsRequest(request);
    if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
    const ofFile = versions !== null && versions.assetId === ASSET_ID;
    if (ofFile && versions.kind === 'list') {
      listCalls += 1;
      return history.list(versions.query.get('cursor'));
    }
    if (ofFile && versions.kind === 'restore') {
      restoreRequests += 1;
      const body = (await request.json()) as { ifMatch: string };
      const restore = { version: versions.version, assetId: versions.assetId, ...body };
      restoreBodies.push(restore);
      return history.restore(restore);
    }
    const versionBytes = VERSION_DOWNLOAD.exec(url.pathname)?.[1];
    if (versionBytes !== undefined && url.search === '')
      return history.bytes(decodeURIComponent(versionBytes), request.method);
    if (localApiRoute(request) === 'comments/mention-candidates')
      return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
}

function renderTimelineBesideViewer() {
  return render(
    <TooltipProvider>
      <div data-testid="viewer" className="relative">
        <FileVersionPreviewHost path={PATH}>
          <Button>Open file</Button>
        </FileVersionPreviewHost>
      </div>
      <FileTimeline path={PATH} onScreen />
    </TooltipProvider>,
  );
}

function timelineBesideViewer(collapsed: boolean) {
  return (
    <TooltipProvider>
      <div data-testid="viewer" className="relative">
        <FileVersionPreviewHost path={PATH}>
          <FileViewerRegion name={FILE_NAME}>
            <Button>Open file</Button>
          </FileViewerRegion>
        </FileVersionPreviewHost>
      </div>
      <div inert={collapsed}>
        <FileTimeline path={PATH} onScreen={!collapsed} />
      </div>
    </TooltipProvider>
  );
}

async function rowOf(versionId: string): Promise<HTMLElement> {
  const container = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>(`[data-version="${versionId}"]`);
    if (found === null) throw new Error(`no row for ${versionId}`);
    return found;
  });
  return within(container).getByTestId('file-version-row');
}

function viewer(): HTMLElement {
  return screen.getByTestId('viewer');
}

async function previewOf(versionId: string): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const found = viewer().querySelector<HTMLElement>(`[data-file-version-preview="${versionId}"]`);
    if (found === null) throw new Error(`no preview of ${versionId}`);
    return found;
  });
}

beforeEach(async ({ onTestFinished }) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const body = { base64: canvas.toDataURL('image/png').split(',')[1] };
  const png = (entry: AssetVersion) => ({
    pathname: versionAddress(entry.version),
    contentType: 'image/png',
    body,
  });
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes(png(V1), png(V2), png(V3));
  served = [V3, V2, V1];
  listCalls = 0;
  restoreBodies = [];
  restoreRequests = 0;
  pdfRequests.length = 0;
  history = servedHistory();
  installFetch();
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'visibilityState');
  globalThis.fetch = originalFetch;
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalUrl);
});

describe('previewing a version', () => {
  test('selecting an older version previews that version’s bytes over the viewer, with Restore and Download', async () => {
    renderTimelineBesideViewer();

    fireEvent.click(await rowOf(versionIdOf('v2')));

    const preview = await previewOf(versionIdOf('v2'));
    const image = await waitFor(() => {
      const found = preview.querySelector('img');
      if (found === null) throw new Error('no image in the preview');
      return found;
    });
    await image.decode();
    expect(image.naturalWidth).toBe(1);
    expect(image.getAttribute('src')).toBe(versionAddress(versionIdOf('v2')));
    expect(within(preview).getByTestId('file-version-restore')).toBeTruthy();
    expect(within(preview).getByTestId('file-version-download')).toBeTruthy();
  });

  test('selecting another version while one is previewed previews that version instead', async () => {
    renderTimelineBesideViewer();
    const v2Row = await rowOf(versionIdOf('v2'));
    fireEvent.click(v2Row);
    await previewOf(versionIdOf('v2'));

    const v1Row = await rowOf(versionIdOf('v1'));
    fireEvent.click(v1Row);

    await previewOf(versionIdOf('v1'));
    expect(viewer().querySelector(`[data-file-version-preview="${versionIdOf('v2')}"]`)).toBeNull();
    expect(v1Row.getAttribute('aria-pressed')).toBe('true');
    expect(v2Row.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('previewing each kind of version', () => {
  test('the current version previews without Restore, keeping Download', async () => {
    renderTimelineBesideViewer();

    fireEvent.click(await rowOf(versionIdOf('v3')));

    const preview = await previewOf(versionIdOf('v3'));
    await waitFor(() => expect(within(preview).getByTestId('file-version-download')).toBeTruthy());
    expect(within(preview).queryByTestId('file-version-restore')).toBeNull();
    expect(within(preview).getByText('Current')).toBeTruthy();
  });

  test.each([
    {
      kind: 'a PDF',
      entry: { name: 'scan.pdf', contentType: 'application/pdf', assetClass: 'pdf' },
      shows: () => expect(pdfRequests).toEqual([versionAddress(versionIdOf('v2'))]),
    },
    {
      kind: 'a video',
      entry: { name: 'clip.mp4', contentType: 'video/mp4', assetClass: 'mp4' },
      shows: (preview: HTMLElement) =>
        expect(preview.querySelector('video')?.getAttribute('src')).toBe(
          versionAddress(versionIdOf('v2')),
        ),
    },
    {
      kind: 'an audio file',
      entry: { name: 'take.mp3', contentType: 'audio/mpeg', assetClass: 'mp3' },
      shows: (preview: HTMLElement) =>
        expect(preview.querySelector('audio')?.getAttribute('src')).toBe(
          versionAddress(versionIdOf('v2')),
        ),
    },
    {
      kind: 'a binary file',
      entry: {
        name: 'data.bin',
        contentType: 'application/octet-stream',
        assetClass: 'generic',
        size: 4 * 1024 * 1024,
      },
      shows: (preview: HTMLElement) => {
        expect(within(preview).getByText('data.bin')).toBeTruthy();
        expect(within(preview).getByText('BIN')).toBeTruthy();
        expect(preview.querySelector('img, video, audio, [data-text-viewer]')).toBeNull();
        expect(within(preview).getByRole('button', { name: 'Download' })).toBeTruthy();
        expect(within(preview).queryByRole('button', { name: 'View as text' })).toBeNull();
      },
    },
  ])(
    'an image file whose older version is $kind previews it with that version’s own viewer',
    async ({ entry, shows }) => {
      served = [V3, { ...V2, ...entry }, V1];
      history = servedHistory();
      renderTimelineBesideViewer();

      fireEvent.click(await rowOf(versionIdOf('v2')));

      const preview = await previewOf(versionIdOf('v2'));
      await waitFor(() => shows(preview));
    },
  );

  test.each([
    { name: 'notes.txt', extension: 'txt' },
    { name: 'build.ts', extension: 'ts' },
  ])(
    'a text version named $name previews its own text read-only through its version address',
    async ({ name, extension }) => {
      served = [
        V3,
        { ...V2, name, contentType: 'application/octet-stream', assetClass: 'text' },
        V1,
      ];
      history = servedHistory({
        bytes: (versionId, method) =>
          method === 'HEAD'
            ? new Response(null, { status: 200 })
            : new Response(`the ${versionId} text`, { status: 200 }),
      });
      renderTimelineBesideViewer();

      fireEvent.click(await rowOf(versionIdOf('v2')));

      const preview = await previewOf(versionIdOf('v2'));
      const viewerSection = await waitFor(() => {
        const section = preview.querySelector('[data-text-viewer-state="loaded"]');
        if (section === null) throw new Error('text version viewer has not loaded');
        return section;
      });
      expect(preview.textContent).toContain(`the ${versionIdOf('v2')} text`);
      expect(viewerSection.getAttribute('data-text-viewer-extension')).toBe(extension);
      expect(
        preview.querySelector(
          '.cm-editor [aria-readonly="true"], .cm-content[aria-readonly="true"]',
        ),
      ).toBeTruthy();
    },
  );

  test('a Mermaid version previews as a diagram of its own text', async () => {
    served = [
      V3,
      { ...V2, name: 'flow.mmd', contentType: 'application/octet-stream', assetClass: 'text' },
      V1,
    ];
    history = servedHistory({
      bytes: (_versionId, method) =>
        method === 'HEAD'
          ? new Response(null, { status: 200 })
          : new Response('graph TD; A-->B', { status: 200 }),
    });
    renderTimelineBesideViewer();

    fireEvent.click(await rowOf(versionIdOf('v2')));

    const preview = await previewOf(versionIdOf('v2'));
    await waitFor(() =>
      expect(preview.querySelector('[data-mermaid-file-viewer-state="loaded"]')).toBeTruthy(),
    );
  });
});

describe('versions that can no longer be read', () => {
  test.each([
    {
      cause: 'its bytes are gone',
      overrides: { bytes: () => new Response(null, { status: 404 }) },
    },
    {
      cause: 'its bytes are refused to this member',
      overrides: { bytes: () => new Response(null, { status: 403 }) },
    },
  ])(
    'a version is marked No longer readable when $cause, with nothing to restore or download',
    async ({ overrides }) => {
      history = servedHistory(overrides);
      renderTimelineBesideViewer();

      fireEvent.click(await rowOf(versionIdOf('v2')));

      const preview = await previewOf(versionIdOf('v2'));
      await waitFor(() =>
        expect(within(preview).getByTestId('file-version-unreadable')).toBeTruthy(),
      );
      expect(within(preview).getByText('No longer readable')).toBeTruthy();
      expect(within(preview).queryByTestId('file-version-restore')).toBeNull();
      expect(within(preview).queryByTestId('file-version-download')).toBeNull();
      const row = document.querySelector(`[data-version="${versionIdOf('v2')}"]`);
      expect(row?.querySelector('[data-testid="file-version-row-unreadable"]')?.textContent).toBe(
        'No longer readable',
      );
    },
  );

  test('a version the service cannot read right now offers a retry that previews it once it answers', async () => {
    let unavailable = true;
    history = servedHistory({
      bytes: () => new Response(null, { status: unavailable ? 503 : 200 }),
    });
    renderTimelineBesideViewer();

    fireEvent.click(await rowOf(versionIdOf('v2')));

    const preview = await previewOf(versionIdOf('v2'));
    await waitFor(() =>
      expect(within(preview).getByText('Temporarily unavailable, try again.')).toBeTruthy(),
    );
    expect(document.querySelector('[data-testid="file-version-row-unreadable"]')).toBeNull();
    unavailable = false;
    fireEvent.click(within(preview).getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(preview.querySelector('img')?.getAttribute('src')).toBe(
        versionAddress(versionIdOf('v2')),
      ),
    );
  });

  test('an offline member sees the offline copy instead of a preview', async () => {
    history = servedHistory({
      bytes: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    renderTimelineBesideViewer();

    fireEvent.click(await rowOf(versionIdOf('v2')));

    const preview = await previewOf(versionIdOf('v2'));
    await waitFor(() =>
      expect(
        within(preview).getByText('Not available offline. This will load when you reconnect.'),
      ).toBeTruthy(),
    );
  });
});

describe('closing and downloading', () => {
  test('Close and Escape both close the preview and return focus to its row', async () => {
    renderTimelineBesideViewer();
    const row = await rowOf(versionIdOf('v2'));

    fireEvent.click(row);
    const preview = await previewOf(versionIdOf('v2'));
    fireEvent.click(within(preview).getByRole('button', { name: 'Close preview' }));

    await waitFor(() => expect(viewer().querySelector('[data-file-version-preview]')).toBeNull());
    expect(document.activeElement).toBe(row);
    expect(row.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(row);
    fireEvent.keyDown(await previewOf(versionIdOf('v2')), { key: 'Escape' });

    await waitFor(() => expect(viewer().querySelector('[data-file-version-preview]')).toBeNull());
    expect(document.activeElement).toBe(row);
  });

  test('Download saves the version’s bytes under the name the file had at that version', async () => {
    served = [V3, { ...V2, name: 'old-name.png' }, V1];
    history = servedHistory();
    const clicked: { href: string; download: string }[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.getAttribute('href') ?? '', download: this.download });
    });
    try {
      renderTimelineBesideViewer();
      fireEvent.click(await rowOf(versionIdOf('v2')));
      const preview = await previewOf(versionIdOf('v2'));

      fireEvent.click(await within(preview).findByTestId('file-version-download'));

      expect(clicked).toEqual([
        {
          href: `${versionAddress(versionIdOf('v2'))}?disposition=attachment&filename=old-name.png`,
          download: 'old-name.png',
        },
      ]);
    } finally {
      click.mockRestore();
    }
  });
});

describe('restoring a version', () => {
  async function openRestoreDialog(): Promise<HTMLElement> {
    renderTimelineBesideViewer();
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    fireEvent.click(await within(preview).findByTestId('file-version-restore'));
    return screen.findByRole('dialog');
  }

  function status(): HTMLElement {
    return screen.getByTestId('file-restore-status');
  }

  test('Restore asks first, says what happens, shows a pending state, then confirms in the status line', async () => {
    let answer: (response: Response) => void = () => {};
    const restored = servedHistory().restore;
    history = servedHistory({
      restore: (body) =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(restored(body) as Response);
        }),
    });
    const dialog = await openRestoreDialog();

    expect(within(dialog).getByText('Restore to this version?')).toBeTruthy();
    expect(
      within(dialog).getByText(
        'The current version stays in history. An edit in a teammate’s synced folder that hasn’t synced yet is kept, as a conflict copy or as the newest version.',
      ),
    ).toBeTruthy();
    expect(restoreBodies).toEqual([]);
    const listsBefore = listCalls;

    const confirm = within(dialog).getByTestId('file-version-restore-confirm');
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(restoreBodies).toEqual([
        { version: versionIdOf('v2'), assetId: ASSET_ID, ifMatch: V3.etag },
      ]),
    );
    const cancel = within(dialog).getByTestId('file-version-restore-cancel');
    await waitFor(() => expect(confirm.getAttribute('aria-disabled')).toBe('true'));
    expect(cancel.getAttribute('aria-disabled')).toBe('true');
    expect(within(dialog).queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.click(confirm);
    fireEvent.click(cancel);
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBe(dialog);
    expect(restoreRequests).toBe(1);
    expect(status().textContent).toBe('');

    answer(new Response());

    await waitFor(() =>
      expect(status().textContent).toBe(
        'Restored. Others see it when their view refreshes; synced folders update on their next sync.',
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(viewer().querySelector('[data-file-version-preview]')).toBeNull();
    await waitFor(() => expect(listCalls).toBeGreaterThan(listsBefore));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-version="${versionIdOf('v4')}"]`)?.textContent,
      ).toContain('Current'),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector(
          `[data-version="${versionIdOf('v2')}"] [data-testid="file-version-row"]`,
        ),
      ),
    );
    expect(screen.queryByText(/Undo/)).toBeNull();
  });

  test('restoring an older version whose bytes the file holds again says nothing changed, records no version and keeps the preview open', async () => {
    const backToFirst = version(versionIdOf('v3'), 1, { current: true, etag: V1.etag });
    history = servedHistory({
      list: () => Response.json({ items: [backToFirst, V2, V1], nextCursor: null }),
      restore: () => assetRestoreAnswer(PATH, { version: null, etag: V1.etag }),
    });
    renderTimelineBesideViewer();
    fireEvent.click(await rowOf(versionIdOf('v1')));
    const preview = await previewOf(versionIdOf('v1'));
    fireEvent.click(await within(preview).findByTestId('file-version-restore'));
    const dialog = await screen.findByRole('dialog');
    const listsBefore = listCalls;

    fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

    await waitFor(() =>
      expect(status().textContent).toBe(
        'This version already matches the current file, so nothing changed.',
      ),
    );
    expect(restoreBodies).toEqual([
      { version: versionIdOf('v1'), assetId: ASSET_ID, ifMatch: V1.etag },
    ]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(listCalls).toBeGreaterThan(listsBefore));
    expect(
      [...document.querySelectorAll('[data-version]')].map((row) =>
        row.getAttribute('data-version'),
      ),
    ).toEqual([versionIdOf('v3'), versionIdOf('v2'), versionIdOf('v1')]);
    expect(
      viewer().querySelector(`[data-file-version-preview="${versionIdOf('v1')}"]`),
    ).toBeTruthy();
    expect(within(viewer()).getByTestId('file-version-restore')).toBeTruthy();
  });

  test('Cancel closes the dialog without restoring and returns focus to the row', async () => {
    const dialog = await openRestoreDialog();

    fireEvent.click(within(dialog).getByTestId('file-version-restore-cancel'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(restoreBodies).toEqual([]);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector(
          `[data-version="${versionIdOf('v2')}"] [data-testid="file-version-row"]`,
        ),
      ),
    );
  });

  test.each([
    {
      refusal: 'a teammate changed the file',
      answer: () =>
        publicApiError(412, 'PRECONDITION_FAILED', 'Precondition failed', {
          type: 'urn:openknowledge:error:asset-precondition-failed',
          etag: '"sha256-newer"',
        }),
      copy: 'This file changed since you opened its history',
      relists: true,
    },
    {
      refusal: 'the member cannot edit',
      answer: () =>
        publicApiError(403, 'FORBIDDEN', 'This action needs edit access.', {
          reason: 'permission',
          permission: 'can_edit',
          retryable: false,
          reasons: ['insufficient_role'],
        }),
      copy: 'Only editors can restore a version. Ask a brain Owner or Editor for edit access.',
      relists: false,
    },
    {
      refusal: 'the version is a skill file and the file left its skill folder',
      answer: () =>
        publicApiError(400, 'BAD_REQUEST', 'Not in a skill folder', {
          type: 'urn:openknowledge:error:invalid-request',
          field: 'version',
        }),
      copy: 'This version is a skill file, and this file is no longer in a skill folder. Move it into a skill folder to restore this version.',
      relists: false,
    },
    {
      refusal: 'the request itself is refused as invalid',
      answer: () =>
        publicApiError(400, 'BAD_REQUEST', 'Invalid request', {
          type: 'urn:openknowledge:error:invalid-request',
        }),
      copy: 'Restore failed. The file is unchanged.',
      relists: false,
    },
    {
      refusal: 'the file is still uploading',
      answer: () => publicApiError(409, 'ASSET_NOT_READY', 'Not ready', { state: 'uploading' }),
      copy: 'This file is still uploading. Try again once it finishes.',
      relists: false,
    },
    {
      refusal: 'the request got no answer',
      answer: () => Promise.reject(new TypeError('Failed to fetch')),
      copy: 'Couldn’t confirm the restore. The list shows the file’s current version.',
      relists: true,
    },
  ])(
    'when $refusal, the restore says so and keeps the preview open',
    async ({ answer, copy, relists }) => {
      history = servedHistory({ restore: answer });
      const dialog = await openRestoreDialog();
      const listsBefore = listCalls;

      fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

      await waitFor(() => expect(status().textContent).toBe(copy));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(
        viewer().querySelector(`[data-file-version-preview="${versionIdOf('v2')}"]`),
      ).toBeTruthy();
      expect(within(viewer()).getByTestId('file-version-restore')).toBeTruthy();
      if (relists) await waitFor(() => expect(listCalls).toBeGreaterThan(listsBefore));
      else expect(listCalls).toBe(listsBefore);
    },
  );

  test('the restore sends the etag that was current when the dialog opened, so a version that arrives meanwhile is refused as a change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const V4 = version(versionIdOf('v4'), 0, { current: true });
    let items: AssetVersion[] = [V3, V2, V1];
    history = servedHistory({
      list: () => Response.json({ items, nextCursor: null }),
      restore: () =>
        publicApiError(412, 'PRECONDITION_FAILED', 'Precondition failed', {
          type: 'urn:openknowledge:error:asset-precondition-failed',
          etag: V4.etag,
        }),
    });
    renderTimelineBesideViewer();
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    fireEvent.click(await vi.waitFor(() => within(preview).getByTestId('file-version-restore')));
    const dialog = screen.getByRole('dialog');

    items = [V4, V3, V2, V1];
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await rowOf(versionIdOf('v4'));
    expect(document.querySelector(`[data-version="${versionIdOf('v4')}"]`)).toBeTruthy();

    fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

    await vi.waitFor(() =>
      expect(restoreBodies).toEqual([
        { version: versionIdOf('v2'), assetId: ASSET_ID, ifMatch: V3.etag },
      ]),
    );
    await vi.waitFor(() =>
      expect(status().textContent).toBe('This file changed since you opened its history'),
    );
  });

  test('restoring while the panel is collapsed keeps the preview open, says the outcome there and returns focus to Restore', async () => {
    const view = render(timelineBesideViewer(false));
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    const restore = await within(preview).findByTestId('file-version-restore');
    restore.focus();
    fireEvent.click(restore);
    const dialog = await screen.findByRole('dialog');

    view.rerender(timelineBesideViewer(true));
    fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

    await waitFor(() =>
      expect(within(preview).getByTestId('file-version-preview-status').textContent).toBe(
        'Restored. Others see it when their view refreshes; synced folders update on their next sync.',
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(viewer().querySelector(`[data-file-version-preview="${versionIdOf('v2')}"]`)).toBe(
      preview,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(within(preview).getByTestId('file-version-restore')),
    );
  });
});

describe('restoring while the panel collapses', () => {
  test('a panel collapsed while the restore is answering keeps the preview open and says the outcome there', async () => {
    let answerRestore = () => {};
    const restored = servedHistory().restore;
    history = servedHistory({
      restore: (body) =>
        new Promise<Response>((resolve) => {
          answerRestore = () => {
            void Promise.resolve(restored(body)).then(resolve);
          };
        }),
    });
    const view = render(timelineBesideViewer(false));
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    fireEvent.click(await within(preview).findByTestId('file-version-restore'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
    await waitFor(() => expect(restoreBodies).toHaveLength(1));

    view.rerender(timelineBesideViewer(true));
    await act(async () => {
      answerRestore();
    });

    await waitFor(() =>
      expect(within(preview).getByTestId('file-version-preview-status').textContent).toBe(
        'Restored. Others see it when their view refreshes; synced folders update on their next sync.',
      ),
    );
    expect(viewer().querySelector(`[data-file-version-preview="${versionIdOf('v2')}"]`)).toBe(
      preview,
    );
  });
});

describe('restoring while the panel is off screen', () => {
  test('a refused restore reads the list again, so the next restore sends the newer etag', async () => {
    const V4 = version(versionIdOf('v4'), 0, { current: true });
    let items: AssetVersion[] = [V3, V2, V1];
    const restored = servedHistory().restore;
    history = servedHistory({
      list: () => Response.json({ items, nextCursor: null }),
      restore: (body) =>
        body.ifMatch === V4.etag
          ? restored(body)
          : publicApiError(412, 'PRECONDITION_FAILED', 'Precondition failed', {
              type: 'urn:openknowledge:error:asset-precondition-failed',
              etag: V4.etag,
            }),
    });
    const view = render(timelineBesideViewer(false));
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    fireEvent.click(await within(preview).findByTestId('file-version-restore'));
    const dialog = await screen.findByRole('dialog');
    view.rerender(timelineBesideViewer(true));
    items = [V4, V3, V2, V1];
    const listsBefore = listCalls;

    fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

    await waitFor(() =>
      expect(within(preview).getByTestId('file-version-preview-status').textContent).toBe(
        'This file changed since you opened its history',
      ),
    );
    await waitFor(() => expect(listCalls).toBeGreaterThan(listsBefore));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-version="${versionIdOf('v4')}"]`)?.textContent,
      ).toContain('Current'),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(within(preview).getByTestId('file-version-restore'));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByTestId('file-version-restore-confirm'),
    );

    await waitFor(() =>
      expect(restoreBodies.at(-1)).toEqual({
        version: versionIdOf('v2'),
        assetId: ASSET_ID,
        ifMatch: V4.etag,
      }),
    );
  });

  test('a restore made off screen reads the list again, so the next restore sends the newer etag', async () => {
    const V4 = version(versionIdOf('v4'), 0, { current: true });
    let items: AssetVersion[] = [V3, V2, V1];
    history = servedHistory({ list: () => Response.json({ items, nextCursor: null }) });
    const view = render(timelineBesideViewer(false));
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    fireEvent.click(await within(preview).findByTestId('file-version-restore'));
    const dialog = await screen.findByRole('dialog');
    view.rerender(timelineBesideViewer(true));
    items = [V4, V3, V2, V1];
    const listsBefore = listCalls;

    fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

    await waitFor(() =>
      expect(within(preview).getByTestId('file-version-preview-status').textContent).toBe(
        'Restored. Others see it when their view refreshes; synced folders update on their next sync.',
      ),
    );
    await waitFor(() => expect(listCalls).toBeGreaterThan(listsBefore));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-version="${versionIdOf('v4')}"]`)?.textContent,
      ).toContain('Current'),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(within(preview).getByTestId('file-version-restore'));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByTestId('file-version-restore-confirm'),
    );

    await waitFor(() =>
      expect(restoreBodies.at(-1)).toEqual({
        version: versionIdOf('v2'),
        assetId: ASSET_ID,
        ifMatch: V4.etag,
      }),
    );
  });

  test('a relist that fails off screen is tried again until a list is read, and until then the preview does not say the list is current', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const V4 = version(versionIdOf('v4'), 0, { current: true });
    let items: AssetVersion[] = [V3, V2, V1];
    let failingLists = 0;
    let answerRestore: History['restore'] = () => Promise.reject(new TypeError('Failed to fetch'));
    const restored = servedHistory().restore;
    history = servedHistory({
      list: () => {
        if (failingLists === 0) return Response.json({ items, nextCursor: null });
        failingLists -= 1;
        return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
      },
      restore: (body) => answerRestore(body),
    });
    const view = render(timelineBesideViewer(false));
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    const previewStatus = () => within(preview).getByTestId('file-version-preview-status');
    fireEvent.click(await vi.waitFor(() => within(preview).getByTestId('file-version-restore')));
    const dialog = screen.getByRole('dialog');
    view.rerender(timelineBesideViewer(true));
    items = [V4, V3, V2, V1];
    failingLists = 1;
    const listsBefore = listCalls;

    fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

    await vi.waitFor(() => expect(listCalls).toBe(listsBefore + 1));
    await vi.waitFor(() =>
      expect(previewStatus().textContent).toBe(
        'Couldn’t confirm the restore. Checking the file’s current version…',
      ),
    );

    await vi.waitFor(async () => {
      if (listCalls < listsBefore + 2) await act(() => vi.advanceTimersToNextTimerAsync());
      expect(listCalls).toBe(listsBefore + 2);
    });
    await vi.waitFor(() =>
      expect(previewStatus().textContent).toBe(
        'Couldn’t confirm the restore, and the file doesn’t hold this version. You can restore it again.',
      ),
    );

    answerRestore = restored;
    fireEvent.click(await vi.waitFor(() => within(preview).getByTestId('file-version-restore')));
    fireEvent.click(within(screen.getByRole('dialog')).getByTestId('file-version-restore-confirm'));

    await vi.waitFor(() =>
      expect(restoreBodies.at(-1)).toEqual({
        version: versionIdOf('v2'),
        assetId: ASSET_ID,
        ifMatch: V4.etag,
      }),
    );
  });

  test('an unconfirmed restore made off screen says, once the list is read, that the file now holds the version', async () => {
    let items: AssetVersion[] = [V3, V2, V1];
    history = servedHistory({
      list: () => Response.json({ items, nextCursor: null }),
      restore: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    const view = render(timelineBesideViewer(false));
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    fireEvent.click(await within(preview).findByTestId('file-version-restore'));
    const dialog = await screen.findByRole('dialog');
    view.rerender(timelineBesideViewer(true));
    items = [
      version(versionIdOf('v4'), 0, {
        current: true,
        etag: V2.etag,
        source: 'restored',
        restoredFrom: versionIdOf('v2'),
      }),
      V3,
      V2,
      V1,
    ];

    fireEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

    await waitFor(() =>
      expect(within(preview).getByTestId('file-version-preview-status').textContent).toBe(
        'Couldn’t confirm the restore, but the file now holds this version.',
      ),
    );
  });

  test('closing the preview while the panel is collapsed moves focus to the uncovered file’s named region, not the page', async () => {
    const view = render(timelineBesideViewer(false));
    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));
    view.rerender(timelineBesideViewer(true));
    const close = within(preview).getByRole('button', { name: 'Close preview' });
    close.focus();

    fireEvent.click(close);

    await waitFor(() => expect(viewer().querySelector('[data-file-version-preview]')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('region', { name: FILE_NAME })),
    );
    expect(document.activeElement?.closest('[inert]')).toBeNull();
  });
});

describe('the preview over the live viewer', () => {
  test('the live viewer leaves the tab order while a version preview covers it, and returns when it closes', async () => {
    renderTimelineBesideViewer();
    const live = screen.getByRole('button', { name: 'Open file' });
    expect(live.closest('[inert]')).toBeNull();

    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));

    await waitFor(() => expect(live.closest('[inert]')).not.toBeNull());
    expect(preview.closest('[inert]')).toBeNull();

    fireEvent.click(within(preview).getByRole('button', { name: 'Close preview' }));

    await waitFor(() => expect(live.closest('[inert]')).toBeNull());
  });

  test('showing a version preview hands its close button to the panel, so a panel cover can step aside for it', async () => {
    const shown: (HTMLElement | undefined)[] = [];
    render(
      <TooltipProvider>
        <div data-testid="viewer" className="relative">
          <FileVersionPreviewHost path={PATH}>
            <Button>Open file</Button>
          </FileVersionPreviewHost>
        </div>
        <FileTimeline path={PATH} onScreen onPreviewShown={(target) => shown.push(target)} />
      </TooltipProvider>,
    );

    fireEvent.click(await rowOf(versionIdOf('v2')));
    const preview = await previewOf(versionIdOf('v2'));

    await waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]).toBe(within(preview).getByRole('button', { name: 'Close preview' }));
  });
});

describe('a preview while new versions arrive', () => {
  const PAGE_SIZE = 50;
  const POLL_MS = 10_000;
  const SEEDED: readonly AssetVersion[] = [V3, V2, V1];
  const OPEN_V1 = {
    image: versionAddress(versionIdOf('v1')),
    restore: true,
    download: true,
    focused: 'file-version-restore',
  };

  let recorded: AssetVersion[] = [];
  let listCursors: (string | null)[] = [];
  let unreachable = false;

  function withCurrent(entries: readonly AssetVersion[]): AssetVersion[] {
    return entries.map((entry, index) => ({ ...entry, current: index === 0 }));
  }

  function agentWrites(count: number): AssetVersion[] {
    return Array.from({ length: count }, (_, index) =>
      version(`b${count - index}`, index / 6000, {
        source: 'agent',
        ...writtenBy('principal-ada', 'Ada Lovelace', 'Agent'),
      }),
    );
  }

  function pageAfter(cursor: string | null) {
    const start =
      cursor === null ? 0 : recorded.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
    const items = recorded.slice(start, start + PAGE_SIZE);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        start + PAGE_SIZE < recorded.length && last !== undefined ? `before-${last.version}` : null,
    };
  }

  const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  function setVisibility(next: DocumentVisibilityState) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => next });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  function listedVersions(): string[] {
    return Array.from(
      document.querySelectorAll('[data-version]'),
      (row) => row.getAttribute('data-version') ?? '',
    );
  }

  function rowButton(versionId: string): HTMLElement {
    const row = document.querySelector<HTMLElement>(`[data-version="${versionId}"]`);
    if (row === null) throw new Error(`no row for ${versionId}`);
    return within(row).getByTestId('file-version-row');
  }

  function openPreview(versionId: string) {
    const preview = viewer().querySelector<HTMLElement>(
      `[data-file-version-preview="${versionId}"]`,
    );
    if (preview === null) return null;
    const focused = document.activeElement;
    return {
      image: preview.querySelector('img')?.getAttribute('src') ?? null,
      restore: within(preview).queryByTestId('file-version-restore') !== null,
      download: within(preview).queryByTestId('file-version-download') !== null,
      focused:
        focused !== null && preview.contains(focused) ? focused.getAttribute('data-testid') : null,
    };
  }

  function agentWriteIds(newest: number, count = newest): string[] {
    return Array.from({ length: count }, (_, index) => `b${newest - index}`);
  }

  async function expectNewestPageListed() {
    await rowOf('b60');
    expect(listedVersions()).toEqual(agentWriteIds(60, PAGE_SIZE));
    expect(screen.getByRole('button', { name: 'Show older' })).toBeTruthy();
  }

  async function previewV1WithFocusOnRestore() {
    renderTimelineBesideViewer();
    await rowOf(versionIdOf('v1'));
    expect(listedVersions()).toEqual([versionIdOf('v3'), versionIdOf('v2'), versionIdOf('v1')]);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    fireEvent.click(rowButton(versionIdOf('v1')));
    const restore = await vi.waitFor(() => {
      const found = viewer().querySelector<HTMLElement>(
        `[data-file-version-preview="${versionIdOf('v1')}"] [data-testid="file-version-restore"]`,
      );
      if (found === null) throw new Error('the v1 preview is not ready');
      return found;
    });
    const image = await vi.waitFor(() => within(viewer()).getByRole<HTMLImageElement>('img'));
    await image.decode();
    restore.focus();

    expect(openPreview(versionIdOf('v1'))).toEqual(OPEN_V1);
    expect(rowButton(versionIdOf('v1')).getAttribute('aria-pressed')).toBe('true');
  }

  async function landBetweenPolls() {
    recorded = withCurrent([...agentWrites(60), ...SEEDED]);
    await advance(POLL_MS);
    await vi.waitFor(() => expect(listCursors).toEqual([null, null]));
  }

  async function landWhileHidden() {
    setVisibility('hidden');
    await advance(POLL_MS);
    recorded = withCurrent([...agentWrites(60), ...SEEDED]);
    await advance(5 * 60_000);
    expect(listCursors).toEqual([null]);
    expect(openPreview(versionIdOf('v1'))).toEqual(OPEN_V1);

    setVisibility('visible');
    await vi.waitFor(() => expect(listCursors).toEqual([null, null]));
  }

  async function landWhileUnreachable() {
    unreachable = true;
    await advance(POLL_MS);
    await vi.waitFor(() => expect(listCursors).toEqual([null, null]));
    expect(listedVersions()).toEqual([versionIdOf('v3'), versionIdOf('v2'), versionIdOf('v1')]);
    expect(openPreview(versionIdOf('v1'))).toEqual(OPEN_V1);

    recorded = withCurrent([...agentWrites(60), ...SEEDED]);
    unreachable = false;
    const askedWhileUnreachable = listCursors.length;
    await advance(2 * POLL_MS);
    await vi.waitFor(() => expect(listCursors.length).toBeGreaterThan(askedWhileUnreachable));
    expect(listCursors.every((cursor) => cursor === null)).toBe(true);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    recorded = withCurrent(SEEDED);
    listCursors = [];
    unreachable = false;
    history = servedHistory({
      list: (cursor) => {
        listCursors.push(cursor);
        return unreachable
          ? Promise.reject(new TypeError('Failed to fetch'))
          : Response.json(pageAfter(cursor));
      },
    });
  });

  test.each([
    { how: 'between two polls', arrive: landBetweenPolls },
    { how: 'while the tab is hidden', arrive: landWhileHidden },
    { how: 'while the list cannot be reached', arrive: landWhileUnreachable },
  ])(
    'the open preview of an older version stays open, with its content, actions and focus, when 60 versions land $how and the newest page replaces the list',
    async ({ arrive }) => {
      await previewV1WithFocusOnRestore();

      await arrive();

      await expectNewestPageListed();
      expect(openPreview(versionIdOf('v1'))).toEqual(OPEN_V1);
    },
  );

  test('after the burst, Show older lists the previewed version as the selected row, and selecting it again closes its preview', async () => {
    await previewV1WithFocusOnRestore();
    await landBetweenPolls();
    await expectNewestPageListed();
    expect(openPreview(versionIdOf('v1'))).toEqual(OPEN_V1);

    fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
    await rowOf(versionIdOf('v1'));

    expect(listCursors).toEqual([null, null, 'before-b11']);
    expect(listedVersions()).toEqual([
      ...agentWriteIds(60),
      versionIdOf('v3'),
      versionIdOf('v2'),
      versionIdOf('v1'),
    ]);
    expect(rowButton(versionIdOf('v1')).getAttribute('aria-pressed')).toBe('true');
    expect(openPreview(versionIdOf('v1'))).not.toBeNull();

    fireEvent.click(rowButton(versionIdOf('v1')));
    await flush();

    expect(viewer().querySelector('[data-file-version-preview]')).toBeNull();
    expect(rowButton(versionIdOf('v1')).getAttribute('aria-pressed')).toBe('false');
  });

  test('49 new versions still overlap the loaded list, so the previewed version stays listed, selected and open', async () => {
    await previewV1WithFocusOnRestore();

    recorded = withCurrent([...agentWrites(49), ...SEEDED]);
    await advance(POLL_MS);

    await vi.waitFor(() => expect(listCursors).toEqual([null, null]));
    await rowOf('b49');
    expect(listedVersions()).toEqual([
      ...agentWriteIds(49),
      versionIdOf('v3'),
      versionIdOf('v2'),
      versionIdOf('v1'),
    ]);
    expect(rowButton(versionIdOf('v1')).getAttribute('aria-pressed')).toBe('true');
    expect(openPreview(versionIdOf('v1'))).toEqual(OPEN_V1);
  });
});
