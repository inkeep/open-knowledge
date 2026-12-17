import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { currentAssetVersionHost } from '@/lib/listed-asset-version';
import {
  forgetOfflineAsset,
  listOfflineAssets,
  readOfflineAssetForUrl,
  saveOfflineAsset,
} from '@/lib/offline-assets';
import { offlineAssetsOfListing, startOfflinePrefetch } from './offline-prefetch';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ACCOUNT_ID = 'usr_1';
const testerLocation = `${location.pathname}${location.search}${location.hash}`;

const PATH = 'images/chart.png';

interface Version {
  readonly etag: string;
  readonly sha256?: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

const wholeFile = (digit: string, bytes: number[]): Version => ({
  etag: `"sha256-${digit.repeat(64)}"`,
  sha256: digit.repeat(64),
  bytes: new Uint8Array(bytes),
});

const inParts = (digit: string, bytes: number[]): Version => ({
  etag: `"sha256-parts-8388608-${digit.repeat(64)}"`,
  bytes: new Uint8Array(bytes),
});

const UPLOADS = [
  { upload: 'whole-file', A: wholeFile('a', [137, 80, 1]), B: wholeFile('b', [137, 80, 2, 2]) },
  { upload: 'multipart', A: inParts('a', [137, 80, 1]), B: inParts('b', [137, 80, 2, 2]) },
] as const;

const [{ A }] = UPLOADS;

const realFetch = window.fetch;
const stops: (() => void)[] = [];
let current: Version = A;
let fetches = 0;
let runs = 0;

function servedFrom(url: URL, version: Version): Response {
  const response = new Response(version.bytes, { headers: { 'content-type': 'image/png' } });
  Object.defineProperty(response, 'url', { value: url.href });
  return response;
}

function serveLikeTheRecordRoute(input: RequestInfo | URL): Response {
  const url = new URL(String(input), window.location.href);
  if (url.searchParams.get('path') !== PATH) return new Response('Not found', { status: 404 });
  const named = url.searchParams.get('etag');
  if (named !== null && named !== current.etag) url.searchParams.set('etag', current.etag);
  return servedFrom(url, current);
}

function listingRow() {
  return {
    kind: 'asset',
    path: PATH,
    ...(current.sha256 === undefined ? {} : { sha256: current.sha256 }),
    etag: current.etag,
    size: current.bytes.byteLength,
    assetClass: 'png',
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: issued(parseCloudServer('https://app.openknowledge.com')),
        accountId: ACCOUNT_ID,
      },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(BRAIN_ID);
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
  current = A;
  fetches = 0;
  runs = 0;
  window.fetch = (async (input: RequestInfo | URL) => {
    fetches++;
    return serveLikeTheRecordRoute(input);
  }) as typeof fetch;
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  window.fetch = realFetch;
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  window.history.replaceState(null, '', testerLocation);
});

function startDownload(onList: () => void) {
  const listeners = new Set<(documentPaths: readonly string[] | undefined) => void>();
  stops.push(
    startOfflinePrefetch({
      target: {
        listLocalCopies: async () => new Set(),
        cacheDocumentForOffline: async () => 'cached',
      },
      assets: {
        list: async () => {
          const listed = offlineAssetsOfListing([listingRow()], currentAssetVersionHost());
          onList();
          return listed;
        },
        saved: listOfflineAssets,
        save: saveOfflineAsset,
        forget: forgetOfflineAsset,
      },
      loadPages: async () => [],
      readRevisions: async () => ({}),
      writeRevisions: async () => {},
      canRun: () => true,
      hasStorageRoom: async () => true,
      exclusive: async (run) => {
        const outcome = await run();
        runs++;
        return outcome;
      },
      startDelayMs: 0,
      betweenDocumentsMs: 0,
      rerunMs: 60 * 60_000,
      maxConsecutiveFailures: 3,
      storageCheckEvery: 20,
      changeDelayMs: 0,
      subscribeChanges: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }),
  );
  return () => {
    for (const listener of listeners) listener(undefined);
  };
}

async function savedBytes(): Promise<Uint8Array | null> {
  const blob = await readOfflineAssetForUrl(
    `/v1/brains/local/assets/download?${new URLSearchParams({ path: PATH })}`,
  );
  return blob === null ? null : new Uint8Array(await blob.arrayBuffer());
}

test.each(UPLOADS)(
  "$upload: a file listed at A, replaced by B while it was saving, then restored to A, is saved offline with A's bytes",
  async ({ A, B }) => {
    current = A;
    let lists = 0;
    const announceChange = startDownload(() => {
      if (++lists === 1) current = B;
    });
    await expect.poll(listOfflineAssets).toEqual(new Map([[PATH, B.etag]]));
    expect(await savedBytes()).toEqual(B.bytes);

    current = A;
    announceChange();

    await expect.poll(listOfflineAssets).toEqual(new Map([[PATH, A.etag]]));
    expect(await savedBytes()).toEqual(A.bytes);
  },
);

test.each(UPLOADS)(
  '$upload: a file the listing reports at the version the server holds is saved once, under that version',
  async ({ A }) => {
    current = A;
    const announceChange = startDownload(() => {});
    await expect.poll(() => runs).toBe(1);
    expect({ saved: await listOfflineAssets(), fetches }).toEqual({
      saved: new Map([[PATH, A.etag]]),
      fetches: 1,
    });

    announceChange();
    await expect.poll(() => runs).toBe(2);
    expect({ saved: await listOfflineAssets(), fetches }).toEqual({
      saved: new Map([[PATH, A.etag]]),
      fetches: 1,
    });
    expect(await savedBytes()).toEqual(A.bytes);
  },
);
