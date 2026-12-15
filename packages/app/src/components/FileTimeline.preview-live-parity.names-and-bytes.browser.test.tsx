import { EditorView } from '@codemirror/view';
import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { I18nProvider } from '@lingui/react';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { i18n } from '@/lib/i18n';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({ merged: null, projectLocalSynced: true, projectLocalBinding: null }),
}));

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { AssetPreview } = await import('./AssetPreview');
const { FileTimeline } = await import('./FileTimeline');
const { FileVersionPreviewHost } = await import('./FileVersionPreviewHost');
const { PageListProvider } = await import('./PageListContext');
const { TooltipProvider } = await import('./ui/tooltip');
const { getPageListCache } = await import('@/editor/page-list-cache');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
const { __resetServerCapabilitiesStoreForTests } = await import('@/lib/server-capabilities-store');

const BRAIN = 'p1';
const FOLDER = 'settings';

interface NamedFile {
  readonly name: string;
  readonly assetClass: string;
  readonly contentType: string;
  readonly routeMediaKind: InlineAssetMediaKind | null;
  readonly body: string;
}

type Shown =
  | { readonly viewer: 'text' | 'mermaid'; readonly extension: string | null }
  | { readonly viewer: 'card'; readonly label: string | null };

interface SharedNameFile extends NamedFile {
  readonly called: string;
}

const NAMES_BOTH_VIEWS_ALREADY_SHARE: readonly SharedNameFile[] = [
  {
    called: 'settings.json',
    name: 'settings.json',
    assetClass: 'text',
    contentType: 'application/octet-stream',
    routeMediaKind: 'text',
    body: '{"name": "open"}\n',
  },
  {
    called: 'notes.txt with a trailing space',
    name: 'notes.txt ',
    assetClass: 'text',
    contentType: 'application/octet-stream',
    routeMediaKind: null,
    body: 'plain notes\n',
  },
  {
    called: 'config.json with a trailing space',
    name: 'config.json ',
    assetClass: 'text',
    contentType: 'application/octet-stream',
    routeMediaKind: null,
    body: '{"name": "open"}\n',
  },
  {
    called: 'flow.mmd with a trailing space',
    name: 'flow.mmd ',
    assetClass: 'text',
    contentType: 'application/octet-stream',
    routeMediaKind: null,
    body: 'graph TD; A-->B',
  },
];

interface TextShown {
  readonly extension: string | null;
  readonly text: string;
}

type Reading =
  | ({ readonly opens: 'text' } & TextShown)
  | { readonly opens: 'card'; readonly viewAsText: 'not offered' | TextShown };

type HeldBytes = Pick<NamedFile, 'body' | 'contentType' | 'assetClass'>;

interface HeldVersion {
  readonly called: string;
  readonly name: string;
  readonly routeMediaKind: InlineAssetMediaKind | null;
  readonly held: HeldBytes;
  readonly beside: HeldBytes;
  readonly as: string;
  readonly reading: Reading;
}

const LATER_TEXT: HeldBytes = {
  body: 'written later\n',
  contentType: 'application/octet-stream',
  assetClass: 'text',
};

const FIRST_RTF = '{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times;}} First RTF}\n';
const SECOND_RTF = '{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times;}} Second RTF}\n';

const EMPTY_CSV: HeldVersion = {
  called: 'an empty .csv',
  name: 'empty.csv',
  routeMediaKind: null,
  held: { body: '', contentType: 'text/csv', assetClass: 'csv' },
  beside: LATER_TEXT,
  as: 'a card whose View as text shows its empty text',
  reading: { opens: 'card', viewAsText: { extension: 'csv', text: '' } },
};

