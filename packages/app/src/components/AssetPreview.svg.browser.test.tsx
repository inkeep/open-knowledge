import {
  cloudAssetContentType,
  SKILL_FILE_ASSET_EXT,
  storedAssetMediaKind,
} from '@inkeep/openknowledge-core/asset-type';
import { cloudAssetClassFor } from '@inkeep/openknowledge-core/asset-type-eager';
import {
  type InlineAssetMediaKind,
  mediaKindForSidebarAssetExtension,
} from '@inkeep/openknowledge-core/constants/upload';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { AssetItem, DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { __resetPageListCacheForTests, getPageListCache } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { listedEntryOf } from '@/lib/listed-entry';
import { __resetServerCapabilitiesStoreForTests } from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AssetPreview } from './AssetPreview.tsx';
import { createNamespaceListingSource } from './file-tree-listing-sources.ts';
import { assetNavigationTarget } from './navigation-targets.ts';
import { PageListProvider } from './PageListContext.tsx';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));

vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const ICON_SVG_TEXT =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#e11d48"/><circle cx="32" cy="32" r="16" fill="#facc15"/></svg>';
const ICON_SVG = new TextEncoder().encode(ICON_SVG_TEXT);

const COMMENTED_SVG = new TextEncoder().encode(
  '<!-- exported by a drawing app --><svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#e11d48"/></svg>',
);

const ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const ICON_PNG = Uint8Array.from(atob(ICON_PNG_BASE64), (char) => char.charCodeAt(0));

const STORED_AT = Date.UTC(2026, 9, 1);
const originalLocation = location.href;
const unstubbedFetch = globalThis.fetch.bind(globalThis);

async function cloudItemOf(
  path: string,
  bytes: Uint8Array,
  storedClass?: string,
): Promise<AssetItem> {
  const assetClass = storedClass ?? (await cloudAssetClassFor(path, bytes));
  return {
    kind: 'asset',
    id: generateResourceId('asset'),
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    createdAt: new Date(STORED_AT).toISOString(),
    updatedAt: new Date(STORED_AT).toISOString(),
    size: bytes.byteLength,
    contentType: cloudAssetContentType(assetClass),
    assetClass,
    mediaKind: storedAssetMediaKind({ assetClass, name: path }),
    sha256: 'a'.repeat(64),
    etag: '"stored"',
    executable: false,
    status: 'complete',
    assetReason: path.toLowerCase().endsWith('.svg') ? 'svg' : null,
  };
}

function localListingOf(path: string, bytes: Uint8Array): DocumentListEntry[] {
  const assetExt = path.slice(path.lastIndexOf('.') + 1);
  return [
    {
      kind: 'asset',
      documentPath: path,
      docExt: assetExt,
      path,
      assetExt,
      mediaKind: mediaKindForSidebarAssetExtension(assetExt),
      referencedBy: [],
      size: bytes.byteLength,
      modified: new Date(STORED_AT).toISOString(),
      isSymlink: false,
      targetPath: null,
    },
  ];
}

async function kindTheTreeOpensWith(item: AssetItem): Promise<InlineAssetMediaKind | null> {
  const folder = item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : '';
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://brain.example',
    fetch: async () =>
      Response.json({
        items: [{ ...item, historyBytes: 0 }],
        nextCursor: null,
        folderRevision: '1',
      }),
  });
  const result = await createNamespaceListingSource(
    async () => client,
    () => 'p1',
  ).listPage({
    path: folder,
    sort: { order: 'default', lexicographic: 'default', reverse: false },
    limit: 50,
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  });
  if (result.kind !== 'page')
    throw new Error(`Could not list ${item.path} (${result.kind})`, { cause: result });
  const entry = result.page.entries.find((candidate) => candidate.path === item.path);
  if (entry?.kind !== 'asset') throw new Error(`the file tree lists no file at ${item.path}`);
  return entry.mediaKind;
}

function kindItsNameGives(path: string): InlineAssetMediaKind | null {
  return mediaKindForSidebarAssetExtension(path.split('.').pop() ?? '');
}

async function openInViewer(path: string, mediaKind: InlineAssetMediaKind | null): Promise<void> {
  renderWithI18n(
    <PageListProvider>
      <AssetPreview assetPath={path} mediaKind={mediaKind} />
    </PageListProvider>,
  );
  await waitFor(() => expect(getPageListCache()?.assetPaths?.has(path)).toBe(true));
}

