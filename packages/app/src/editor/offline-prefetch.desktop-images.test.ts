import { setTimeout as realTimeElapsed } from 'node:timers/promises';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import {
  type DocumentListEntry,
  DocumentListEntrySchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { assetHref, versionedAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { afterEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import type { DocumentListing } from '@/lib/documents-fetch';
import {
  type ListedAsset,
  listOfflineAssets,
  readOfflineAssetForUrl,
  saveOfflineAsset,
} from '@/lib/offline-assets';
import { offlineListingDatabaseName } from '@/lib/offline-listing-store';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { offlineAssetsOfListing, startBrainOfflinePrefetch } from './offline-prefetch';

const listings = new Map<string, DocumentListEntry[]>();

vi.mock('@/lib/documents-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/documents-fetch')>();
  return {
    ...actual,
    fetchDocumentListShared: async (): Promise<DocumentListing> => {
      const shown = getShownBrain();
      const brainId = shown?.kind === 'cloud' ? shown.brain.brainId : '';
      return { entries: listings.get(brainId) ?? [], request: 0, listed: null };
    },
  };
});

const ACCOUNT_ID = 'usr_1';
const SERVER = 'https://app.openknowledge.com';
const FILE_STORE = 'https://files.example';
const PREFETCH_START_MS = 15_000;
const HELD_CLOCK_WAIT_MS = 10_000;
const PNG = new Uint8Array([137, 80, 78, 71]);
const REPLACEMENT_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const stops: (() => void)[] = [];

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

function etagOf(path: string): string {
  return `"etag-${path}"`;
}

function showOnDesktop(brainId: string): LocalEndpointStandIn {
  const endpoint = createLocalEndpointStandIn();
  const server = issued(parseCloudServer(SERVER));
  installClients(createDesktopClients({ cloudServer: server, ...endpoint.inputs }));
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: new URL('ok-app://localhost/index.html'),
      okDesktop: {},
    }),
  );
  switchBrainScope({ brainPath: `/projects/${brainId}` });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: ACCOUNT_ID },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: ACCOUNT_ID,
    displayName: ACCOUNT_ID,
    displayEmail: '',
    display_name: ACCOUNT_ID,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  return endpoint;
}

function answerMemberReads(endpoint: LocalEndpointStandIn): string[] {
  const read: string[] = [];
  endpoint.answerCloud('brains.assets.lookup', (request) => {
    const path = issued(new URL(request.url).searchParams.get('path') ?? undefined);
    read.push(path);
    return assetItem(path, {
      path,
      id: assetIdOf(path),
      contentType: 'image/png',
      size: PNG.byteLength,
      etag: etagOf(path),
      link: `${FILE_STORE}/${path}?sig=1`,
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
  });
  return read;
}

function serveDesktopShell(fileStore: (path: string) => Response): string[] {
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      requested.push(href);
      if (href.startsWith(`${FILE_STORE}/`))
        return fileStore(new URL(href).pathname.replace(/^\//, ''));
      return new Response(null, { status: 404 });
    }),
  );
  return requested;
}

function fileRow(path: string, assetClass: string, extension: string): DocumentListEntry {
  return DocumentListEntrySchema.parse({
    kind: 'asset',
    path,
    assetExt: extension,
    referencedBy: [],
    etag: etagOf(path),
    size: PNG.byteLength,
    assetClass,
  });
}

async function prefetchHeld(name: string): Promise<boolean> {
  const { held } = await navigator.locks.query();
  return (held ?? []).some((lock) => lock.name === name);
}

function startPrefetch(): string {
  const lock = `${issued(offlineListingDatabaseName())}:prefetch`;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  stops.push(
    startBrainOfflinePrefetch({
      listLocalCopies: async () => new Set(),
      cacheDocumentForOffline: async () => 'cached',
    }),
  );
  return lock;
}

async function firstPassEnded(lock: string, transfers: () => number): Promise<void> {
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(transfers()).toBeGreaterThan(0), { timeout: 10_000 });
  await vi.waitFor(async () => expect(await prefetchHeld(lock)).toBe(false), { timeout: 10_000 });
}

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  if (vi.isFakeTimers()) await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  listings.clear();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