const HELD_VERSIONS: readonly HeldVersion[] = [
  {
    called: 'an empty .txt',
    name: 'empty.txt',
    routeMediaKind: null,
    held: { body: '', contentType: 'text/plain', assetClass: 'txt' },
    beside: LATER_TEXT,
    as: 'a card whose View as text shows its empty text',
    reading: { opens: 'card', viewAsText: { extension: 'txt', text: '' } },
  },
  EMPTY_CSV,
  {
    called: 'an empty .tsv',
    name: 'empty.tsv',
    routeMediaKind: null,
    held: { body: '', contentType: 'text/tab-separated-values', assetClass: 'tsv' },
    beside: LATER_TEXT,
    as: 'a card whose View as text shows its empty text',
    reading: { opens: 'card', viewAsText: { extension: 'tsv', text: '' } },
  },
  {
    called: 'an empty .gpx',
    name: 'empty.gpx',
    routeMediaKind: null,
    held: { body: '', contentType: 'application/gpx+xml', assetClass: 'gpx' },
    beside: LATER_TEXT,
    as: 'a card whose View as text shows its empty text',
    reading: { opens: 'card', viewAsText: { extension: 'gpx', text: '' } },
  },
  {
    called: 'RTF text',
    name: 'letter.rtf',
    routeMediaKind: null,
    held: { body: FIRST_RTF, contentType: 'text/rtf', assetClass: 'rtf' },
    beside: { body: SECOND_RTF, contentType: 'text/rtf', assetClass: 'rtf' },
    as: 'a card whose View as text shows its own RTF source',
    reading: { opens: 'card', viewAsText: { extension: 'rtf', text: FIRST_RTF } },
  },
  {
    called: 'an empty .json',
    name: 'empty.json',
    routeMediaKind: 'text',
    held: { body: '', contentType: 'application/json', assetClass: 'json' },
    beside: LATER_TEXT,
    as: 'its empty text directly',
    reading: { opens: 'text', extension: 'json', text: '' },
  },
];

function fileHolding(version: HeldVersion, bytes: HeldBytes): NamedFile {
  return { name: version.name, routeMediaKind: version.routeMediaKind, ...bytes };
}

const SHA256 = 'a'.repeat(64);
const originalFetch = globalThis.fetch;

function pathOf(file: NamedFile): string {
  return `${FOLDER}/${file.name}`;
}

function versionOf(
  file: NamedFile,
  id: string,
  minutesAgo: number,
  current: boolean,
): AssetVersion {
  return {
    brainId: BRAIN,
    assetId: assetIdOf(pathOf(file)),
    version: id,
    name: file.name,
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: file.body.length,
    contentType: file.contentType,
    assetClass: file.assetClass,
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    current,
    restoredFrom: null,
  } satisfies AssetVersion;
}

function serve(file: NamedFile): void {
  serveHistory(file, file);
}

function serveHistory(current: NamedFile, older: NamedFile): void {
  const held = new Map([
    [versionIdOf('v3'), current],
    [versionIdOf('v2'), older],
  ]);
  const versions = [
    versionOf(current, versionIdOf('v3'), 1, true),
    versionOf(older, versionIdOf('v2'), 60, false),
  ];
  listBrainEntries.mockImplementation(async () =>
    listingOf([
      {
        kind: 'asset',
        path: pathOf(current),
        docExt: '',
        assetExt: extensionOf(pathOf(current)),
        mediaKind: null,
        size: current.body.length,
        modified: '2026-10-01T00:00:00.000Z',
        sha256: SHA256,
        assetClass: current.assetClass,
      },
    ]),
  );
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request =
      input instanceof Request
        ? input
        : new Request(new URL(String(input), 'http://localhost'), init);
    const url = new URL(request.url);
    const asked = assetVersionsRequest(request);
    if (asked?.kind === 'lookup') return assetLookupAnswer(asked.path);
    const assetId = assetIdOf(pathOf(current));
    const ofFile = asked !== null && asked.assetId === assetId;
    if (ofFile && asked.kind === 'list')
      return Response.json({ items: versions, nextCursor: null });
    const versionDownload = new RegExp(
      `^/v1/brains/${BRAIN}/assets/${assetId}/versions/([^/]+)/download$`,
    );
    const versionBytes = versionDownload.exec(url.pathname)?.[1];
    if (versionBytes !== undefined || url.pathname === `/v1/brains/${BRAIN}/assets/download`) {
      const file =
        versionBytes === undefined ? current : held.get(decodeURIComponent(versionBytes));
      if (file === undefined) return new Response(null, { status: 404 });
      return request.method === 'HEAD'
        ? new Response(null, { status: 200 })
        : new Response(file.body, { status: 200 });
    }
    if (localApiRoute(request) === 'comments/mention-candidates')
      return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
}

function cardNameIn(scope: HTMLElement, name: string): HTMLElement | null {
  return (
    within(scope)
      .queryAllByText(name)
      .find((shown) => shown.getAttribute('data-slot') !== 'entity-name') ?? null
  );
}

