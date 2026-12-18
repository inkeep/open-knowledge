import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TEST_CLOUD_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

const requested: (string | Uint8Array | undefined)[] = [];
const savedBytes = new Uint8Array([37, 80, 68, 70]);
const loadFailure = { value: null as Error | null };
const queuedFailures: Error[] = [];

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: (source: { url?: string; data?: Uint8Array }) => {
    requested.push(source.url ?? source.data);
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 100 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    };
    const failure = source.url === undefined ? null : (queuedFailures.shift() ?? loadFailure.value);
    return {
      promise:
        failure !== null
          ? Promise.reject(failure)
          : Promise.resolve({
              numPages: 1,
              getPage: async () => page,
              loadingTask: { destroy: async () => {} },
            }),
      destroy: async () => undefined,
    };
  },
}));

const { saveOfflineAsset } = await import('@/lib/offline-assets');
const { PdfViewer } = await import('./Pdf.tsx');

await import('pdfjs-dist');

const URL_OF_PDF = `/v1/brains/${TEST_CLOUD_BRAIN_ID}/assets/download?path=report.pdf`;
const originalFetch = globalThis.fetch;

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

beforeEach(() => {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: issued(parseCloudServer('https://app.openknowledge.com')),
        accountId: 'usr_1',
      },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(TEST_CLOUD_BRAIN_ID)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(TEST_CLOUD_BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'usr_1',
    displayName: 'usr_1',
    displayEmail: '',
    display_name: 'usr_1',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
});

async function saveCopy(): Promise<void> {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const response = new Response(savedBytes, {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    });
    Object.defineProperty(response, 'url', {
      value: new URL(String(input), location.origin).href,
    });
    return response;
  }) as typeof fetch;
  await saveOfflineAsset({ path: 'report.pdf', version: 'v1', size: 4 });
}

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  requested.length = 0;
  loadFailure.value = null;
  queuedFailures.length = 0;
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

describe('a saved PDF', () => {
  test('a PDF the server answers 409 for shows Uploading even when a saved copy exists', async () => {
    await saveCopy();
    loadFailure.value = Object.assign(new Error('Unexpected server response (409)'), {
      name: 'ResponseException',
      status: 409,
    });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 'ASSET_NOT_READY',
          message: 'Not ready.',
          data: { state: 'uploading' },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const { container } = render(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );

    await waitFor(() =>
      expect(
        container
          .querySelector('[data-testid="asset-upload-placeholder"]')
          ?.getAttribute('data-upload-state'),
      ).toBe('uploading'),
    );
    expect(requested).toEqual([URL_OF_PDF]);
  });

  test('opens from the saved copy when the network drops on the fetch after an expired link', async () => {
    await saveCopy();
    queuedFailures.push(
      Object.assign(new Error('Unexpected server response (403)'), {
        name: 'ResponseException',
        status: 403,
      }),
      Object.assign(new Error('Failed to fetch'), { name: 'UnknownErrorException' }),
    );
    globalThis.fetch = (async () =>
      new Response('expired', {
        status: 403,
        headers: { 'content-type': 'text/plain' },
      })) as typeof fetch;
    const { container } = render(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );

    await waitFor(() => expect(requested).toEqual([URL_OF_PDF, URL_OF_PDF, savedBytes]));
    await waitFor(() => expect(container.querySelector('canvas')).not.toBeNull());
    expect(container.querySelector('.ok-pdf-error')).toBeNull();
  });

  test('opens from the saved copy when the network is unreachable', async () => {
    await saveCopy();
    loadFailure.value = Object.assign(new Error('Failed to fetch'), {
      name: 'UnknownErrorException',
    });
    const { container } = render(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );

    await waitFor(() => expect(requested).toEqual([URL_OF_PDF, savedBytes]));
    await waitFor(() => expect(container.querySelector('canvas')).not.toBeNull());
    expect(container.querySelector('.ok-pdf-error')).toBeNull();
  });
});
