import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { i18n } from '@/lib/i18n';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { LargeFileView } = await import('./LargeFileEditorState.tsx');
const { DocumentErrorBoundary } = await import('./DocumentErrorBoundary.tsx');
const { SyncPageSizeError } = await import('@/editor/document-refusals');
const { PageListProvider, PUSH_REFRESH_COALESCE_MS } = await import('./PageListContext.tsx');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { getPageListCache, pageListListedRefreshAttempt } = await import('@/editor/page-list-cache');
const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
const { emitDocumentsChanged } = await import('@/lib/documents-events');
const { ReadOnlyEditLimitNote } = await import('./ReadOnlyEditLimitNote.tsx');

const KiB = 1024;
const originalFetch = globalThis.fetch;
let textReads: string[] = [];

function servePage(page: {
  documentPath: string;
  docExt: string;
  size: number;
  text: string;
  modified?: string;
}): void {
  listBrainEntries.mockImplementation(async () =>
    listingOf([
      {
        kind: 'document',
        documentPath: page.documentPath,
        docExt: page.docExt,
        size: page.size,
        modified: page.modified ?? '2026-10-01T00:00:00.000Z',
      },
    ]),
  );
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = assetRoutePath(input);
    if (path !== null) {
      textReads.push(path);
      return Promise.resolve(new Response(page.text));
    }
    return Promise.resolve(new Response('not stubbed', { status: 404 }));
  }) as typeof globalThis.fetch;
}

function RefusedForEditing({ documentPath }: { documentPath: string }): never {
  throw new SyncPageSizeError(documentPath);
}

async function refusedForEditing(documentPath: string) {
  const view = render(
    <PageListProvider>
      <DocumentErrorBoundary
        activePath={documentPath}
        onRecycle={() => Promise.reject(new SyncPageSizeError(documentPath))}
      >
        <RefusedForEditing documentPath={documentPath} />
      </DocumentErrorBoundary>
    </PageListProvider>,
  );
  await waitFor(() => expect(getPageListCache()?.pages.has(documentPath)).toBe(true));
  return view.container;
}

async function show(documentPath: string, size: number) {
  const view = render(
    <PageListProvider>
      <LargeFileView documentPath={documentPath} size={size} limit={DOCUMENT_OPEN_BYTE_LIMIT} />
    </PageListProvider>,
  );
  await waitFor(() => expect(getPageListCache()?.pages.has(documentPath)).toBe(true));
  return view.container;
}

const FIRST_VIEWER_MOUNT_MS = 20_000;

async function mountFirstViewer() {
  try {
    servePage({
      documentPath: 'first-mount.md',
      docExt: '.md',
      size: 600 * KiB,
      text: 'first mount\n',
    });
    const container = await show('first-mount.md', 600 * KiB);
    await waitFor(
      () => expect(container.querySelector('[data-text-viewer-state="loaded"]')).not.toBeNull(),
      { timeout: FIRST_VIEWER_MOUNT_MS },
    );
  } finally {
    resetPage();
  }
}

function resetPage() {
  cleanup();
  textReads = [];
  globalThis.fetch = originalFetch;
  listBrainEntries.mockReset();
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  __resetDocumentListInflightForTests();
}

afterEach(resetPage);

describe('a page over the open limit on a local project', () => {
  beforeAll(mountFirstViewer);

  test('shows its text read-only, read from the page file, and says why it cannot be edited', async () => {
    servePage({
      documentPath: 'notes/big.md',
      docExt: '.md',
      size: 600 * KiB,
      text: '# Big page\n\nEvery word is still here.\n',
    });
    const container = await show('notes/big.md', 600 * KiB);

    await waitFor(() =>
      expect(
        container.querySelector('[data-text-viewer-state="loaded"] .cm-content'),
      ).not.toBeNull(),
    );
    const content = container.querySelector('.cm-content');
    expect(content?.textContent).toContain('Every word is still here.');
    expect(content?.getAttribute('aria-readonly')).toBe('true');
    expect(textReads).toEqual(['notes/big.md']);
    const note = screen.getByTestId('read-only-edit-limit-note');
    expect(note.textContent).toContain('600 KiB');
    expect(note.textContent).toContain('512 KiB');
    expect(screen.queryByRole('heading', { name: /file too large to open/i })).toBeNull();
  });

  test.each([
    { documentPath: 'guides/intro.mdx', docExt: '.mdx', file: 'guides/intro.mdx' },
    { documentPath: 'data/export.json', docExt: '', file: 'data/export.json' },
  ])('reads $file, the file the page lives in', async ({ documentPath, docExt, file }) => {
    servePage({ documentPath, docExt, size: 700 * KiB, text: 'long body\n' });
    const container = await show(documentPath, 700 * KiB);

    await waitFor(() =>
      expect(container.querySelector('[data-text-viewer-state="loaded"]')).not.toBeNull(),
    );
    expect(textReads).toEqual([file]);
    expect(screen.getByTestId('read-only-edit-limit-note').textContent).toContain(
      file.split('/').pop(),
    );
  });
});