function shownIn(scope: HTMLElement, name: string): Shown | null {
  const diagram = scope.querySelector('[data-mermaid-file-viewer-state="loaded"]');
  if (diagram !== null)
    return {
      viewer: 'mermaid',
      extension: diagram.getAttribute('data-mermaid-file-viewer-extension'),
    };
  const text = scope.querySelector('[data-text-viewer-state="loaded"]');
  if (text !== null)
    return { viewer: 'text', extension: text.getAttribute('data-text-viewer-extension') };
  const cardName = cardNameIn(scope, name.trim());
  if (cardName === null) return null;
  return { viewer: 'card', label: cardName.previousElementSibling?.textContent ?? null };
}

async function settledShown(scope: () => HTMLElement, file: NamedFile): Promise<Shown> {
  return waitFor(() => {
    const shown = shownIn(scope(), file.name);
    if (shown === null) throw new Error(`nothing shown yet for ${file.name}`);
    return shown;
  });
}

async function textShownIn(scope: () => HTMLElement): Promise<TextShown> {
  return waitFor(() => {
    const viewer = scope().querySelector<HTMLElement>('[data-text-viewer-state="loaded"]');
    const editor = viewer === null ? null : EditorView.findFromDOM(viewer);
    if (viewer === null || editor === null) throw new Error('no text shown yet');
    return {
      extension: viewer.getAttribute('data-text-viewer-extension'),
      text: editor.state.doc.toString(),
    };
  });
}

async function readingIn(scope: () => HTMLElement, name: string): Promise<Reading> {
  const opens = await waitFor(() => {
    if (scope().querySelector('[data-text-viewer-state="loaded"]') !== null) return 'text' as const;
    if (cardNameIn(scope(), name) !== null) return 'card' as const;
    throw new Error(`nothing shown yet for ${name}`);
  });
  if (opens === 'text') return { opens, ...(await textShownIn(scope)) };
  const viewAsText = within(scope()).queryByRole('button', { name: 'View as text' });
  if (viewAsText === null) return { opens, viewAsText: 'not offered' };
  fireEvent.click(viewAsText);
  return { opens, viewAsText: await textShownIn(scope) };
}

async function liveView(file: NamedFile): Promise<HTMLElement> {
  const view = render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <PageListProvider>
          <AssetPreview assetPath={pathOf(file)} mediaKind={file.routeMediaKind} />
        </PageListProvider>
      </TooltipProvider>
    </I18nProvider>,
  );
  await waitFor(() => expect(getPageListCache()?.assetPaths?.has(pathOf(file))).toBe(true));
  return view.container;
}

async function liveViewShows(file: NamedFile): Promise<Shown> {
  const container = await liveView(file);
  return settledShown(() => container, file);
}

async function versionPreview(file: NamedFile, version: string): Promise<HTMLElement> {
  const view = render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <div data-testid="viewer" className="relative">
          <FileVersionPreviewHost path={pathOf(file)}>
            <div />
          </FileVersionPreviewHost>
        </div>
        <FileTimeline path={pathOf(file)} onScreen />
      </TooltipProvider>
    </I18nProvider>,
  );
  const row = await waitFor(() => {
    const found = view.container.querySelector<HTMLElement>(`[data-version="${version}"]`);
    if (found === null) throw new Error(`no row for ${version}`);
    return within(found).getByTestId('file-version-row');
  });
  fireEvent.click(row);
  return waitFor(() => {
    const found = view
      .getByTestId('viewer')
      .querySelector<HTMLElement>(`[data-file-version-preview="${version}"]`);
    if (found === null) throw new Error(`no preview of ${version}`);
    return found;
  });
}

async function olderVersionPreviewShows(file: NamedFile): Promise<Shown> {
  const preview = await versionPreview(file, versionIdOf('v2'));
  return settledShown(() => preview, file);
}

beforeEach(() => {
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  __resetDocumentListInflightForTests();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  listBrainEntries.mockReset();
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  __resetDocumentListInflightForTests();
  __resetServerCapabilitiesStoreForTests();
});

describe('a file whose name has no extension', () => {
  const LICENSE: NamedFile = {
    name: 'LICENSE',
    assetClass: 'generic',
    contentType: 'application/octet-stream',
    routeMediaKind: null,
    body: 'license terms',
  };

  test('the live file view and an older version label its card with the same translated word', async () => {
    serve(LICENSE);
    const live = await liveViewShows(LICENSE);
    cleanup();
    __resetDocumentListInflightForTests();

    expect(live).toEqual({ viewer: 'card', label: 'File' });
    expect(await olderVersionPreviewShows(LICENSE)).toEqual(live);
  });
});

