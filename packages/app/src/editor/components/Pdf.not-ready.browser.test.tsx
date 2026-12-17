import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

const rejection = vi.hoisted(() => ({ name: 'ResponseException' }));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: ({ url }: { url: string }) => ({
    promise: Promise.reject(
      Object.assign(new Error(`Unexpected server response (409) while retrieving PDF "${url}".`), {
        name: rejection.name,
        status: 409,
      }),
    ),
    destroy: async () => undefined,
  }),
}));

const { PdfViewer } = await import('./Pdf.tsx');
await import('pdfjs-dist');

const answered: string[] = [];

function answer(body: Record<string, unknown>): void {
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    answered.push(String(input));
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });
}

function placeholderState(container: HTMLElement): string | null {
  return (
    container
      .querySelector('[data-testid="asset-upload-placeholder"]')
      ?.getAttribute('data-upload-state') ?? null
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  answered.length = 0;
  rejection.name = 'ResponseException';
});

describe('PdfViewer on a read that answers 409 asset-not-ready', () => {
  test('a 409-shaped rejection that is not a pdf.js response is a load error, with no second request', async () => {
    rejection.name = 'Error';
    answer({ code: 'ASSET_NOT_READY', message: 'Not ready.', data: { state: 'uploading' } });
    const { container } = render(
      <PdfViewer url="/docs/report.pdf" title="report.pdf" fileName="report.pdf" />,
    );
    await waitFor(() => expect(container.querySelector('.ok-pdf-error')).not.toBeNull());
    expect(placeholderState(container)).toBeNull();
    expect(answered).toEqual([]);
  });

  test('a 409 that is not asset-not-ready is still a load error', async () => {
    answer({ code: 'CONFLICT', message: 'Conflict' });
    const { container } = render(
      <PdfViewer url="/docs/report.pdf" title="report.pdf" fileName="report.pdf" />,
    );
    await waitFor(() => expect(container.querySelector('.ok-pdf-error')).not.toBeNull());
    expect(placeholderState(container)).toBeNull();
  });
});
