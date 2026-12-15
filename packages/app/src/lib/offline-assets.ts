import {
  ASSET_DELIVERY_BYTES,
  ASSET_DELIVERY_HEADER,
} from '@inkeep/openknowledge-core/constants/asset-links';
import { parseCloudBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  isPublicApiAnswerObject,
  NotFoundResourceSchema,
} from '@inkeep/openknowledge-core/public-api';
import {
  type AssetRequestBrains,
  assetFetchHref,
  parseAssetPathRequest,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { readMemberAsset, shownCloudBrainOnDesktop } from './asset-link';
import type { AssetView } from './asset-view';
import { recheckBrainAccess } from './brain-admission';
import { getBrowserBrainPrincipal } from './brain-capabilities';
import {
  getBrainScopeGeneration,
  getBrainScopeSignal,
  getShownBrain,
  registerBrainScopeReset,
} from './brain-scope';
import {
  indexedDbAvailable,
  openStoredDatabase,
  type StoredDatabaseName,
  storedDatabaseName,
} from './browser-storage/indexed-db';
import { brainStorageScope } from './storage-scope';

interface SavedAsset {
  readonly bytes: ArrayBuffer;
  readonly type: string;
  readonly version: string;
}

export interface ListedAsset {
  readonly viewKind?: AssetView['kind'];
  readonly path: string;
  readonly version: string;
  readonly size: number | null;
}

interface AssetRequest {
  readonly url: URL;
  readonly path: string;
  readonly version: string | undefined;
  readonly brains: AssetRequestBrains;
}

const DATABASE_BASE = 'offline-assets-v1';
const ASSET_STORE = 'assets';
const VERSION_STORE = 'versions';
const DATABASE_VERSION = 2;
const FALLBACK_MARK = 'okOfflineAsset';
const MEDIA_SELECTOR = 'img, video, audio, source';
const PROBE_DEADLINE_MS = 5_000;
const REFUSAL_READ_DEADLINE_MS = 5_000;
const BRAIN_REFUSAL_MEDIA_TYPE = 'application/json';
const BRAIN_REFUSAL_CODE = 'NOT_FOUND';

const objectUrls = new Map<string, { readonly version: string; readonly url: string }>();
const replacedObjectUrls = new Set<string>();
let networkFetch: typeof fetch | null = null;

registerBrainScopeReset(() => {
  for (const { url } of objectUrls.values()) URL.revokeObjectURL(url);
  for (const url of replacedObjectUrls) URL.revokeObjectURL(url);
  objectUrls.clear();
  replacedObjectUrls.clear();
});

function offlineAssetDatabaseName(): StoredDatabaseName | undefined {
  const scope = brainStorageScope();
  if (scope === undefined || getBrowserBrainPrincipal() === null) return undefined;
  return storedDatabaseName(DATABASE_BASE, scope);
}

export function normalizeAssetPath(path: string): string {
  return path.replace(/^\/+/, '');
}

function pageHref(): string {
  return typeof window === 'undefined' ? 'http://localhost' : window.location.href;
}

function assetUrl(raw: string): AssetRequest | null {
  let url: URL;
  try {
    url = new URL(raw, pageHref());
  } catch {
    return null;
  }
  const request = parseAssetPathRequest(url);
  return request === null
    ? null
    : {
        url,
        path: normalizeAssetPath(request.path),
        version: request.etag,
        brains: request.brains,
      };
}

function isShownBrain(brainId: string): boolean {
  const scope = brainStorageScope();
  if (scope?.per !== 'brain' || scope.brain === undefined) return false;
  const named =
    scope.brain.host === 'cloud' ? parseCloudBrainId(brainId) : parseDeviceBrainId(brainId);
  return named === scope.brain.brainId;
}

function servesShownBrain(origin: string): boolean {
  if (origin === new URL(pageHref()).origin) return true;
  const shown = getShownBrain();
  if (shown?.kind === 'cloud') return origin === shown.brain.account.server;
  return shown?.kind === 'local' && origin === new URL(shown.server).origin;
}

function namesShownBrain(asset: AssetRequest): boolean {
  if (!servesShownBrain(asset.url.origin)) return false;
  return asset.brains.kind === 'by-id' && asset.brains.ids.every(isShownBrain);
}

function openAssetDatabase(name: StoredDatabaseName): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = openStoredDatabase(name, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      for (const store of [ASSET_STORE, VERSION_STORE]) {
        if (!request.result.objectStoreNames.contains(store))
          request.result.createObjectStore(store);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withAssetStores<T>(
  mode: IDBTransactionMode,
  run: (stores: { assets: IDBObjectStore; versions: IDBObjectStore }) => IDBRequest<T>,
): Promise<T | null> {
  if (!indexedDbAvailable()) return null;
  const name = offlineAssetDatabaseName();
  if (name === undefined) return null;
  try {
    const db = await openAssetDatabase(name);
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction([ASSET_STORE, VERSION_STORE], mode);
        const request = run({
          assets: tx.objectStore(ASSET_STORE),
          versions: tx.objectStore(VERSION_STORE),
        });
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  } catch (error) {
    if (mode === 'readwrite') console.warn('[offline] could not save offline file', error);
    return null;
  }
}

function isSavedAsset(value: unknown): value is SavedAsset {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<SavedAsset>;
  return (
    Object.prototype.toString.call(record.bytes) === '[object ArrayBuffer]' &&
    typeof record.type === 'string' &&
    typeof record.version === 'string'
  );
}

async function readSavedAsset(path: string): Promise<SavedAsset | null> {
  const stored = await withAssetStores<unknown>('readonly', ({ assets }) =>
    assets.get(normalizeAssetPath(path)),
  );
  return isSavedAsset(stored) ? stored : null;
}

export function savedVersionServes(saved: string, requested: string | undefined): boolean {
  return requested === undefined || requested === saved;
}

async function readSavedAssetFor(asset: AssetRequest): Promise<SavedAsset | null> {
  if (!namesShownBrain(asset)) return null;
  const saved = await readSavedAsset(asset.path);
  if (saved === null) return null;
  return savedVersionServes(saved.version, asset.version) ? saved : null;
}

export async function readOfflineAssetForUrl(url: string): Promise<Blob | null> {
  const asset = assetUrl(url);
  const saved = asset === null ? null : await readSavedAssetFor(asset);
  return saved === null ? null : new Blob([saved.bytes], { type: saved.type });
}

export async function listOfflineAssets(): Promise<Map<string, string>> {
  const saved = new Map<string, string>();
  if (!indexedDbAvailable()) return saved;
  const name = offlineAssetDatabaseName();
  if (name === undefined) return saved;
  try {
    const db = await openAssetDatabase(name);
    try {
      await new Promise<void>((resolve, reject) => {
        const request = db
          .transaction(VERSION_STORE, 'readonly')
          .objectStore(VERSION_STORE)
          .openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor === null) {
            resolve();
            return;
          }
          if (typeof cursor.key === 'string' && typeof cursor.value === 'string')
            saved.set(cursor.key, cursor.value);
          cursor.continue();
        };
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  } catch {}
  return saved;
}

export async function forgetOfflineAsset(path: string): Promise<void> {
  const key = normalizeAssetPath(path);
  await withAssetStores('readwrite', ({ assets, versions }) => {
    assets.delete(key);
    return versions.delete(key);
  });
}

export function offlineAssetHasTransport(asset: ListedAsset): boolean {
  return asset.viewKind === 'image' || shownCloudBrainOnDesktop() === null;
}

export async function saveOfflineAsset(
  asset: ListedAsset,
): Promise<'cached' | 'skipped' | 'failed'> {
  const whileShown = getBrainScopeSignal();
  const generation = getBrainScopeGeneration();
  const brain = asset.viewKind === 'image' ? shownCloudBrainOnDesktop() : null;
  let path = asset.path;
  let saved: SavedAsset;
  try {
    const getBytes = networkFetch ?? fetch;
    if (brain !== null) {
      const read = await readMemberAsset(brain, path, whileShown);
      if (read.etag !== asset.version) return 'skipped';
      const response = await getBytes(read.link, { credentials: 'omit', signal: whileShown });
      if (!response.ok) return 'failed';
      path = read.path;
      saved = { bytes: await response.arrayBuffer(), type: read.contentType, version: read.etag };
    } else {
      const href = assetFetchHref(path, asset.version);
      const response = await getBytes(href, {
        headers: { [ASSET_DELIVERY_HEADER]: ASSET_DELIVERY_BYTES },
        signal: whileShown,
      });
      if (!response.ok) {
        const requested = assetUrl(href);
        if (requested !== null)
          void recheckIfRefused(response, () => response, requested, generation);
        return 'failed';
      }
      const served = parseAssetPathRequest(new URL(response.url))?.etag;
      if (served === undefined) return 'failed';
      saved = {
        bytes: await response.arrayBuffer(),
        type: response.headers.get('content-type') ?? '',
        version: served,
      };
    }
  } catch {
    return 'failed';
  }
  if (whileShown.aborted) return 'failed';
  const key = normalizeAssetPath(path);
  const stored = await withAssetStores('readwrite', ({ assets, versions }) => {
    assets.put(saved, key);
    return versions.put(saved.version, key);
  });
  return stored === null ? 'failed' : 'cached';
}

function releaseReplacedObjectUrls(): void {
  if (replacedObjectUrls.size === 0) return;
  const shown = new Set<string>();
  for (const element of document.querySelectorAll(MEDIA_SELECTOR)) {
    const source = mediaSource(element);
    if (source !== null) shown.add(source);
  }
  for (const url of replacedObjectUrls) {
    if (shown.has(url)) continue;
    URL.revokeObjectURL(url);
    replacedObjectUrls.delete(url);
  }
}

function objectUrlFor(path: string, saved: SavedAsset, blob: Blob): string {
  const existing = objectUrls.get(path);
  if (existing?.version === saved.version) {
    releaseReplacedObjectUrls();
    return existing.url;
  }
  const url = URL.createObjectURL(blob);
  objectUrls.set(path, { version: saved.version, url });
  if (existing !== undefined) replacedObjectUrls.add(existing.url);
  releaseReplacedObjectUrls();
  return url;
}

function dataUrlFor(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

function savedMediaUrl(path: string, saved: SavedAsset): string | Promise<string | null> {
  const blob = new Blob([saved.bytes], { type: saved.type });
  return blob.type === 'image/svg+xml' ? dataUrlFor(blob) : objectUrlFor(path, saved, blob);
}

export async function readOfflineMediaSource(
  href: string,
  signal: AbortSignal,
): Promise<string | null> {
  const asset = assetUrl(href);
  if (asset === null || signal.aborted) return null;
  const saved = await readSavedAssetFor(asset);
  if (saved === null || signal.aborted) return null;
  return savedMediaUrl(asset.path, saved);
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function assetGet(input: RequestInfo | URL, init: RequestInit | undefined): AssetRequest | null {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  return method.toUpperCase() === 'GET' ? assetUrl(requestUrl(input)) : null;
}

function mediaTypeOf(response: Response): string | undefined {
  return response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
}

function mayNameRefusedBrain(response: Response): boolean {
  return response.status === 404 && mediaTypeOf(response) === BRAIN_REFUSAL_MEDIA_TYPE;
}

function refusedByStatus(response: Response): boolean {
  return response.status === 401 || response.status === 403;
}

function mayRefuseBrainAccess(response: Response): boolean {
  return refusedByStatus(response) || mayNameRefusedBrain(response);
}

function namesRefusedBrain(text: string): boolean {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    isPublicApiAnswerObject(answer) &&
    answer.code === BRAIN_REFUSAL_CODE &&
    NotFoundResourceSchema.safeParse(answer.data).data?.resource === 'brain'
  );
}

async function readRefusalText(response: Response): Promise<string | null> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const expired = Promise.withResolvers<null>();
  const deadline = setTimeout(() => expired.resolve(null), REFUSAL_READ_DEADLINE_MS);
  const read = async (): Promise<string> => {
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  };
  try {
    return await Promise.race([read(), expired.promise]);
  } catch {
    return null;
  } finally {
    clearTimeout(deadline);
    void reader.cancel().catch(() => undefined);
  }
}

function stillShows(asset: AssetRequest, generation: number): boolean {
  return generation === getBrainScopeGeneration() && namesShownBrain(asset);
}

function recheckIfRefused(
  answer: Response,
  readableBody: () => Response,
  asset: AssetRequest,
  generation: number,
): Promise<void> {
  if (!mayRefuseBrainAccess(answer) || !stillShows(asset, generation)) return Promise.resolve();
  if (refusedByStatus(answer)) {
    void recheckBrainAccess('authorization-changed');
    return Promise.resolve();
  }
  return readRefusalText(readableBody()).then((text) => {
    if (text === null) {
      console.warn(
        '[offline] could not read the body of a 404 asset answer, so no access recheck was requested',
      );
      return;
    }
    if (namesRefusedBrain(text) && stillShows(asset, generation))
      void recheckBrainAccess('authorization-changed');
  });
}

type ProbeAnswer = Response | 'unreachable' | 'unanswered';

async function answerTo(
  probe: typeof fetch,
  source: URL,
  signal: AbortSignal,
): Promise<Response | 'unreachable'> {
  try {
    return await probe(
      source.href,
      source.origin === window.location.origin
        ? {
            headers: { Range: 'bytes=0-0', [ASSET_DELIVERY_HEADER]: ASSET_DELIVERY_BYTES },
            signal,
          }
        : { signal, mode: 'no-cors' },
    );
  } catch {
    return 'unreachable';
  }
}

async function probeAsset(
  probe: typeof fetch,
  source: URL,
  signal: AbortSignal,
): Promise<ProbeAnswer> {
  const expired = Promise.withResolvers<'unanswered'>();
  const deadline = setTimeout(() => expired.resolve('unanswered'), PROBE_DEADLINE_MS);
  try {
    return await Promise.race([answerTo(probe, source, signal), expired.promise]);
  } finally {
    clearTimeout(deadline);
  }
}

function mediaSource(element: Element): string | null {
  if (element instanceof HTMLImageElement) return element.currentSrc || element.src;
  if (element instanceof HTMLMediaElement) return element.currentSrc || element.src;
  if (element instanceof HTMLSourceElement) return element.src;
  return null;
}

async function restoreMedia(
  element: HTMLElement,
  source: string,
  asset: AssetRequest,
  event: Event,
  probe: typeof fetch,
  generation: number,
): Promise<void> {
  const src = element.getAttribute('src');
  const srcset = element.getAttribute('srcset');
  const isCurrent = () =>
    element.isConnected &&
    element.getAttribute('src') === src &&
    element.getAttribute('srcset') === srcset &&
    mediaSource(element) === source;
  const unavailable = () => {
    element.dispatchEvent(
      new Event(event.type, {
        bubbles: event.bubbles,
        cancelable: event.cancelable,
        composed: event.composed,
      }),
    );
  };
  const probing = new AbortController();
  const answer = await probeAsset(probe, asset.url, probing.signal);
  if (typeof answer !== 'string') {
    void recheckIfRefused(answer, () => answer, asset, generation).finally(() => probing.abort());
    if (isCurrent()) unavailable();
    return;
  }
  probing.abort();
  if (!isCurrent()) return;
  const saved = await readSavedAssetFor(asset);
  if (!isCurrent()) return;
  if (saved === null) {
    unavailable();
    return;
  }
  const url = await savedMediaUrl(asset.path, saved);
  if (!isCurrent()) return;
  if (url === null) {
    unavailable();
    return;
  }
  if (answer === 'unanswered')
    console.warn('[offline] showing a saved copy because the server did not answer in time');
  if (element instanceof HTMLSourceElement) {
    element.src = url;
    const media = element.parentElement;
    if (media instanceof HTMLMediaElement) media.load();
    return;
  }
  if (element instanceof HTMLImageElement || element instanceof HTMLMediaElement) {
    element.removeAttribute('srcset');
    element.src = url;
  }
}

export function installOfflineAssetFallback(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const underlying = window.fetch;
  networkFetch = underlying;
  const fetchWithFallback = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const generation = getBrainScopeGeneration();
    let response: Response;
    try {
      response = await underlying(input, init);
    } catch (error) {
      if ((error as { name?: string }).name === 'AbortError') throw error;
      const asset = assetGet(input, init);
      const saved = asset === null ? null : await readSavedAssetFor(asset);
      if (saved === null) throw error;
      return new Response(saved.bytes, {
        status: 200,
        headers: { 'content-type': saved.type || 'application/octet-stream' },
      });
    }
    const refused = mayRefuseBrainAccess(response) ? assetGet(input, init) : null;
    if (refused !== null)
      void recheckIfRefused(response, () => response.clone(), refused, generation);
    return response;
  }) as typeof fetch;
  for (const symbol of Object.getOwnPropertySymbols(underlying))
    Object.defineProperty(fetchWithFallback, symbol, {
      value: (underlying as unknown as Record<symbol, unknown>)[symbol],
    });
  window.fetch = fetchWithFallback;

  const onError = (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.matches(MEDIA_SELECTOR)) return;
    const source = mediaSource(target);
    if (source === null || target.dataset[FALLBACK_MARK] === source) return;
    const asset = assetUrl(source);
    if (asset === null || !namesShownBrain(asset)) return;
    event.stopImmediatePropagation();
    target.dataset[FALLBACK_MARK] = source;
    void restoreMedia(target, source, asset, event, underlying, getBrainScopeGeneration());
  };
  document.addEventListener('error', onError, true);
  return () => {
    document.removeEventListener('error', onError, true);
    if (window.fetch === fetchWithFallback) window.fetch = underlying;
    if (networkFetch === underlying) networkFetch = null;
  };
}