describe('a file whose name both views already read alike', () => {
  test.each(NAMES_BOTH_VIEWS_ALREADY_SHARE.map((file) => [file.called, file] as const))(
    'an older version of %s previews with the viewer and extension of its live file view',
    async (_called, file) => {
      serve(file);
      const live = await liveViewShows(file);
      expect(live.viewer, 'the live file view opened its text').toBe('text');
      cleanup();
      __resetDocumentListInflightForTests();

      expect(await olderVersionPreviewShows(file)).toEqual(live);
    },
  );
});

describe('a version whose bytes the live file view offers to show as text', () => {
  const cases = HELD_VERSIONS.map((version) => [version.called, version.as, version] as const);

  test.each(cases)('the live file view of %s opens %s', async (_called, _as, version) => {
    const file = fileHolding(version, version.held);
    serveHistory(file, fileHolding(version, version.beside));

    const container = await liveView(file);

    expect(await readingIn(() => container, file.name)).toEqual(version.reading);
  });

  test.each(cases)(
    'an older version holding %s previews %s, as the live file view opens it',
    async (_called, _as, version) => {
      const file = fileHolding(version, version.held);
      serveHistory(fileHolding(version, version.beside), file);

      const preview = await versionPreview(file, versionIdOf('v2'));

      expect(await readingIn(() => preview, file.name)).toEqual(version.reading);
    },
  );

  test(`the current version holding ${EMPTY_CSV.called} previews ${EMPTY_CSV.as}, as the live file view opens it`, async () => {
    const file = fileHolding(EMPTY_CSV, EMPTY_CSV.held);
    serveHistory(file, fileHolding(EMPTY_CSV, EMPTY_CSV.beside));

    const preview = await versionPreview(file, versionIdOf('v3'));

    expect(await readingIn(() => preview, file.name)).toEqual(EMPTY_CSV.reading);
  });
});

interface NotTextRefusal {
  readonly note: string | null;
  readonly noteFocused: boolean;
  readonly cardNamesFile: boolean;
  readonly viewAsTextOffered: boolean;
}

async function notTextRefusalIn(scope: () => HTMLElement, name: string): Promise<NotTextRefusal> {
  const note = await waitFor(() => within(scope()).getByTestId('not-text-note'));
  await waitFor(() => expect(document.activeElement).toBe(note));
  return {
    note: note.getAttribute('role') === 'alert' ? note.textContent : null,
    noteFocused: document.activeElement === note,
    cardNamesFile: cardNameIn(scope(), name) !== null,
    viewAsTextOffered: within(scope()).queryByRole('button', { name: 'View as text' }) !== null,
  };
}

async function viewAsTextRefusalIn(
  scope: () => HTMLElement,
  name: string,
): Promise<NotTextRefusal> {
  fireEvent.click(
    await waitFor(() => within(scope()).getByRole('button', { name: 'View as text' })),
  );
  return notTextRefusalIn(scope, name);
}

function notTextRefusalOf(name: string): NotTextRefusal {
  return {
    note: `${name} holds binary data or text in an encoding other than UTF-8, so it can't be shown as text. Download it to open it in another app.`,
    noteFocused: true,
    cardNamesFile: true,
    viewAsTextOffered: false,
  };
}

describe('a version whose bytes are not text', () => {
  const RTF_WITH_BINARY: NamedFile = {
    name: 'letter.rtf',
    assetClass: 'rtf',
    contentType: 'text/rtf',
    routeMediaKind: null,
    body: '{\\rtf1\\ansi {\\pict\\bin4 \u0000\u0001\u0002\u0003}}\n',
  };
  const UTF16_XML: NamedFile = {
    name: 'feed.xml',
    assetClass: 'xml',
    contentType: 'application/xml',
    routeMediaKind: 'text',
    body: '﻿<\u0000?\u0000x\u0000m\u0000l\u0000',
  };

  test('the live file view says why View as text is refused for RTF holding binary data', async () => {
    serve(RTF_WITH_BINARY);
    const container = await liveView(RTF_WITH_BINARY);

    expect(await viewAsTextRefusalIn(() => container, RTF_WITH_BINARY.name)).toEqual(
      notTextRefusalOf(RTF_WITH_BINARY.name),
    );
  });

  test('an older version of RTF holding binary data says why View as text is refused, as the live file view does', async () => {
    serve(RTF_WITH_BINARY);
    const preview = await versionPreview(RTF_WITH_BINARY, versionIdOf('v2'));

    expect(await viewAsTextRefusalIn(() => preview, RTF_WITH_BINARY.name)).toEqual(
      notTextRefusalOf(RTF_WITH_BINARY.name),
    );
  });

  test('the live file view says why XML held as UTF-16 cannot be shown as text', async () => {
    serve(UTF16_XML);
    const container = await liveView(UTF16_XML);

    expect(await notTextRefusalIn(() => container, UTF16_XML.name)).toEqual(
      notTextRefusalOf(UTF16_XML.name),
    );
  });

  test('an older version of XML held as UTF-16 says why it cannot be shown as text, as the live file view does', async () => {
    serve(UTF16_XML);
    const preview = await versionPreview(UTF16_XML, versionIdOf('v2'));

    expect(await notTextRefusalIn(() => preview, UTF16_XML.name)).toEqual(
      notTextRefusalOf(UTF16_XML.name),
    );
  });
});