test('on Cloud desktop, the first download saves a page image listed after three PDFs the desktop shell cannot serve', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const brainId = crypto.randomUUID();
  const endpoint = showOnDesktop(brainId);
  const memberReads = answerMemberReads(endpoint);
  const requested = serveDesktopShell(
    () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }),
  );
  listings.set(brainId, [
    fileRow('docs/a.pdf', 'pdf', 'pdf'),
    fileRow('docs/b.pdf', 'pdf', 'pdf'),
    fileRow('docs/c.pdf', 'pdf', 'pdf'),
    fileRow('images/diagram.png', 'png', 'png'),
  ]);

  const lock = startPrefetch();
  await firstPassEnded(lock, () => requested.length + memberReads.length);

  expect((await listOfflineAssets()).get('images/diagram.png')).toBe(etagOf('images/diagram.png'));
});

async function reachedOnHeldClock(reached: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + HELD_CLOCK_WAIT_MS;
  while (!(await reached()) && performance.now() < deadline) await realTimeElapsed(10);
}

test('on Cloud desktop, PDFs the desktop shell cannot serve listed ahead of a page image do not hold its first download back by the spacing between downloads', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const brainId = crypto.randomUUID();
  const endpoint = showOnDesktop(brainId);
  const memberReads = answerMemberReads(endpoint);
  serveDesktopShell(
    () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }),
  );
  const pdfPaths = ['docs/a.pdf', 'docs/b.pdf', 'docs/c.pdf', 'docs/d.pdf', 'docs/e.pdf'];
  const imagePath = 'images/diagram.png';
  const listing = [
    ...pdfPaths.map((path) => fileRow(path, 'pdf', 'pdf')),
    fileRow(imagePath, 'png', 'png'),
  ];
  listings.set(brainId, listing);
  expect(offlineAssetsOfListing(listing, 'cloud').map((asset) => asset.path)).toEqual([
    ...pdfPaths,
    imagePath,
  ]);

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await reachedOnHeldClock(
    async () => (await listOfflineAssets()).get(imagePath) === etagOf(imagePath),
  );

  expect((await listOfflineAssets()).get(imagePath)).toBe(etagOf(imagePath));
  expect(memberReads).toEqual([imagePath]);
  await vi.waitFor(async () => expect(await prefetchHeld(lock)).toBe(false), { timeout: 10_000 });
});

test('on Cloud desktop, images whose downloads keep failing still pause the first download', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const brainId = crypto.randomUUID();
  const endpoint = showOnDesktop(brainId);
  const memberReads = answerMemberReads(endpoint);
  const requested = serveDesktopShell(() => new Response(null, { status: 503 }));
  listings.set(brainId, [
    fileRow('images/a.png', 'png', 'png'),
    fileRow('images/b.png', 'png', 'png'),
    fileRow('images/c.png', 'png', 'png'),
    fileRow('images/d.png', 'png', 'png'),
  ]);

  const lock = startPrefetch();
  await firstPassEnded(lock, () => requested.length + memberReads.length);

  expect(memberReads).toEqual(['images/a.png', 'images/b.png', 'images/c.png']);
  expect(await listOfflineAssets()).toEqual(new Map());
  expect(warn).toHaveBeenCalledWith(
    '[offline] download paused after repeated failures',
    expect.anything(),
  );
});

function listedAsset(entries: readonly DocumentListEntry[], path: string): ListedAsset {
  return issued(offlineAssetsOfListing(entries, 'cloud').find((asset) => asset.path === path));
}

async function offlinePageBytes(asset: ListedAsset): Promise<Uint8Array | null> {
  const saved = await readOfflineAssetForUrl(
    versionedAssetHref(assetHref(asset.path), asset.version),
  );
  return saved === null ? null : new Uint8Array(await saved.arrayBuffer());
}

