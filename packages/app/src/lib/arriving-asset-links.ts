import { ARRIVING_ASSET_LINK_GRACE_MS } from '@inkeep/openknowledge-core/constants/asset-links';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';
import { isCloudBrain } from './cloud-connection-copy';
import { latestDocumentListRequest } from './document-list-requests';

interface Arrival {
  readonly afterRequest: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

const arrivals = new Map<string, Arrival>();
const settledHere = new Map<string, Arrival>();
const settledRows = new Map<string, Arrival>();
const droppedRows = new Map<DroppedUploadRow, string>();
const listeners = new Set<() => void>();
const listingRequesters = new Set<() => void>();
const NO_ROWS: ReadonlySet<string> = new Set();
let rowsSnapshot: ReadonlySet<string> = NO_ROWS;
let droppedSnapshot: ReadonlySet<string> = NO_ROWS;

export interface DroppedUploadRow {
  moveTo(path: string): void;
  release(): void;
}

function notify(): void {
  rowsSnapshot = settledRows.size === 0 ? NO_ROWS : new Set(settledRows.keys());
  droppedSnapshot = droppedRows.size === 0 ? NO_ROWS : new Set(droppedRows.values());
  for (const listener of listeners) listener();
}

function requestListing(): void {
  for (const requester of listingRequesters) requester();
}

function noteAwaitingListing(table: Map<string, Arrival>, paths: Iterable<string>): void {
  const afterRequest = latestDocumentListRequest();
  let added = false;
  for (const path of paths) {
    if (table.has(path)) continue;
    table.set(path, { afterRequest, graceTimer: null });
    added = true;
  }
  if (!added) return;
  notify();
  requestListing();
}

export function noteArrivedAssetLinks(paths: Iterable<string>): void {
  if (!isCloudBrain()) return;
  noteAwaitingListing(arrivals, paths);
}

export function noteUploadedAssetLinks(paths: Iterable<string>): void {
  noteAwaitingListing(settledHere, paths);
}

export function noteSettledAssetUploads(paths: Iterable<string>, cloudPath: string): void {
  if (!isCloudBrain()) return;
  noteAwaitingListing(settledRows, [cloudPath]);
  noteAwaitingListing(settledHere, paths);
}

export function holdDroppedUploadRow(path: string): DroppedUploadRow {
  const row: DroppedUploadRow = {
    moveTo(next) {
      const held = droppedRows.get(row);
      if (held === undefined || held === next) return;
      droppedRows.set(row, next);
      notify();
    },
    release() {
      if (droppedRows.delete(row)) notify();
    },
  };
  droppedRows.set(row, path);
  notify();
  return row;
}

function settleAwaitingListing(table: Map<string, Arrival>, request: number): boolean {
  let awaitingLaterListing = false;
  for (const [path, arrival] of table) {
    if (request <= arrival.afterRequest) {
      awaitingLaterListing = true;
      continue;
    }
    if (arrival.graceTimer !== null) continue;
    arrival.graceTimer = setTimeout(() => {
      if (table.get(path) !== arrival) return;
      table.delete(path);
      notify();
    }, ARRIVING_ASSET_LINK_GRACE_MS);
  }
  return awaitingLaterListing;
}

export function settleArrivingAssetLinks(request: number): void {
  const arriving = settleAwaitingListing(arrivals, request);
  const settled = settleAwaitingListing(settledHere, request);
  const rows = settleAwaitingListing(settledRows, request);
  if (arriving || settled || rows) requestListing();
}

export function onArrivingAssetLinksNeedListing(requester: () => void): () => void {
  listingRequesters.add(requester);
  return () => {
    listingRequesters.delete(requester);
  };
}

export function resetArrivingAssetLinks(): void {
  if (
    arrivals.size === 0 &&
    settledHere.size === 0 &&
    settledRows.size === 0 &&
    droppedRows.size === 0
  )
    return;
  for (const arrival of [...arrivals.values(), ...settledHere.values(), ...settledRows.values()])
    if (arrival.graceTimer !== null) clearTimeout(arrival.graceTimer);
  arrivals.clear();
  settledHere.clear();
  settledRows.clear();
  droppedRows.clear();
  notify();
}

registerBrainScopeReset(resetArrivingAssetLinks);

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useArrivingAssetLink(path: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => path !== null && arrivals.has(path),
    () => false,
  );
}

export function currentSettledAssetRows(): ReadonlySet<string> {
  return rowsSnapshot;
}

export function useSettledAssetRows(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => rowsSnapshot,
    () => NO_ROWS,
  );
}

export function useDroppedUploadRows(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => droppedSnapshot,
    () => NO_ROWS,
  );
}

export function useSettledAssetUpload(path: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => path !== null && settledHere.has(path),
    () => false,
  );
}

export function useAssetLinkAwaitingListing(path: string | null): boolean {
  const arriving = useArrivingAssetLink(path);
  const settled = useSettledAssetUpload(path);
  return arriving || settled;
}