interface UndisplayableImageOutcome {
  readonly imagesTried: number;
  readonly placeholderShown: boolean;
  readonly cardLabel: string | null;
  readonly retryShowsTheImageAgain: boolean;
}

function imagesMountedNamed(name: string): () => readonly HTMLImageElement[] {
  const mounted: HTMLImageElement[] = [];
  const collect = (records: readonly MutationRecord[]) => {
    for (const record of records)
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        for (const image of [node, ...node.querySelectorAll('img')])
          if (image instanceof HTMLImageElement && image.alt === name && !mounted.includes(image))
            mounted.push(image);
      }
  };
  const observer = new MutationObserver(collect);
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    collect(observer.takeRecords());
    return [...mounted];
  };
}

async function undisplayableImageOutcomeIn(
  show: () => Promise<HTMLElement>,
  name: string,
): Promise<UndisplayableImageOutcome> {
  const mounted = imagesMountedNamed(name);
  const shown = await show();
  const failed: HTMLImageElement[] = [];
  const placeholder = () => within(shown).queryByText("Image couldn't be displayed");
  const retryButton = () => within(shown).queryByRole('button', { name: 'Retry' });
  let retry: HTMLElement | null = null;
  while (retry === null) {
    const next = await waitFor(() => {
      const card = retryButton();
      if (card !== null) return card;
      const image = shown.querySelector('img');
      if (image !== null && !failed.includes(image)) return image;
      throw new Error(
        placeholder() === null
          ? `no new image of ${name} and no Retry yet`
          : `"Image couldn't be displayed" is showing for ${name} instead of its card with Retry`,
      );
    });
    if (next instanceof HTMLImageElement) {
      failed.push(next);
      fireEvent.error(next);
    } else {
      retry = next;
    }
  }
  const tried = mounted();
  const cardName = cardNameIn(shown, name);
  const outcome = {
    imagesTried: tried.length,
    placeholderShown: placeholder() !== null,
    cardLabel: cardName?.previousElementSibling?.textContent ?? null,
  };
  fireEvent.click(retry);
  const again = await waitFor(() => {
    const image = mounted().find((candidate) => !tried.includes(candidate));
    if (image === undefined) throw new Error(`no new image of ${name} yet`);
    return image;
  });
  return { ...outcome, retryShowsTheImageAgain: !tried.includes(again) };
}

describe('a version whose image cannot be displayed', () => {
  const EMPTY_PNG: NamedFile = {
    name: 'photo.png',
    assetClass: 'png',
    contentType: 'image/png',
    routeMediaKind: 'image',
    body: '',
  };
  const CARD_WITH_RETRY: UndisplayableImageOutcome = {
    imagesTried: 2,
    placeholderShown: false,
    cardLabel: 'PNG',
    retryShowsTheImageAgain: true,
  };

  test('the live file view tries the image once more, then shows its card with Retry', async () => {
    serve(EMPTY_PNG);

    expect(await undisplayableImageOutcomeIn(() => liveView(EMPTY_PNG), EMPTY_PNG.name)).toEqual(
      CARD_WITH_RETRY,
    );
  });

  test('an older version tries the image once more, then shows its card with Retry, as the live file view does', async () => {
    serve(EMPTY_PNG);

    expect(
      await undisplayableImageOutcomeIn(
        () => versionPreview(EMPTY_PNG, versionIdOf('v2')),
        EMPTY_PNG.name,
      ),
    ).toEqual(CARD_WITH_RETRY);
  });
});