test('on Cloud desktop, an image counted as saved is what the offline page reads for its listed version after a collaborator replaced it mid-download', async () => {
  const brainId = crypto.randomUUID();
  const endpoint = showOnDesktop(brainId);
  const unchangedPath = 'images/unchanged.png';
  const replacedPath = 'images/replaced.png';
  const replacementEtag = '"etag-after-replacement"';
  const memberReads: { path: string; etag: string }[] = [];
  endpoint.answerCloud('brains.assets.lookup', (request) => {
    const path = issued(new URL(request.url).searchParams.get('path') ?? undefined);
    const etag = path === replacedPath ? replacementEtag : etagOf(path);
    memberReads.push({ path, etag });
    return assetItem(path, {
      path,
      id: assetIdOf(path),
      contentType: 'image/png',
      size: path === replacedPath ? REPLACEMENT_PNG.byteLength : PNG.byteLength,
      etag,
      link: `${FILE_STORE}/${path}?sig=1`,
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
  });
  serveDesktopShell(
    (path) =>
      new Response(path === replacedPath ? REPLACEMENT_PNG : PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
  );
  const listing = [fileRow(unchangedPath, 'png', 'png'), fileRow(replacedPath, 'png', 'png')];
  const unchanged = listedAsset(listing, unchangedPath);
  const replaced = listedAsset(listing, replacedPath);

  const unchangedResult = await saveOfflineAsset(unchanged);
  const replacedResult = await saveOfflineAsset(replaced);

  expect(memberReads).toEqual([
    { path: unchangedPath, etag: unchanged.version },
    { path: replacedPath, etag: replacementEtag },
  ]);
  expect(replaced.version).not.toBe(replacementEtag);
  expect(unchangedResult).toBe('cached');
  expect(await offlinePageBytes(unchanged)).toEqual(PNG);
  const replacedBytes = await offlinePageBytes(replaced);
  if (replacedResult === 'cached') expect(replacedBytes).toEqual(PNG);
  else {
    expect(replacedResult).toBe('skipped');
    expect(replacedBytes).toBeNull();
  }
});

test('on Cloud desktop, the first download saves an unchanged image listed after three images a collaborator replaced before their downloads', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const brainId = crypto.randomUUID();
  const endpoint = showOnDesktop(brainId);
  const replacedPaths = ['images/a.png', 'images/b.png', 'images/c.png'];
  const unchangedPath = 'images/unchanged.png';
  const memberReads: string[] = [];
  endpoint.answerCloud('brains.assets.lookup', (request) => {
    const path = issued(new URL(request.url).searchParams.get('path') ?? undefined);
    memberReads.push(path);
    const replaced = replacedPaths.includes(path);
    return assetItem(path, {
      path,
      id: assetIdOf(path),
      contentType: 'image/png',
      size: replaced ? REPLACEMENT_PNG.byteLength : PNG.byteLength,
      etag: replaced ? `"etag-replacement-of-${path}"` : etagOf(path),
      link: `${FILE_STORE}/${path}?sig=1`,
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
  });
  const requested = serveDesktopShell(
    (path) =>
      new Response(replacedPaths.includes(path) ? REPLACEMENT_PNG : PNG, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
  );
  const listing = [
    ...replacedPaths.map((path) => fileRow(path, 'png', 'png')),
    fileRow(unchangedPath, 'png', 'png'),
  ];
  listings.set(brainId, listing);

  const lock = startPrefetch();
  await firstPassEnded(lock, () => requested.length + memberReads.length);

  expect(memberReads.slice(0, 3)).toEqual(replacedPaths);
  for (const path of replacedPaths)
    expect(await offlinePageBytes(listedAsset(listing, path))).toBeNull();
  expect(await offlinePageBytes(listedAsset(listing, unchangedPath))).toEqual(PNG);
});