async function imageFor(path: string): Promise<HTMLImageElement> {
  const name = path.slice(path.lastIndexOf('/') + 1);
  await waitFor(() => expect(screen.queryByRole('img', { name })).not.toBeNull());
  const image = screen.getByRole('img', { name });
  expect(image).toBeInstanceOf(HTMLImageElement);
  const src = new URL(image.getAttribute('src') ?? '', window.location.href);
  expect(src.pathname.endsWith('/assets/download')).toBe(true);
  expect(src.searchParams.get('path')).toBe(path);
  expect(screen.queryByRole('button', { name: 'Open file' })).toBeNull();
  return image as HTMLImageElement;
}

async function expectDrawn(path: string, naturalWidth: number): Promise<void> {
  const image = await imageFor(path);
  await waitFor(() => {
    expect(image.complete).toBe(true);
    expect(image.naturalWidth).toBe(naturalWidth);
  });
}

async function serveSvgAt(pathname: string): Promise<void> {
  await commands.servePathBytes({ pathname, contentType: 'image/svg+xml', body: ICON_SVG_TEXT });
}

async function servePngAt(pathname: string, storedClass: string): Promise<void> {
  await commands.servePathBytes({
    pathname,
    contentType: cloudAssetContentType(storedClass),
    body: { base64: ICON_PNG_BASE64 },
  });
}

beforeEach(() => {
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('not stubbed', { status: 404 })));
});

afterEach(async () => {
  cleanup();
  await commands.stopServingPathBytes();
  vi.unstubAllGlobals();
  listBrainEntries.mockReset();
  history.replaceState(null, '', originalLocation);
  setBrowserBrainId(null);
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  __resetServerCapabilitiesStoreForTests();
});

describe('an SVG opened in the asset viewer on the cloud', () => {
  beforeEach(async () => {
    history.replaceState(null, '', '/projects/p1/');
    setBrowserBrainId('p1');
    await serveSvgAt('/v1/brains/p1/assets/download');
  });

  test('a stored SVG opened from the file tree is drawn as an image, not a file card', async () => {
    const item = await cloudItemOf('icon.svg', ICON_SVG);
    listBrainEntries.mockImplementation(async () => listingOf([listedEntryOf(item)]));

    await openInViewer('icon.svg', await kindTheTreeOpensWith(item));

    await expectDrawn('icon.svg', 64);
  });

  test.each<[string, (item: AssetItem) => Promise<InlineAssetMediaKind | null>]>([
    ['the file tree', (item) => kindTheTreeOpensWith(item)],
    ['its name', async () => kindItsNameGives('icon.svg')],
  ])(
    'a stored SVG the cloud typed as text opens as text when its kind comes from %s',
    async (_source, kindOf) => {
      const item = await cloudItemOf('icon.svg', COMMENTED_SVG);
      expect(item.assetClass).toBe('text');
      listBrainEntries.mockImplementation(async () => listingOf([listedEntryOf(item)]));

      await openInViewer('icon.svg', await kindOf(item));

      await waitFor(() =>
        expect(document.querySelector('[data-text-viewer-state]')).not.toBeNull(),
      );
      expect(screen.queryByRole('img', { name: 'icon.svg' })).toBeNull();
    },
  );

  test('a stored PNG opened from the file tree is drawn as an image', async () => {
    const item = await cloudItemOf('icon.png', ICON_PNG);
    expect(item.assetClass).toBe('png');
    listBrainEntries.mockImplementation(async () => listingOf([listedEntryOf(item)]));
    await servePngAt('/v1/brains/p1/assets/download', 'png');

    await openInViewer('icon.png', await kindTheTreeOpensWith(item));

    await expectDrawn('icon.png', 1);
  });
});

describe('a file in a skill folder opened in the asset viewer on the cloud', () => {
  beforeEach(() => {
    history.replaceState(null, '', '/projects/p1/');
    setBrowserBrainId('p1');
  });

  test('an SVG classed before its bytes were read, given the kind its name gives, opens on the file card, since it is served untyped', async () => {
    const path = 'skills/demo/LOGO.SVG';
    const item = await cloudItemOf(path, ICON_SVG, SKILL_FILE_ASSET_EXT);
    expect(item.assetClass).toBe(SKILL_FILE_ASSET_EXT);
    listBrainEntries.mockImplementation(async () => listingOf([listedEntryOf(item)]));

    await openInViewer(path, kindItsNameGives(path));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open file' })).not.toBeNull());
    expect(screen.queryByRole('img', { name: 'LOGO.SVG' })).toBeNull();
  });

  test('a PNG classed before its bytes were read, given the kind its name gives, is drawn as an image', async () => {
    const path = 'skills/demo/LOGO.PNG';
    const item = await cloudItemOf(path, ICON_PNG, SKILL_FILE_ASSET_EXT);
    listBrainEntries.mockImplementation(async () => listingOf([listedEntryOf(item)]));
    await servePngAt('/v1/brains/p1/assets/download', SKILL_FILE_ASSET_EXT);

    await openInViewer(path, kindItsNameGives(path));

    await expectDrawn(path, 1);
  });
});

