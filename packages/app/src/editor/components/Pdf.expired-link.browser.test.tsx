import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { userEvent } from 'vitest/browser';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

const requested: string[] = [];
const refusals = { remaining: 0 };

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: (source: { url?: string }) => {
    requested.push(source.url ?? 'data');
    const page = {
      getViewport: () => ({ width: 100, height: 100 }),
      render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    };
    const refused = refusals.remaining > 0;
    if (refused) refusals.remaining -= 1;
    return {
      promise: refused
        ? Promise.reject(
            Object.assign(new Error('Unexpected server response (403) while retrieving PDF'), {
              name: 'ResponseException',
              status: 403,
            }),
          )
        : Promise.resolve({
            numPages: 1,
            getPage: async () => page,
            destroy: async () => {},
            loadingTask: { destroy: async () => {} },
          }),
      destroyed: false,
      destroy: async () => undefined,
    };
  },
}));

const { PdfViewer } = await import('./Pdf');
await import('pdfjs-dist');

const URL_OF_PDF = '/v1/brains/p1/assets/download?path=report.pdf';
const probed: string[] = [];

function linkAnswers(body: string, contentType = 'text/plain'): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    probed.push(String(input));
    return new Response(body, { status: 403, headers: { 'content-type': contentType } });
  });
}

beforeEach(() => {
  linkAnswers('expired');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  requested.length = 0;
  probed.length = 0;
  refusals.remaining = 0;
});

describe('a PDF whose signed link was refused', () => {
  test('a link refused once is fetched again and the PDF opens', async () => {
    refusals.remaining = 1;
    const { container } = render(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );

    await waitFor(() => expect(container.querySelector('canvas.ok-pdf-page')).not.toBeNull());
    expect(requested).toEqual([URL_OF_PDF, URL_OF_PDF]);
    expect(container.textContent).not.toContain('Failed to load PDF');
  });

  test('a link that keeps being refused says so in plain words and Retry opens it', async () => {
    refusals.remaining = 2;
    const { container } = render(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );

    await waitFor(() =>
      expect(container.textContent).toContain(
        'The link to this file expired before it finished loading.',
      ),
    );
    expect(container.textContent).not.toContain('403');

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(container.querySelector('canvas.ok-pdf-page')).not.toBeNull());
    expect(container.textContent).not.toContain('Failed to load PDF');
  });

  test('a link whose lifetime ran out is fetched again like an expired one', async () => {
    linkAnswers('lifetime-exceeded');
    refusals.remaining = 1;
    const { container } = render(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );

    await waitFor(() => expect(container.querySelector('canvas.ok-pdf-page')).not.toBeNull());
    expect(requested).toEqual([URL_OF_PDF, URL_OF_PDF]);
  });

  test('a 403 that is not an expired link says access was refused, never that the link expired, and is not fetched again', async () => {
    linkAnswers(
      JSON.stringify({
        code: 'FORBIDDEN',
        message: 'Forbidden',
        data: { type: 'urn:openknowledge:error:forbidden' },
      }),
      'application/json',
    );
    refusals.remaining = 2;
    const { container } = render(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );

    await waitFor(() =>
      expect(container.textContent).toContain(
        'This file could not be opened because access to it was refused.',
      ),
    );
    expect(container.textContent).not.toContain('expired');
    expect(container.textContent).not.toContain('403');
    expect(requested).toEqual([URL_OF_PDF]);
    expect(probed).toEqual([URL_OF_PDF]);
  });
});
