import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

interface FakeTask {
  promise: Promise<unknown>;
  destroyed: boolean;
  destroy: () => Promise<void>;
}

const requested: string[] = [];
const scriptedTasks: Array<() => FakeTask> = [];
const noSavedCopy = async (): Promise<Blob | null> => null;
let readSavedCopy: (url: string) => Promise<Blob | null> = noSavedCopy;

vi.mock(import('@/lib/offline-assets'), async (importOriginal) => ({
  ...(await importOriginal()),
  readOfflineAssetForUrl: (url: string) => readSavedCopy(url),
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: (source: { url?: string }) => {
    requested.push(source.url ?? 'data');
    const next = scriptedTasks.shift();
    if (next === undefined) throw new Error(`no PDF task scripted for ${source.url ?? 'data'}`);
    return next();
  },
}));

const { PdfViewer } = await import('./Pdf.tsx');
await import('pdfjs-dist');

const URL_OF_PDF = '/v1/brains/local/assets/download?path=nested%2Freport.pdf';
const OUT_OF_SCOPE_TEXT =
  "This file is outside what's open here. To view it, open the brain or folder that holds it.";
const originalFetch = globalThis.fetch;

function taskOf(promise: Promise<unknown>): FakeTask {
  promise.catch(() => {});
  const task: FakeTask = {
    promise,
    destroyed: false,
    destroy: async () => {
      task.destroyed = true;
    },
  };
  return task;
}

function refused403(): Error {
  return Object.assign(new Error('Unexpected server response (403) while retrieving PDF'), {
    name: 'ResponseException',
    status: 403,
  });
}

function conflict409(): Error {
  return Object.assign(new Error('Unexpected server response (409) while retrieving PDF'), {
    name: 'ResponseException',
    status: 409,
  });
}

const page = {
  getViewport: ({ scale }: { scale: number }) => ({ width: 200 * scale, height: 200 * scale }),
  render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
};

function documentOf(numPages: number, getPage: () => Promise<unknown>) {
  return { numPages, getPage, loadingTask: { destroy: async () => undefined } };
}

function pathEscapeAnswer(): Response {
  return new Response(
    JSON.stringify({
      type: 'urn:openknowledge:error:path-escape',
      title: 'Path is outside this server’s content scope.',
      status: 403,
    }),
    { status: 403, headers: { 'content-type': 'application/problem+json' } },
  );
}

async function drainPendingWork() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  readSavedCopy = noSavedCopy;
  requested.length = 0;
  scriptedTasks.length = 0;
});

