import type {
  CloudAssetFileStatus,
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { useSyncExternalStore } from 'react';
import { noteSettledAssetUploads } from '@/lib/arriving-asset-links';
import { getCloudBrain } from '@/lib/brain-capabilities';

export interface ReservedAssetPath {
  readonly path: string;
  readonly deduped: boolean;
}

interface AssetStatusBridge {
  assetStatusSeed?: () => Promise<readonly CloudAssetStatusEntry[]>;
  onAssetStatus?: (listener: (event: CloudAssetStatusEvent) => void) => () => void;
}

type Waiter<T> = (value: T | null) => void;
type WaiterTable<T> = Map<string, Set<Waiter<T>>>;

const EMPTY_STATUSES: ReadonlyMap<string, CloudAssetStatusEntry> = new Map();
const entries = new Map<string, CloudAssetStatusEntry>();
let snapshot: ReadonlyMap<string, CloudAssetStatusEntry> = EMPTY_STATUSES;
const listeners = new Set<() => void>();
const createdWaiters: WaiterTable<ReservedAssetPath> = new Map();
const linkTargetWaiters: WaiterTable<ReservedAssetPath> = new Map();
const settledWaiters: WaiterTable<string> = new Map();
const touchedBeforeSeed = new Set<string>();
let attachedBrain: string | null = null;
let seededBrain: string | null = null;
let detachBridge: (() => void) | null = null;
let attachment = 0;

function assetStatusBridge(): AssetStatusBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.okDesktop?.cloud;
}

function notify(): void {
  snapshot = entries.size === 0 ? EMPTY_STATUSES : new Map(entries);
  for (const listener of listeners) listener();
}

function settleWaiters<T>(table: WaiterTable<T>, relPath: string, value: T | null): void {
  const pending = table.get(relPath);
  if (pending === undefined) return;
  for (const waiter of pending) waiter(value);
}

function waitFor<T>(
  table: WaiterTable<T>,
  relPath: string,
  budgetMs: number,
  signal: AbortSignal | undefined,
): Promise<T | null> {
  if (signal?.aborted === true) return Promise.resolve(null);
  return new Promise((resolve) => {
    let pending = table.get(relPath);
    if (pending === undefined) {
      pending = new Set();
      table.set(relPath, pending);
    }
    const own = pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish: Waiter<T> = (value) => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      own.delete(finish);
      if (own.size === 0 && table.get(relPath) === own) table.delete(relPath);
      resolve(value);
    };
    const onAbort = () => finish(null);
    own.add(finish);
    signal?.addEventListener('abort', onAbort);
    if (Number.isFinite(budgetMs)) timer = setTimeout(() => finish(null), budgetMs);
  });
}

const CREATE_NOT_COMING: Readonly<Record<CloudAssetFileStatus['kind'], boolean>> = {
  settling: false,
  'waiting-for-connection': true,
  'pending-rename': true,
  'pending-delete': true,
  retrying: false,
  'leg-paused': false,
  held: true,
};

function createNotComing(entry: CloudAssetStatusEntry | undefined): boolean {
  return entry?.kind === 'status' && CREATE_NOT_COMING[entry.status.kind];
}

function windowKnowsItIsOffline(): boolean {
  return globalThis.navigator?.onLine === false;
}

function settleCreated(relPath: string, reserved: ReservedAssetPath | null): void {
  settleWaiters(createdWaiters, relPath, reserved);
  settleWaiters(linkTargetWaiters, relPath, reserved);
}

function apply(event: CloudAssetStatusEvent): void {
  switch (event.kind) {
    case 'status':
      entries.set(event.relPath, event);
      if (createNotComing(event)) settleWaiters(linkTargetWaiters, event.relPath, null);
      break;
    case 'created':
      if (event.deduped) {
        entries.delete(event.relPath);
        noteSettledAssetUploads([event.relPath, event.reservedPath], event.reservedPath);
      } else entries.set(event.relPath, event);
      settleCreated(event.relPath, { path: event.reservedPath, deduped: event.deduped });
      break;
    case 'settled':
      entries.delete(event.relPath);
      noteSettledAssetUploads([event.relPath, event.finalPath], event.finalPath);
      settleCreated(event.relPath, { path: event.finalPath, deduped: false });
      settleWaiters(settledWaiters, event.relPath, event.finalPath);
      break;
    case 'removed':
      entries.delete(event.relPath);
      settleCreated(event.relPath, null);
      settleWaiters(settledWaiters, event.relPath, null);
      break;
    default:
      unknownAssetStatusEvent(event);
  }
}