describe('a page that cannot open as text', () => {
  test('a local page over the 1 MiB text limit is refused with that limit, and its body is never read', async () => {
    servePage({
      documentPath: 'logs/huge.md',
      docExt: '.md',
      size: 2048 * KiB,
      text: 'never read\n',
    });
    await show('logs/huge.md', 2048 * KiB);

    const heading = screen.getByRole('heading', { name: /file too large to open/i });
    expect(heading).toBeTruthy();
    expect(screen.getByText(/logs\/huge\.md is/).textContent).toContain('2 MiB');
    expect(screen.getByText(/logs\/huge\.md is/).textContent).toContain('1 MiB');
    expect(screen.queryByTestId('read-only-edit-limit-note')).toBeNull();
    expect(textReads).toEqual([]);
  });

  test('a page over the text limit whose name holds a bidi override is refused under its escaped name', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    const documentPath = `logs/hu${rlo}ge.md`;
    servePage({ documentPath, docExt: '.md', size: 2048 * KiB, text: 'never read\n' });
    await show(documentPath, 2048 * KiB);

    expect(screen.getByRole('heading', { name: /file too large to open/i })).toBeTruthy();
    const description = screen.getByText(/ is 2 MiB/);
    expect(description.textContent).toContain(`logs/hu${shown}ge.md is 2 MiB`);
    expect(description.textContent).not.toContain(rlo);
  });

  test('a cloud page over the open limit is refused with the open limit, and nothing is read', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    setBrowserBrainId('p1');
    servePage({
      documentPath: 'notes/big.md',
      docExt: '.md',
      size: 600 * KiB,
      text: 'never read\n',
    });
    await show('notes/big.md', 600 * KiB);

    expect(screen.getByRole('heading', { name: /file too large to open/i })).toBeTruthy();
    expect(screen.getByText(/notes\/big\.md is/).textContent).toContain('512 KiB');
    expect(screen.queryByTestId('read-only-edit-limit-note')).toBeNull();
    expect(textReads).toEqual([]);
  });
});