describe('a PDF load owns everything it produced', () => {
  test('a revision that is refused outright shows none of the previous revision’s pages', async () => {
    scriptedTasks.push(() => taskOf(Promise.resolve(documentOf(2, async () => page))));
    scriptedTasks.push(() => taskOf(Promise.reject(refused403())));
    globalThis.fetch = (async () => pathEscapeAnswer()) as typeof fetch;

    const view = renderWithI18n(
      <PdfViewer
        url={URL_OF_PDF}
        version={{ kind: 'known', version: 'a' }}
        title="report.pdf"
        fileName="report.pdf"
      />,
    );
    await waitFor(() => expect(screen.getByLabelText('Page 2')).toBeTruthy());

    view.rerender(
      <PdfViewer
        url={URL_OF_PDF}
        version={{ kind: 'known', version: 'b' }}
        title="report.pdf"
        fileName="report.pdf"
      />,
    );

    await waitFor(() => expect(view.container.textContent).toContain(OUT_OF_SCOPE_TEXT));
    expect(requested).toHaveLength(2);
    expect(screen.queryByLabelText('Page 1')).toBeNull();
    expect(screen.queryByLabelText('Page number')).toBeNull();
  });

  test('a page render the retired load left pending reports no error on the next load', async () => {
    const pendingRender = Promise.withResolvers<unknown>();
    let renderRequested = false;
    let getPageCalls = 0;
    scriptedTasks.push(() =>
      taskOf(
        Promise.resolve(
          documentOf(1, () => {
            getPageCalls += 1;
            if (getPageCalls === 1) return Promise.resolve(page);
            renderRequested = true;
            return pendingRender.promise;
          }),
        ),
      ),
    );
    scriptedTasks.push(() => taskOf(new Promise(() => {})));

    const view = renderWithI18n(
      <PdfViewer
        url={URL_OF_PDF}
        version={{ kind: 'known', version: 'a' }}
        title="report.pdf"
        fileName="report.pdf"
      />,
    );
    await waitFor(() => expect(renderRequested).toBe(true));

    view.rerender(
      <PdfViewer
        url={URL_OF_PDF}
        version={{ kind: 'known', version: 'b' }}
        title="report.pdf"
        fileName="report.pdf"
      />,
    );
    await waitFor(() => expect(requested).toHaveLength(2));

    pendingRender.reject(new Error('Transport destroyed'));
    await drainPendingWork();

    expect(view.container.textContent).not.toContain('Transport destroyed');
    expect(view.container.textContent).toContain('Loading PDF');
  });

  test('closing the viewer during the refusal probe aborts the probe and starts no second load', async () => {
    const probeSignals: Array<AbortSignal | undefined> = [];
    const probe = Promise.withResolvers<Response>();
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      probeSignals.push(init?.signal ?? undefined);
      return probe.promise;
    }) as typeof fetch;
    scriptedTasks.push(() => taskOf(Promise.reject(refused403())));
    scriptedTasks.push(() => taskOf(new Promise(() => {})));

    const view = renderWithI18n(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );
    await waitFor(() => expect(probeSignals).toHaveLength(1));

    view.unmount();
    probe.resolve(new Response(null, { status: 200 }));
    await drainPendingWork();

    expect(requested).toEqual([URL_OF_PDF]);
    expect(probeSignals).toHaveLength(1);
    expect(probeSignals[0]?.aborted).toBe(true);
  });

  test.each([
    { viewer: 'a viewer', linkProps: {} },
    { viewer: 'a linked viewer', linkProps: { onLinkLoaded: () => {}, onLinkFailed: () => {} } },
  ])('closing $viewer before pdf.js is ready starts no document load', async ({ linkProps }) => {
    scriptedTasks.push(() => taskOf(new Promise(() => {})));

    const view = renderWithI18n(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" {...linkProps} />,
    );
    expect(view.container.textContent).toContain('Loading PDF');

    view.unmount();
    await drainPendingWork();

    expect(requested).toEqual([]);
  });

  test('closing the viewer while a not-ready answer is classified aborts the classification read', async () => {
    const readSignals: Array<AbortSignal | undefined> = [];
    const read = Promise.withResolvers<Response>();
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      readSignals.push(init?.signal ?? undefined);
      return read.promise;
    }) as typeof fetch;
    scriptedTasks.push(() => taskOf(Promise.reject(conflict409())));

    const view = renderWithI18n(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );
    await waitFor(() => expect(readSignals).toHaveLength(1));

    view.unmount();
    read.resolve(new Response(null, { status: 200 }));
    await drainPendingWork();

    expect(requested).toEqual([URL_OF_PDF]);
    expect(readSignals).toHaveLength(1);
    expect(readSignals[0]?.aborted).toBe(true);
  });

  test('closing the viewer while its saved copy is read opens no document from that copy', async () => {
    const savedRead = Promise.withResolvers<Blob | null>();
    const savedUrls: string[] = [];
    readSavedCopy = (url) => {
      savedUrls.push(url);
      return savedRead.promise;
    };
    scriptedTasks.push(() => taskOf(Promise.reject(new TypeError('Failed to fetch'))));
    scriptedTasks.push(() => taskOf(new Promise(() => {})));

    const view = renderWithI18n(
      <PdfViewer url={URL_OF_PDF} title="report.pdf" fileName="report.pdf" />,
    );
    await waitFor(() => expect(savedUrls).toEqual([URL_OF_PDF]));

    const saved = new Blob([new Uint8Array([37, 80, 68, 70])], { type: 'application/pdf' });
    const bytesRead = Promise.withResolvers<void>();
    const readBytes = saved.arrayBuffer.bind(saved);
    saved.arrayBuffer = async () => {
      const bytes = await readBytes();
      bytesRead.resolve();
      return bytes;
    };

    view.unmount();
    savedRead.resolve(saved);
    await act(async () => {
      await bytesRead.promise;
    });
    await drainPendingWork();

    expect(requested).toEqual([URL_OF_PDF]);
  });
});

function invalidPdf(): Error {
  return Object.assign(new Error('Invalid PDF structure.'), { name: 'InvalidPDFException' });
}

function notReadyAnswer(state: 'uploading' | 'incomplete' = 'uploading'): Response {
  return new Response(
    JSON.stringify({
      type: 'urn:openknowledge:error:asset-not-ready',
      title: 'Not ready.',
      status: 409,
      state,
    }),
    { status: 409, headers: { 'content-type': 'application/problem+json' } },
  );
}

