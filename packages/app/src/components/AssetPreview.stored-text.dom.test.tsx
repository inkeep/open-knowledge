import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { isTextDocumentName } from '@inkeep/openknowledge-core/constants/upload';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';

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

interface StoredFile {
  readonly path: string;
  readonly assetClass?: string;
  readonly assetReason?:
    | 'over_edit_limit'
    | 'not_utf8'
    | 'svg'
    | 'page_collision'
    | 'protected_location'
    | 'conversion_failed'
    | 'retained_as_asset';
  readonly size?: number;
  readonly state?: 'uploading' | 'incomplete';
  readonly body?: () => BodyInit;
  readonly answer?: () => Response;
}

const originalFetch = globalThis.fetch;
let requested: string[] = [];

function asciiWith(length: number, overrides: Readonly<Record<number, number>>): Uint8Array {
  const bytes = new Uint8Array(length).fill(0x61);
  for (const [offset, byte] of Object.entries(overrides)) bytes[Number(offset)] = byte;
  return bytes;
}

function serveCloud(files: readonly StoredFile[]): void {
  const inferredReason = (file: StoredFile): StoredFile['assetReason'] => {
    if (file.state !== undefined) return undefined;
    if (file.path.toLowerCase().endsWith('.svg')) return 'svg';
    if ((file.size ?? 64) > DOCUMENT_OPEN_BYTE_LIMIT) return 'over_edit_limit';
    if (file.assetClass !== undefined && file.assetClass !== 'text') return 'not_utf8';
    if (file.assetReason !== undefined) return file.assetReason;
    return file.assetClass === 'text' && isTextDocumentName(file.path)
      ? 'conversion_failed'
      : undefined;
  };
  listBrainEntries.mockImplementation(async () =>
    listingOf(
      files.map((file) => ({
        kind: 'asset',
        path: file.path,
        docExt: '',
        assetExt: file.path.includes('.') ? file.path.slice(file.path.lastIndexOf('.') + 1) : '',
        mediaKind: null,
        size: file.size ?? 64,
        modified: '2026-10-01T00:00:00.000Z',
        sha256: 'a'.repeat(64),
        ...(file.assetClass === undefined ? {} : { assetClass: file.assetClass }),
        ...(inferredReason(file) === undefined ? {} : { assetReason: inferredReason(file) }),
        ...(file.state === undefined ? {} : { state: file.state }),
      })),
    ),
  );
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    requested.push(`${url.pathname}${url.search}`);
    if (url.pathname === '/v1/brains/p1/assets/download') {
      const file = files.find((candidate) => candidate.path === url.searchParams.get('path'));
      if (file?.answer !== undefined) return Promise.resolve(file.answer());
      if (file?.body !== undefined) return Promise.resolve(new Response(file.body()));
      return Promise.resolve(new Response('Not found', { status: 404 }));
    }
    return Promise.resolve(new Response('not stubbed', { status: 404 }));
  }) as typeof globalThis.fetch;
}

async function preview(
  path: string,
  mediaKind: 'text' | 'excalidraw' | 'image' | null,
  notText?: boolean,
) {
  const view = render(
    <PageListProvider>
      <AssetPreview assetPath={path} mediaKind={mediaKind} notText={notText} />
    </PageListProvider>,
  );
  await waitFor(() => expect(getPageListCache()?.assetPaths.has(path)).toBe(true));
  return view.container;
}

const assetReads = (path: string) =>
  requested.filter(
    (request) =>
      request ===
      `/v1/brains/p1/assets/download?path=${encodeURIComponent(path)}&etag=${'a'.repeat(64)}`,
  );

beforeEach(() => {
  requested = [];
  window.history.replaceState(null, '', '/projects/p1/');
  setBrowserBrainId('p1');
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  listBrainEntries.mockReset();
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  __resetServerCapabilitiesStoreForTests();
});