function unknownAssetStatusEvent(event: never): never {
  throw new Error(`unknown asset status event: ${JSON.stringify(event)}`);
}

function detach(): void {
  const release = detachBridge;
  detachBridge = null;
  attachment += 1;
  attachedBrain = null;
  seededBrain = null;
  entries.clear();
  touchedBeforeSeed.clear();
  for (const relPath of createdWaiters.keys()) settleWaiters(createdWaiters, relPath, null);
  for (const relPath of linkTargetWaiters.keys()) settleWaiters(linkTargetWaiters, relPath, null);
  for (const relPath of settledWaiters.keys()) settleWaiters(settledWaiters, relPath, null);
  if (release !== null) release();
}

function attach(): void {
  const brainUrl = getCloudBrain()?.projectUrl ?? null;
  if (brainUrl !== null && brainUrl === attachedBrain) return;
  if (attachedBrain !== null || detachBridge !== null) {
    detach();
    notify();
  }
  if (brainUrl === null) return;
  const bridge = assetStatusBridge();
  const onAssetStatus = bridge?.onAssetStatus;
  const assetStatusSeed = bridge?.assetStatusSeed;
  if (typeof onAssetStatus !== 'function' || typeof assetStatusSeed !== 'function') return;
  attachedBrain = brainUrl;
  const seededAt = attachment;
  let seeded = false;
  detachBridge = onAssetStatus((event) => {
    if (!seeded) touchedBeforeSeed.add(event.relPath);
    apply(event);
    notify();
  });
  void assetStatusSeed()
    .then((seed) => {
      if (seededAt !== attachment) return;
      for (const entry of seed) {
        if (!touchedBeforeSeed.has(entry.relPath)) apply(entry);
      }
      seededBrain = brainUrl;
      notify();
    })
    .catch((error: unknown) => {
      console.error('[asset-upload-status] the status seed failed', error);
      if (seededAt !== attachment) return;
      seededBrain = brainUrl;
      notify();
    })
    .finally(() => {
      if (seededAt !== attachment) return;
      seeded = true;
      touchedBeforeSeed.clear();
    });
}

function subscribe(listener: () => void): () => void {
  attach();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeAssetUploadStatuses(listener: () => void): () => void {
  return subscribe(listener);
}

export function useAssetUploadStatus(relPath: string | null): CloudAssetStatusEntry | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (relPath === null ? undefined : entries.get(relPath)),
    () => undefined,
  );
}

function statusesKnown(): boolean {
  const brainUrl = getCloudBrain()?.projectUrl ?? null;
  const bridge = assetStatusBridge();
  if (
    brainUrl === null ||
    typeof bridge?.onAssetStatus !== 'function' ||
    typeof bridge.assetStatusSeed !== 'function'
  )
    return true;
  return seededBrain === brainUrl;
}

export function useAssetUploadStatusesKnown(): boolean {
  return useSyncExternalStore(subscribe, statusesKnown, () => true);
}

export function useAssetUploadStatuses(): ReadonlyMap<string, CloudAssetStatusEntry> {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => EMPTY_STATUSES,
  );
}

export function currentAssetUploadPaths(): ReadonlySet<string> {
  return new Set(entries.keys());
}

function knownReservation(relPath: string): ReservedAssetPath | null {
  const known = entries.get(relPath);
  return known?.kind === 'created' ? { path: known.reservedPath, deduped: known.deduped } : null;
}

export function waitForCreated(
  relPath: string,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<ReservedAssetPath | null> {
  attach();
  const known = knownReservation(relPath);
  if (known !== null) return Promise.resolve(known);
  return waitFor(createdWaiters, relPath, budgetMs, signal);
}

export function waitForLinkTarget(
  relPath: string,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<ReservedAssetPath | null> {
  attach();
  const known = knownReservation(relPath);
  if (known !== null) return Promise.resolve(known);
  if (createNotComing(entries.get(relPath)) || windowKnowsItIsOffline()) {
    return Promise.resolve(null);
  }
  return waitFor(linkTargetWaiters, relPath, budgetMs, signal);
}

export function waitForSettled(relPath: string, signal?: AbortSignal): Promise<string | null> {
  attach();
  if (!entries.has(relPath)) return Promise.resolve(null);
  return waitFor(settledWaiters, relPath, Number.POSITIVE_INFINITY, signal);
}

export function _resetAssetUploadStatus(): void {
  detach();
  notify();
  listeners.clear();
}