describe('an SVG opened in the asset viewer on a local brain', () => {
  beforeEach(async () => {
    history.replaceState(null, '', '/');
    await serveSvgAt('/v1/brains/local/assets/download');
  });

  test('an SVG listed with no stored type, given the kind its name gives, is drawn as an image, not a file card', async () => {
    const listing = localListingOf('icon.svg', ICON_SVG);
    listBrainEntries.mockImplementation(async () => listingOf(listing));

    await openInViewer('icon.svg', kindItsNameGives('icon.svg'));

    await expectDrawn('icon.svg', 64);
  });
});

type PathBody = Parameters<typeof commands.servePathBytes>[0]['body'];

async function serveAsTheCloudServesASkillFile(path: string, body: PathBody): Promise<void> {
  const name = path.slice(path.lastIndexOf('/') + 1);
  await commands.servePathBytes({
    pathname: '/v1/brains/p1/assets/download',
    contentType: 'application/octet-stream',
    headers: {
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Content-Disposition': `attachment; filename="${name}"; filename*=UTF-8''${name}`,
    },
    body,
  });
  const served = await unstubbedFetch(
    `/v1/brains/p1/assets/download?path=${encodeURIComponent(path)}`,
  );
  expect({
    type: served.headers.get('content-type'),
    sniffing: served.headers.get('x-content-type-options'),
    disposition: served.headers.get('content-disposition'),
  }).toEqual({
    type: 'application/octet-stream',
    sniffing: 'nosniff',
    disposition: `attachment; filename="${name}"; filename*=UTF-8''${name}`,
  });
}

describe('a skill-folder file served with the headers the cloud sends for it', () => {
  const pngPath = 'skills/demo/LOGO.PNG';
  const svgPath = 'skills/demo/logo.svg';

  beforeEach(() => {
    history.replaceState(null, '', '/projects/p1/');
    setBrowserBrainId('p1');
  });

  test('a PNG opened from the cloud sidebar is drawn as an image', async () => {
    const item = await cloudItemOf(pngPath, ICON_PNG, SKILL_FILE_ASSET_EXT);
    expect(item.assetClass).toBe(SKILL_FILE_ASSET_EXT);
    listBrainEntries.mockImplementation(async () => listingOf([listedEntryOf(item)]));
    await serveAsTheCloudServesASkillFile(pngPath, { base64: ICON_PNG_BASE64 });

    await openInViewer(pngPath, await kindTheTreeOpensWith(item));

    await expectDrawn(pngPath, 1);
  });

  test('a PNG opened from a link once the file list holds its class is drawn as an image', async () => {
    const listing = [listedEntryOf(await cloudItemOf(pngPath, ICON_PNG, SKILL_FILE_ASSET_EXT))];
    listBrainEntries.mockImplementation(async () => listingOf(listing));
    await serveAsTheCloudServesASkillFile(pngPath, { base64: ICON_PNG_BASE64 });
    const listedClass = listing.find((entry) => entry.path === pngPath)?.assetClass;
    expect(listedClass).toBe(SKILL_FILE_ASSET_EXT);

    await openInViewer(pngPath, assetNavigationTarget(pngPath, listedClass).mediaKind);

    await expectDrawn(pngPath, 1);
  });

  test('an SVG opened from the cloud sidebar opens on the file card, not a failed image', async () => {
    const item = await cloudItemOf(svgPath, ICON_SVG, SKILL_FILE_ASSET_EXT);
    listBrainEntries.mockImplementation(async () => listingOf([listedEntryOf(item)]));
    await serveAsTheCloudServesASkillFile(svgPath, ICON_SVG_TEXT);

    await openInViewer(svgPath, await kindTheTreeOpensWith(item));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open file' })).not.toBeNull());
    expect(screen.queryByRole('img', { name: 'logo.svg' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