test.each([
  ['uploading', 'uploading', 'report.pdf, Uploading'],
  ['incomplete', 'unfinished', "Couldn't finish uploading report.pdf"],
] as const)(
  'a 409 for an %s PDF names the file and shows its upload state instead of a load error',
  async (state, view, name) => {
    scriptedTasks.push(() => taskOf(Promise.reject(conflict409())));
    globalThis.fetch = async () => notReadyAnswer(state);
    const { container } = renderWithI18n(
      <PdfViewer url="/docs/report.pdf" title="report.pdf" fileName="report.pdf" />,
    );
    const status = await screen.findByRole('status', { name });
    expect(status.getAttribute('data-upload-state')).toBe(view);
    expect(container.querySelector('.ok-pdf-error')).toBeNull();
    expect(requested).toEqual(['/docs/report.pdf']);
  },
);

function viewerAt(version: string) {
  return (
    <>
      <PdfViewer
        url={URL_OF_PDF}
        version={{ kind: 'known', version }}
        title="report.pdf"
        fileName="report.pdf"
      />
      <button type="button">Outside the viewer</button>
    </>
  );
}

async function renderTwoPageRevision() {
  scriptedTasks.push(() => taskOf(Promise.resolve(documentOf(2, async () => page))));
  const view = renderWithI18n(viewerAt('a'));
  await waitFor(() => expect(screen.getByLabelText('Page 2')).toBeTruthy());
  return view;
}

describe('a failed revision keeps keyboard focus in the viewer', () => {
  test('focus on the page number moves to the refusal that replaced the pages', async () => {
    const view = await renderTwoPageRevision();
    scriptedTasks.push(() => taskOf(Promise.reject(refused403())));
    globalThis.fetch = (async () => pathEscapeAnswer()) as typeof fetch;
    await userEvent.click(screen.getByLabelText('Page number'));
    expect(document.activeElement).toBe(screen.getByLabelText('Page number'));

    view.rerender(viewerAt('b'));

    await waitFor(() => expect(view.container.textContent).toContain(OUT_OF_SCOPE_TEXT));
    expect(screen.queryByLabelText('Page number')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.textContent).toContain(OUT_OF_SCOPE_TEXT);
  });

  test('focus on a thumbnail moves to Retry when the failed revision can be retried', async () => {
    const view = await renderTwoPageRevision();
    scriptedTasks.push(() => taskOf(Promise.reject(invalidPdf())));
    await userEvent.click(screen.getByRole('button', { name: 'Show thumbnails' }));
    await userEvent.click(screen.getByRole('button', { name: 'Jump to page 2' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Jump to page 2' }));

    view.rerender(viewerAt('b'));

    await waitFor(() => expect(view.container.textContent).toContain('Invalid PDF structure.'));
    expect(screen.queryByRole('button', { name: 'Jump to page 2' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Retry' }));
  });

  test('focus on Retry lands on Retry again when the retry fails again', async () => {
    scriptedTasks.push(() => taskOf(Promise.reject(invalidPdf())));
    renderWithI18n(viewerAt('a'));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const retried = Promise.withResolvers<unknown>();
    scriptedTasks.push(() => taskOf(retried.promise));
    retry.focus();
    expect(document.activeElement).toBe(retry);

    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(requested).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
    expect(document.activeElement).toBe(document.body);

    retried.reject(invalidPdf());

    const again = await screen.findByRole('button', { name: 'Retry' });
    expect(again).not.toBe(retry);
    expect(document.activeElement).toBe(again);
  });

  test('focus on the zoom control moves to the upload placeholder when the revision is not ready', async () => {
    const view = await renderTwoPageRevision();
    scriptedTasks.push(() => taskOf(Promise.reject(conflict409())));
    globalThis.fetch = (async () => notReadyAnswer()) as typeof fetch;
    await userEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Zoom in' }));

    view.rerender(viewerAt('b'));

    const placeholder = await screen.findByRole('status', {
      name: 'report.pdf, Uploading',
    });
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.contains(placeholder)).toBe(true);
  });

  test.each([
    { target: 'the thumbnails toggle inside the viewer', name: 'Show thumbnails' },
    { target: 'a control outside the viewer', name: 'Outside the viewer' },
  ])('focus on $target stays where it is when the revision fails', async ({ name }) => {
    const view = await renderTwoPageRevision();
    scriptedTasks.push(() => taskOf(Promise.reject(refused403())));
    globalThis.fetch = (async () => pathEscapeAnswer()) as typeof fetch;
    const focused = screen.getByRole('button', { name });
    await userEvent.click(focused);
    expect(document.activeElement).toBe(focused);

    view.rerender(viewerAt('b'));

    await waitFor(() => expect(view.container.textContent).toContain(OUT_OF_SCOPE_TEXT));
    expect(document.activeElement).toBe(focused);
  });
});