describe('a page the server refused to load for editing', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  describe('and the text viewer shows', () => {
    beforeAll(mountFirstViewer);

    test('on a local project it shows the page read-only with its listed size, not an error', async () => {
      servePage({
        documentPath: 'notes/big.md',
        docExt: '.md',
        size: 600 * KiB,
        text: '# Big page\n\nEvery word is still here.\n',
      });
      const container = await refusedForEditing('notes/big.md');

      await waitFor(() =>
        expect(
          container.querySelector('[data-text-viewer-state="loaded"] .cm-content'),
        ).not.toBeNull(),
      );
      expect(container.querySelector('.cm-content')?.textContent).toContain(
        'Every word is still here.',
      );
      expect(textReads).toEqual(['notes/big.md']);
      const note = screen.getByTestId('read-only-edit-limit-note');
      expect(note.textContent).toContain('big.md is 600 KiB');
      expect(note.textContent).toContain('512 KiB');
      expect(screen.queryByText(/This cloud page exceeds/)).toBeNull();
      expect(screen.queryByRole('heading', { name: /file too large to open/i })).toBeNull();
    });

    test('on a local project whose listing still shows the page small, it says the page is over the line without a size', async () => {
      servePage({
        documentPath: 'notes/grown.md',
        docExt: '.md',
        size: 8,
        text: '# Grown since listed\n',
      });
      const container = await refusedForEditing('notes/grown.md');

      await waitFor(() =>
        expect(container.querySelector('[data-text-viewer-state="loaded"]')).not.toBeNull(),
      );
      expect(textReads).toEqual(['notes/grown.md']);
      expect(screen.getByTestId('read-only-edit-limit-note').textContent).toContain(
        'grown.md is over the 512 KiB limit for editing',
      );
    });
  });

  test('on a local project, a page trimmed below the line on disk opens for editing without a reload', async () => {
    servePage({
      documentPath: 'notes/big.md',
      docExt: '.md',
      size: 600 * KiB,
      text: '# Big page\n',
    });
    let refused = true;
    const onRecycle = vi.fn(async () => {
      refused = false;
    });
    function Editor({ documentPath }: { documentPath: string }) {
      if (refused) throw new SyncPageSizeError(documentPath);
      return <div data-testid="page-editor" />;
    }
    render(
      <PageListProvider>
        <DocumentErrorBoundary activePath="notes/big.md" onRecycle={onRecycle}>
          <Editor documentPath="notes/big.md" />
        </DocumentErrorBoundary>
      </PageListProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('read-only-edit-limit-note').textContent).toContain(
        'big.md is 600 KiB',
      ),
    );
    expect(onRecycle).not.toHaveBeenCalled();

    servePage({
      documentPath: 'notes/big.md',
      docExt: '.md',
      size: 300 * KiB,
      text: '# Big page\n',
    });
    emitDocumentsChanged(['files']);

    expect(await screen.findByTestId('page-editor')).toBeTruthy();
    expect(onRecycle).toHaveBeenCalledTimes(1);
    expect(onRecycle).toHaveBeenCalledWith('notes/big.md');
    expect(screen.queryByTestId('read-only-edit-limit-note')).toBeNull();
  });

  test('on a local project, a refused page whose listing still shows it small is retried once, not in a loop', async () => {
    servePage({ documentPath: 'notes/grown.md', docExt: '.md', size: 8, text: '# Grown\n' });
    const onRecycle = vi.fn(async () => {});
    function Editor({ documentPath }: { documentPath: string }): never {
      throw new SyncPageSizeError(documentPath);
    }
    render(
      <PageListProvider>
        <DocumentErrorBoundary activePath="notes/grown.md" onRecycle={onRecycle}>
          <Editor documentPath="notes/grown.md" />
        </DocumentErrorBoundary>
      </PageListProvider>,
    );
    await waitFor(() => expect(onRecycle).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId('read-only-edit-limit-note').textContent).toContain(
        'grown.md is over the 512 KiB limit for editing',
      ),
    );
    const before = pageListListedRefreshAttempt();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        emitDocumentsChanged(['files']);
        await vi.advanceTimersByTimeAsync(PUSH_REFRESH_COALESCE_MS);
      });
      expect(pageListListedRefreshAttempt()).toBeGreaterThan(before);
      expect(listBrainEntries).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(onRecycle).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('on a local project a page listed over 1 MiB is refused with that limit, and its body is never read', async () => {
    servePage({
      documentPath: 'logs/huge.md',
      docExt: '.md',
      size: 2048 * KiB,
      text: 'never read\n',
    });
    await refusedForEditing('logs/huge.md');

    expect(screen.getByRole('heading', { name: /file too large to open/i })).toBeTruthy();
    expect(screen.getByText(/logs\/huge\.md is/).textContent).toContain('1 MiB');
    expect(screen.queryByTestId('read-only-edit-limit-note')).toBeNull();
    expect(textReads).toEqual([]);
  });

  test('on a cloud project it keeps the page-size error and its recheck', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    setBrowserBrainId('p1');
    servePage({
      documentPath: 'notes/big.md',
      docExt: '.md',
      size: 600 * KiB,
      text: 'never read\n',
    });
    await refusedForEditing('notes/big.md');

    expect(screen.getByText(/This cloud page exceeds the 512 KiB open limit/)).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Check again after the page is smaller' }),
    ).toBeTruthy();
    expect(screen.queryByTestId('read-only-edit-limit-note')).toBeNull();
    expect(textReads).toEqual([]);
  });
});

describe('the read-only note names the file safely', () => {
  test.each([600 * KiB, undefined])(
    'a file name with a bidi override shows escaped, size %s',
    (size) => {
      const rlo = String.fromCodePoint(0x202e);
      const shown = `${String.fromCharCode(92)}u202e`;
      render(
        <ReadOnlyEditLimitNote
          fileName={`big${rlo}dm.ts`}
          size={size}
          limit={DOCUMENT_OPEN_BYTE_LIMIT}
        />,
      );

      const note = screen.getByTestId('read-only-edit-limit-note');
      expect(note.textContent).toContain(`big${shown}dm.ts`);
      expect(note.textContent).not.toContain(rlo);
    },
  );
});

describe('the read-only note follows the interface language', () => {
  afterEach(() => {
    i18n.activate('en');
  });

  test('sizes read with the decimal separator of the active locale', () => {
    i18n.load('de', {});
    i18n.activate('de');
    render(
      <ReadOnlyEditLimitNote
        fileName="big.md"
        size={1.5 * 1024 * KiB}
        limit={DOCUMENT_OPEN_BYTE_LIMIT}
      />,
    );

    expect(screen.getByTestId('read-only-edit-limit-note').textContent).toContain(
      'big.md is 1,5 MiB',
    );
  });
});
