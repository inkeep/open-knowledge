import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import {
  type DocumentListEntry,
  DocumentListEntrySchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { afterEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import type { DocumentListing } from '@/lib/documents-fetch';
import { listOfflineAssets, readOfflineAssetForUrl, saveOfflineAsset } from '@/lib/offline-assets';
import {
  offlineListingDatabaseName,
  readOfflineListing,
  writeOfflineListing,
} from '@/lib/offline-listing-store';
import { startBrainOfflinePrefetch } from './offline-prefetch';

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
const PREFETCH_START_MS = 15_000;
const stops: (() => void)[] = [];

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

function show(brainId: string): void {
  switchBrainScope({ brainPath: `/projects/${brainId}` });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(SERVER)), accountId: ACCOUNT_ID },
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
}

function bytesOf(path: string, version: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${path}@${version}`);
}

function serveFiles(onRequest: (path: string, version: string) => void = () => {}): string[] {
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), SERVER);
      const path = url.searchParams.get('path') ?? '';
      const version = url.searchParams.get('etag') ?? '';
      requested.push(`${path}@${version}`);
      onRequest(path, version);
      const response = new Response(bytesOf(path, version), {
        headers: { 'content-type': 'image/png' },
      });
      Object.defineProperty(response, 'url', { value: url.href });
      return response;
    }),
  );
  return requested;
}

function fileRow(path: string, version: string): DocumentListEntry {
  return DocumentListEntrySchema.parse({
    kind: 'asset',
    path,
    assetExt: 'png',
    referencedBy: [],
    etag: version,
    size: 12,
    assetClass: 'png',
  });
}

function pageRow(documentPath: string): DocumentListEntry {
  return DocumentListEntrySchema.parse({
    kind: 'document',
    documentPath,
    path: `${documentPath}.md`,
    docExt: '.md',
    size: 1,
    modified: '2026-12-01T00:00:00.000Z',
    revision: 'epoch:1',
  });
}

async function save(path: string, version: string): Promise<void> {
  expect(await saveOfflineAsset({ path, version, size: 12 })).toBe('cached');
}

async function savedBytes(path: string): Promise<string | null> {
  const blob = await readOfflineAssetForUrl(assetHref(path));
  return blob === null ? null : new TextDecoder().decode(await blob.arrayBuffer());
}

async function prefetchHeld(name: string): Promise<boolean> {
  const { held } = await navigator.locks.query();
  return (held ?? []).some((lock) => lock.name === name);
}

function startPrefetch(
  cacheDocumentForOffline: (documentPath: string) => Promise<'cached'> = async () => 'cached',
) {
  const lock = `${issued(offlineListingDatabaseName())}:prefetch`;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  stops.push(
    startBrainOfflinePrefetch({
      listLocalCopies: async () => new Set(),
      cacheDocumentForOffline,
    }),
  );
  return lock;
}

async function passEnded(lock: string): Promise<void> {
  await vi.waitFor(async () => expect(await prefetchHeld(lock)).toBe(false), { timeout: 10_000 });
}

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  listings.clear();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

test('a file download that starts after the person switched brains leaves the newly shown brain’s saved files as they were', async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const requested = serveFiles();
  show(second);
  await save('images/b.png', 'v-second');
  show(first);
  listings.set(first, [fileRow('images/a.png', 'v-first'), fileRow('images/b.png', 'v-first')]);
  requested.length = 0;

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(
    async () => {
      expect(requested).toEqual(['images/a.png@v-first']);
      expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', 'v-first']]));
      expect(vi.getTimerCount()).toBe(1);
    },
    { timeout: 10_000 },
  );
  expect(await prefetchHeld(lock)).toBe(true);

  show(second);
  await passEnded(lock);

  expect(await listOfflineAssets()).toEqual(new Map([['images/b.png', 'v-second']]));
  expect(await savedBytes('images/b.png')).toBe('images/b.png@v-second');
});

test('a file download that answers after the person switched brains leaves the newly shown brain’s saved files as they were', async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  let switched = false;
  serveFiles((path, version) => {
    if (path === 'images/b.png' && version === 'v-first' && !switched) {
      switched = true;
      show(second);
    }
  });
  show(second);
  await save('images/b.png', 'v-second');
  show(first);
  listings.set(first, [fileRow('images/b.png', 'v-first')]);

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(switched).toBe(true), { timeout: 10_000 });
  await passEnded(lock);

  expect(await listOfflineAssets()).toEqual(new Map([['images/b.png', 'v-second']]));
  expect(await savedBytes('images/b.png')).toBe('images/b.png@v-second');
});

test('removing a file the old brain no longer lists, interrupted by a brain switch, leaves the newly shown brain’s saved files as they were', async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  serveFiles();
  show(second);
  await save('images/y.png', 'v-second');
  show(first);
  await save('images/x.png', 'v-first');
  await save('images/y.png', 'v-first');
  listings.set(first, []);

  const removed: unknown[] = [];
  const deleteFromStore = IDBObjectStore.prototype.delete;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
    this: IDBObjectStore,
    key: IDBValidKey | IDBKeyRange,
  ) {
    removed.push(key);
    if (removed.length === 1) show(second);
    return deleteFromStore.call(this, key);
  });

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(removed[0]).toBe('images/x.png'), { timeout: 10_000 });
  await passEnded(lock);

  expect(await listOfflineAssets()).toEqual(new Map([['images/y.png', 'v-second']]));
  expect(await savedBytes('images/y.png')).toBe('images/y.png@v-second');
});

test('a page download that finishes after the person switched brains leaves the newly shown brain’s record of downloaded pages as it was', async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const kept = { 'notes/kept': 'epoch:7' };
  show(second);
  await writeOfflineListing('prefetched-revisions', kept);
  show(first);
  listings.set(first, [pageRow('notes/new')]);

  const asked: string[] = [];
  const lock = startPrefetch(async (documentPath) => {
    asked.push(documentPath);
    show(second);
    return 'cached';
  });
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(asked).toEqual(['notes/new']), { timeout: 10_000 });
  await passEnded(lock);

  expect(await readOfflineListing('prefetched-revisions')).toEqual(kept);
});

test('a pass that runs to its end while the brain stays shown saves its files and its record', async () => {
  const first = crypto.randomUUID();
  serveFiles();
  show(first);
  listings.set(first, [pageRow('notes/new'), fileRow('images/a.png', 'v-first')]);

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(
    async () => {
      expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', 'v-first']]));
    },
    { timeout: 10_000 },
  );
  await passEnded(lock);

  expect(await readOfflineListing('prefetched-revisions')).toEqual({ 'notes/new': 'epoch:1' });
  expect(await savedBytes('images/a.png')).toBe('images/a.png@v-first');
});
