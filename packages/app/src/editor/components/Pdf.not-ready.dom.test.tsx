import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

const rejection = { name: 'ResponseException' };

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

const answered: string[] = [];

function answer(body: Record<string, unknown>): void {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    answered.push(String(input));
    return Promise.resolve(
      new Response(JSON.stringify({ status: 409, ...body }), {
        status: 409,
        headers: { 'content-type': 'application/problem+json' },
      }),
    );
  }) as typeof globalThis.fetch;
}

function placeholderState(container: HTMLElement): string | null {
  return (
    container
      .querySelector('[data-testid="asset-upload-placeholder"]')
      ?.getAttribute('data-upload-state') ?? null
  );
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  answered.length = 0;
  rejection.name = 'ResponseException';
});

describe('PdfViewer on a read that answers 409 asset-not-ready', () => {
  test('a 409-shaped rejection that is not a pdf.js response is a load error, with no second request', async () => {
    rejection.name = 'Error';
    answer({
      type: 'urn:openknowledge:error:asset-not-ready',
      title: 'Not ready.',
      state: 'uploading',
    });
    const { container } = render(
      <PdfViewer url="/docs/report.pdf" title="report.pdf" fileName="report.pdf" />,
    );
    await waitFor(() => expect(container.querySelector('.ok-pdf-error')).not.toBeNull());
    expect(placeholderState(container)).toBeNull();
    expect(answered).toEqual([]);
  });

  test('a 409 that is not asset-not-ready is still a load error', async () => {
    answer({ type: 'urn:openknowledge:error:conflict', title: 'Conflict' });
    const { container } = render(
      <PdfViewer url="/docs/report.pdf" title="report.pdf" fileName="report.pdf" />,
    );
    await waitFor(() => expect(container.querySelector('.ok-pdf-error')).not.toBeNull());
    expect(placeholderState(container)).toBeNull();
  });
});
