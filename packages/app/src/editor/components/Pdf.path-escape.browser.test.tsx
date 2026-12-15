import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const requested: string[] = [];

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: (source: { url?: string }) => {
    requested.push(source.url ?? 'data');
    return {
      promise: Promise.reject(
        Object.assign(new Error('Unexpected server response (403) while retrieving PDF'), {
          name: 'ResponseException',
          status: 403,
        }),
      ),
      destroyed: false,
      destroy: async () => undefined,
    };
  },
}));

const { PdfViewer } = await import('./Pdf.tsx');
await import('pdfjs-dist');

const URL_OF_PDF = '/v1/brains/local/assets/download?path=nested%2Freport.pdf';
const originalFetch = globalThis.fetch;
const probed: string[] = [];

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  requested.length = 0;
  probed.length = 0;
});

describe('a PDF outside the brain server’s content scope', () => {
  test('says where to open it, offers no retry and is not fetched again', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      probed.push(String(input));
      return new Response(
        JSON.stringify({
          type: 'urn:openknowledge:error:path-escape',
          title: 'Path is outside this server’s content scope.',
          status: 403,
        }),
        { status: 403, headers: { 'content-type': 'application/problem+json' } },
      );
    }) as typeof fetch;

    renderWithI18n(<PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      "This file is outside what's open here. To view it, open the brain or folder that holds it.",
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(requested).toEqual([URL_OF_PDF]);
    expect(probed).toEqual([URL_OF_PDF]);
  });
});
