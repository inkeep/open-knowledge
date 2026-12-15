import { appendedOlderPage } from '@/components/history-pages';
import type { AssetVersionList } from '@/lib/asset-versions-client';

export type FileHistoryFailure = 'offline' | 'unserved' | 'unavailable';

export type OlderVersionsLoad =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly failure: FileHistoryFailure };

export type FileHistoryListing =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly failure: FileHistoryFailure }
  | {
      readonly kind: 'listed';
      readonly list: AssetVersionList;
      readonly refreshFailure: FileHistoryFailure | null;
      readonly older: OlderVersionsLoad;
    };

export type FileHistoryRelist = 'none' | 'asked' | 'retrying';

export interface FileHistoryState {
  readonly listing: FileHistoryListing;
  readonly reader: number;
  readonly relist: FileHistoryRelist;
  readonly pathAssetId: string | null | undefined;
}

export type FileHistoryEvent =
  | { readonly kind: 'reader-restarted' }
  | { readonly kind: 'relist-requested' }
  | { readonly kind: 'binding-observed'; readonly reader: number; readonly assetId: string }
  | { readonly kind: 'newest-listed'; readonly reader: number; readonly newest: AssetVersionList }
  | { readonly kind: 'newest-absent'; readonly reader: number }
  | {
      readonly kind: 'newest-failed';
      readonly reader: number;
      readonly failure: FileHistoryFailure;
    }
  | { readonly kind: 'older-requested'; readonly cursor: string }
  | { readonly kind: 'older-listed'; readonly cursor: string; readonly older: AssetVersionList }
  | { readonly kind: 'older-rebound'; readonly cursor: string; readonly assetId: string }
  | { readonly kind: 'older-absent'; readonly cursor: string }
  | {
      readonly kind: 'older-failed';
      readonly cursor: string;
      readonly failure: FileHistoryFailure;
    };

const OLDER_IDLE: OlderVersionsLoad = { kind: 'idle' };
const OLDER_LOADING: OlderVersionsLoad = { kind: 'loading' };

export const FILE_HISTORY_LOADING: FileHistoryState = {
  listing: { kind: 'loading' },
  reader: 0,
  relist: 'none',
  pathAssetId: undefined,
};

function withNewestPage(current: FileHistoryListing, newest: AssetVersionList): AssetVersionList {
  if (current.kind !== 'listed') return newest;
  const fresh = new Set(newest.items.map((entry) => entry.version));
  if (!current.list.items.some((entry) => fresh.has(entry.version))) return newest;
  return {
    assetId: newest.assetId,
    items: [...newest.items, ...current.list.items.filter((entry) => !fresh.has(entry.version))],
    nextCursor: current.list.nextCursor,
  };
}

function withOlderPage(list: AssetVersionList, older: AssetVersionList): AssetVersionList {
  return {
    assetId: list.assetId,
    items: appendedOlderPage(list.items, older.items, (item) => item.version),
    nextCursor: older.nextCursor,
  };
}

function newestListed(state: FileHistoryState, newest: AssetVersionList): FileHistoryState {
  const { listing } = state;
  const list = withNewestPage(listing, newest);
  const older =
    listing.kind === 'listed' && list.nextCursor === listing.list.nextCursor
      ? listing.older
      : OLDER_IDLE;
  return {
    ...state,
    listing: { kind: 'listed', list, refreshFailure: null, older },
    relist: 'none',
  };
}

function newestFailed(state: FileHistoryState, failure: FileHistoryFailure): FileHistoryState {
  const { listing } = state;
  return {
    ...state,
    listing:
      listing.kind === 'listed'
        ? { ...listing, refreshFailure: failure }
        : { kind: 'failed', failure },
    relist: state.relist === 'asked' ? 'retrying' : state.relist,
  };
}

function endsAt(state: FileHistoryState, cursor: string): boolean {
  return state.listing.kind === 'listed' && state.listing.list.nextCursor === cursor;
}

function withOlder(state: FileHistoryState, older: OlderVersionsLoad): FileHistoryState {
  return state.listing.kind === 'listed'
    ? { ...state, listing: { ...state.listing, older } }
    : state;
}

export function transitionFileHistory(
  state: FileHistoryState,
  event: FileHistoryEvent,
): FileHistoryState {
  switch (event.kind) {
    case 'reader-restarted':
      return { ...state, reader: state.reader + 1 };
    case 'relist-requested':
      return { ...state, reader: state.reader + 1, relist: 'asked' };
    case 'binding-observed':
      if (event.reader !== state.reader) return state;
      return {
        ...state,
        pathAssetId: event.assetId,
        listing:
          state.listing.kind === 'listed' && state.listing.list.assetId !== event.assetId
            ? { kind: 'loading' }
            : state.listing,
      };
    case 'newest-listed':
      return event.reader === state.reader ? newestListed(state, event.newest) : state;
    case 'newest-absent':
      return event.reader === state.reader
        ? {
            ...state,
            listing: { kind: 'failed', failure: 'unavailable' },
            relist: 'none',
            pathAssetId: null,
          }
        : state;
    case 'newest-failed':
      return event.reader === state.reader ? newestFailed(state, event.failure) : state;
    case 'older-requested': {
      const { listing } = state;
      return listing.kind === 'listed' &&
        listing.list.nextCursor === event.cursor &&
        listing.older.kind !== 'loading'
        ? withOlder(state, OLDER_LOADING)
        : state;
    }
    case 'older-listed': {
      const { listing } = state;
      return listing.kind === 'listed' && listing.list.nextCursor === event.cursor
        ? {
            ...state,
            listing: {
              ...listing,
              list: withOlderPage(listing.list, event.older),
              older: OLDER_IDLE,
            },
          }
        : state;
    }
    case 'older-rebound':
      return endsAt(state, event.cursor)
        ? {
            ...state,
            listing: { kind: 'loading' },
            reader: state.reader + 1,
            pathAssetId: event.assetId,
          }
        : state;
    case 'older-absent':
      return endsAt(state, event.cursor)
        ? {
            ...state,
            listing: { kind: 'failed', failure: 'unavailable' },
            reader: state.reader + 1,
            relist: 'none',
            pathAssetId: null,
          }
        : state;
    case 'older-failed':
      return endsAt(state, event.cursor)
        ? withOlder(state, { kind: 'failed', failure: event.failure })
        : state;
  }
}

export function fileHistoryFailure(state: FileHistoryState): FileHistoryFailure | null {
  switch (state.listing.kind) {
    case 'loading':
      return null;
    case 'failed':
      return state.listing.failure;
    case 'listed':
      return state.listing.refreshFailure;
  }
}

export function relistPending(state: FileHistoryState): boolean {
  return state.relist !== 'none';
}

export function relistAnswered(state: FileHistoryState): boolean {
  return state.relist !== 'asked';
}