describe('a stored file opened on the cloud', () => {
  test('a file name with a bidi override shows escaped on the file card', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    const path = `bills/inv${rlo}fdp.exe`;
    serveCloud([{ path, assetClass: 'generic' }]);
    const container = await preview(path, null);

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(container.textContent).toContain(`inv${shown}fdp.exe`);
    expect(container.textContent).not.toContain(rlo);
  });

  test('a text file whose name holds a bidi override opens under its escaped name', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    const path = `src/notes${rlo}txt.ts`;
    serveCloud([{ path, assetClass: 'text', body: () => 'export const answer = 42;\n' }]);
    const container = await preview(path, null);

    await waitFor(() =>
      expect(container.querySelector('[data-text-viewer-state="loaded"]')).not.toBeNull(),
    );
    expect(screen.getByRole('region', { name: `notes${shown}txt.ts` })).toBeTruthy();
    expect(screen.queryByRole('region', { name: `notes${rlo}txt.ts` })).toBeNull();
  });

  test('a text file opens read-only from the stored file link, not the project API', async () => {
    const source = 'export const answer = 42;\n';
    serveCloud([{ path: 'src/a.ts', assetClass: 'text', body: () => source }]);
    const container = await preview('src/a.ts', null);

    await waitFor(() =>
      expect(
        container.querySelector('[data-text-viewer-state="loaded"] .cm-content'),
      ).not.toBeNull(),
    );
    expect(container.querySelector('.cm-content')?.textContent).toContain('answer = 42');
    expect(container.querySelector('.cm-content')?.getAttribute('aria-readonly')).toBe('true');
    expect(assetReads('src/a.ts')).toHaveLength(1);
    expect(
      requested.filter(
        (request) =>
          request.includes('/v1/') && !request.startsWith('/v1/brains/p1/assets/download?'),
      ),
    ).toEqual([]);
  });

  test('a stored file link that expired before its body was read is fetched again and the text loads', async () => {
    const answers = [
      () => new Response('expired', { status: 403 }),
      () => new Response('export const fresh = 1;\n'),
    ];
    serveCloud([
      {
        path: 'src/late.ts',
        assetClass: 'text',
        answer: () =>
          (answers.shift() ?? answers[0] ?? (() => new Response('', { status: 500 })))(),
      },
    ]);
    const container = await preview('src/late.ts', null);

    await waitFor(() =>
      expect(
        container.querySelector('[data-text-viewer-state="loaded"] .cm-content'),
      ).not.toBeNull(),
    );
    expect(container.querySelector('.cm-content')?.textContent).toContain('fresh = 1');
    expect(assetReads('src/late.ts')).toHaveLength(2);
  });

  test('a stored file link that keeps expiring says so in plain words and offers Retry', async () => {
    let expiring = true;
    serveCloud([
      {
        path: 'src/stale.ts',
        assetClass: 'text',
        answer: () =>
          expiring
            ? new Response('expired', { status: 403 })
            : new Response('export const later = 2;\n'),
      },
    ]);
    const container = await preview('src/stale.ts', null);

    await waitFor(() =>
      expect(container.querySelector('[data-text-viewer-state="error"]')).not.toBeNull(),
    );
    expect(container.textContent).toContain(
      'The link to this file expired before it finished loading.',
    );
    expect(container.textContent).not.toContain('HTTP 403');
    expiring = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(
        container.querySelector('[data-text-viewer-state="loaded"] .cm-content'),
      ).not.toBeNull(),
    );
    expect(container.querySelector('.cm-content')?.textContent).toContain('later = 2');
  });

  test('a character cut at byte 8000 still opens as text', async () => {
    const source = `${'a'.repeat(7998)}€ tail\n`;
    serveCloud([{ path: 'notes/cut.txt', assetClass: 'text', body: () => source }]);
    const container = await preview('notes/cut.txt', 'text');

    await waitFor(() =>
      expect(
        container.querySelector('[data-text-viewer-state="loaded"] .cm-content'),
      ).not.toBeNull(),
    );
    expect(container.querySelector('.cm-content')?.textContent).toContain('€ tail');
  });

  test.each([
    { name: 'a NUL in the first 8000 bytes', bytes: asciiWith(9000, { 7999: 0x00 }) },
    { name: 'Latin-1 bytes', bytes: Uint8Array.from('Grüße aus Köln\n', (c) => c.charCodeAt(0)) },
  ])('a .txt holding $name shows the file card with no View as text', async ({ bytes }) => {
    serveCloud([{ path: 'notes/blob.txt', body: () => bytes }]);
    const container = await preview('notes/blob.txt', 'text');

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    expect(assetReads('notes/blob.txt')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain('blob.txt holds binary data');
  });

  test('a file over the 1 MiB text limit shows the file card and its body is never requested', async () => {
    serveCloud([
      {
        path: 'logs/app.log',
        assetClass: 'text',
        size: 2 * 1024 * 1024,
        body: () => 'x'.repeat(2 * 1024 * 1024),
      },
    ]);
    const container = await preview('logs/app.log', 'text');

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    expect(assetReads('logs/app.log')).toEqual([]);
  });

  test('a file the cloud classed as not text shows the file card and is never read', async () => {
    serveCloud([{ path: 'bin/tool.exe', assetClass: 'generic', body: () => 'MZ' }]);
    const container = await preview('bin/tool.exe', null);

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    expect(assetReads('bin/tool.exe')).toEqual([]);
  });

  test('a body that runs past 1 MiB stops being read and shows the file card', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    let pulled = 0;
    serveCloud([
      {
        path: 'logs/growing.log',
        assetClass: 'text',
        size: 1024,
        body: () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(chunk);
            },
          }),
      },
    ]);
    const container = await preview('logs/growing.log', 'text');

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
    expect(pulled * chunk.byteLength).toBeLessThanOrEqual(
      ASSET_TEXT_MAX_BYTES + 2 * chunk.byteLength,
    );
  });

  test('a file the host refused as not text shows the file card with no View as text, and says why', async () => {
    serveCloud([{ path: 'notes/blob.txt', body: () => 'text' }]);
    const container = await preview('notes/blob.txt', null, true);

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    const note = screen.getByRole('alert');
    expect(note.textContent).toBe(
      "blob.txt holds binary data or text in an encoding other than UTF-8, so it can't be shown as text. Download it to open it in another app.",
    );
    await waitFor(() => expect(document.activeElement).toBe(note));
  });

  test('an image that cannot be displayed is requested once more, then shows the file card with Download and Retry', async () => {
    serveCloud([{ path: 'media/photo.png', assetClass: 'png', size: 0, body: () => '' }]);
    const container = await preview('media/photo.png', 'image');

    const firstImage = await waitFor(() => {
      const found = container.querySelector('img');
      expect(found).not.toBeNull();
      return found as HTMLImageElement;
    });
    fireEvent.error(firstImage);
    const secondImage = await waitFor(() => {
      const found = container.querySelector('img');
      expect(found).not.toBe(firstImage);
      expect(found).not.toBeNull();
      return found as HTMLImageElement;
    });
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
    fireEvent.error(secondImage);

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(container.textContent).toContain('photo.png');
    expect(container.textContent).toContain('PNG');
    expect(container.textContent).not.toContain("Image couldn't be displayed");

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  test('a file the cloud recognised as a binary kind shows the file card without View as text and is never read', async () => {
    serveCloud([{ path: 'exports/deck.zip', assetClass: 'zip', body: () => 'PK' }]);
    const container = await preview('exports/deck.zip', null);

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    expect(assetReads('exports/deck.zip')).toEqual([]);
  });

  test('View as text on a file that is not text says why and keeps Download', async () => {
    serveCloud([
      {
        path: 'exports/feed.dat',
        assetClass: 'xml',
        body: () => Uint8Array.of(0xff, 0xfe, 0x3c, 0x00, 0x3f, 0x00, 0x78, 0x00),
      },
    ]);
    const container = await preview('exports/feed.dat', null);

    fireEvent.click(await screen.findByTestId('asset-preview-open-as-text'));

    const note = await screen.findByRole('alert');
    expect(note.textContent).toBe(
      "feed.dat holds binary data or text in an encoding other than UTF-8, so it can't be shown as text. Download it to open it in another app.",
    );
    await waitFor(() => expect(document.activeElement).toBe(note));
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    expect(container.querySelector('[data-text-viewer-state="loaded"]')).toBeNull();
  });
});

const reasonNotes = () => screen.queryAllByTestId('stored-file-reason-note');

describe('a stored text file on the cloud names why it is read-only', () => {
  test('a 700 KiB JSON file opens read-only as text and says it is over the editing limit', async () => {
    const source = `[${'"0123456789abcdef",\n'.repeat(37_000)}"end"]\n`;
    serveCloud([
      {
        path: 'fixtures.json',
        assetClass: 'text',
        assetReason: 'over_edit_limit',
        size: 700 * 1024,
        body: () => source,
      },
    ]);
    const container = await preview('fixtures.json', null);

    expect(screen.getByRole('status').textContent).toBe(
      'Read-only: fixtures.json is 700 KiB, over the 512 KiB limit for editing. Download it, make it smaller, delete this stored file, then upload the smaller UTF-8 file with the same name to edit it here.',
    );
    await waitFor(() =>
      expect(container.querySelector('.cm-content')?.getAttribute('aria-readonly')).toBe('true'),
    );
    expect(reasonNotes()).toHaveLength(1);
  });

  test('names no reason before the listing places the file, then only the true one', async () => {
    serveCloud([{ path: 'fixtures.json', assetClass: 'text', size: 700 * 1024, body: () => '[]' }]);
    const listFromServer = listBrainEntries.getMockImplementation();
    let releaseListing = (): void => {};
    listBrainEntries.mockImplementationOnce(
      (query, signal) =>
        new Promise((resolve, reject) => {
          releaseListing = () => listFromServer?.(query, signal).then(resolve, reject);
        }),
    );
    const shown: string[] = [];
    const observer = new MutationObserver(() => {
      for (const note of reasonNotes()) {
        const text = note.textContent ?? '';
        if (shown.at(-1) !== text) shown.push(text);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    onTestFinished(() => observer.disconnect());

    render(
      <PageListProvider>
        <AssetPreview assetPath="fixtures.json" mediaKind={null} />
      </PageListProvider>,
    );
    await waitFor(() => expect(listBrainEntries).toHaveBeenCalled());
    expect(reasonNotes()).toEqual([]);
    const announcement = screen.getByRole('status');
    expect(announcement.getAttribute('aria-atomic')).toBe('true');
    expect(announcement.textContent).toBe('');

    releaseListing();
    await waitFor(() => expect(getPageListCache()?.assetPaths.has('fixtures.json')).toBe(true));
    await waitFor(() => expect(reasonNotes()).toHaveLength(1));
    expect(screen.getByRole('status')).toBe(announcement);
    expect(announcement.textContent).toBe(
      'Read-only: fixtures.json is 700 KiB, over the 512 KiB limit for editing. Download it, make it smaller, delete this stored file, then upload the smaller UTF-8 file with the same name to edit it here.',
    );
    expect(reasonNotes()[0]?.getAttribute('role')).toBeNull();
    expect(shown).toEqual([
      'Read-only: fixtures.json is 700 KiB, over the 512 KiB limit for editing. Download it, make it smaller, delete this stored file, then upload the smaller UTF-8 file with the same name to edit it here.',
    ]);
  });

  test('a Latin-1 text file shows its file card and says it is not UTF-8 text', async () => {
    serveCloud([{ path: 'notes.txt', assetClass: 'generic', assetReason: 'not_utf8', size: 64 }]);
    const container = await preview('notes.txt', null);

    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe(
      "Read-only: notes.txt isn't UTF-8 text, so it can't be edited here.",
    );
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
    expect(assetReads('notes.txt')).toEqual([]);
  });

  test('an SVG shows as an image and says SVG images are not edited here', async () => {
    serveCloud([
      {
        path: 'diagrams/arch.svg',
        assetClass: 'svg',
        assetReason: 'svg',
        body: () => '<svg/>',
      },
    ]);
    await preview('diagrams/arch.svg', 'image');

    expect(screen.getByTestId('stored-file-reason-note').textContent).toBe(
      "Read-only: arch.svg is an SVG image, so it can't be edited here.",
    );
  });

  test.each([
    {
      path: 'README',
      body: '# not the page\n',
      assetReason: 'page_collision' as const,
      expected:
        'Read-only: README has a Markdown page with the same name. Rename or remove one of them to edit this file here.',
    },
    {
      path: 'notes/plan.txt',
      body: 'step one\n',
      assetReason: 'conversion_failed' as const,
      expected:
        "Read-only: plan.txt couldn't be converted to a document. Reload the brain, then report the problem if it stays read-only.",
    },
    {
      path: 'config/settings.json',
      body: '{"ok":true}\n',
      assetReason: 'retained_as_asset' as const,
      expected:
        'Read-only: settings.json was uploaded or replaced as a stored file. Delete it, then upload its UTF-8 contents again to make it an editable document.',
    },
  ])(
    'the small UTF-8 file $path opens read-only as text and names its retained-file cause',
    async ({ path, body, assetReason, expected }) => {
      serveCloud([{ path, assetClass: 'text', assetReason, body: () => body }]);
      const container = await preview(path, null);

      await waitFor(() =>
        expect(container.querySelector('.cm-content')?.getAttribute('aria-readonly')).toBe('true'),
      );
      expect(screen.getByRole('status').textContent).toBe(expected);
    },
  );

  test('an Excalidraw board over the 1 MiB viewer limit shows the card with Download and the editing limit', async () => {
    serveCloud([{ path: 'boards/huge.excalidraw', assetClass: 'text', size: 2 * 1024 * 1024 }]);
    const container = await preview('boards/huge.excalidraw', 'excalidraw');

    expect(screen.getByRole('status').textContent).toBe(
      'Read-only: huge.excalidraw is 2 MiB, over the 512 KiB limit for editing. Download it, make it smaller, delete this stored file, then upload the smaller UTF-8 file with the same name to edit it here.',
    );
    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(container.querySelector('[data-text-viewer]')).toBeNull();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    expect(assetReads('boards/huge.excalidraw')).toEqual([]);
  });

  test.each([
    { path: 'src/a.ts', assetClass: 'text', size: 1024 },
    { path: 'src/big.ts', assetClass: 'text', size: 600 * 1024 },
    { path: 'notes.txt', assetClass: 'generic', size: 64 },
  ])(
    '$path never shows the old note that sends editing to a synced folder',
    async ({ path, assetClass, size }) => {
      serveCloud([{ path, assetClass, size, body: () => 'x\n' }]);
      await preview(path, null);

      expect(reasonNotes()).toHaveLength(1);
      expect(screen.queryByText(/synced folder/)).toBeNull();
    },
  );

  test.each([
    { path: 'VERSION', assetClass: 'text', mediaKind: null },
    { path: 'notes/big.md', assetClass: 'text', mediaKind: null },
    { path: 'media/photo.png', assetClass: 'png', mediaKind: 'image' },
  ] as const)(
    '$path, which is not a text file name, names no reason',
    async ({ path, assetClass, mediaKind }) => {
      serveCloud([{ path, assetClass, size: 700 * 1024, body: () => '1.2.3\n' }]);
      await preview(path, mediaKind);

      expect(reasonNotes()).toEqual([]);
    },
  );
});

test('a local host names no reason for a large code file, which it edits as a document', async () => {
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  serveCloud([{ path: 'src/big.ts', assetClass: 'text', size: 11 * 1024 * 1024 }]);
  await preview('src/big.ts', null);

  expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
  expect(reasonNotes()).toEqual([]);
  expect(screen.queryByTestId('read-only-edit-limit-note')).toBeNull();
});
