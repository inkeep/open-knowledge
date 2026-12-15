import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { describe, expect, test } from 'vitest';
import type { AssetVersionList } from '@/lib/asset-versions-client';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import {
  FILE_HISTORY_LOADING,
  type FileHistoryEvent,
  type FileHistoryState,
  fileHistoryFailure,
  relistAnswered,
  relistPending,
  transitionFileHistory,
} from './file-history-state';

const ASSET_ID = 'ast_0rdx7v8s0p9c5w2m4k6j8h1g3f';

function version(id: string): AssetVersion {
  return {
    brainId: FIXTURE_BRAIN_ID,
    assetId: ASSET_ID,
    version: id,
    name: 'archive.zip',
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'application/zip',
    assetClass: 'zip',
    source: 'upload',
    createdAt: '2026-11-17T12:00:00.000Z',
    current: false,
    restoredFrom: null,
  };
}

function page(ids: readonly string[], nextCursor: string | null = null): AssetVersionList {
  return { assetId: ASSET_ID, items: ids.map(version), nextCursor };
}

function run(...events: FileHistoryEvent[]): FileHistoryState {
  return events.reduce(transitionFileHistory, FILE_HISTORY_LOADING);
}

function listedIds(state: FileHistoryState): string[] {
  if (state.listing.kind !== 'listed')
    throw new Error(`expected a list, got ${state.listing.kind}`);
  return state.listing.list.items.map((entry) => entry.version);
}

function olderOf(state: FileHistoryState) {
  if (state.listing.kind !== 'listed') throw new Error('expected a list');
  return state.listing.older;
}

const firstPage = {
  kind: 'newest-listed',
  reader: 0,
  newest: page(['v4', 'v3'], 'before-v3'),
} as const;
const listFailed = { kind: 'newest-failed', reader: 0, failure: 'unavailable' } as const;
const askOlder = { kind: 'older-requested', cursor: 'before-v3' } as const;

describe('reading the newest page', () => {
  test('starts loading with the first reader and nothing to confirm', () => {
    expect(FILE_HISTORY_LOADING).toEqual({
      listing: { kind: 'loading' },
      reader: 0,
      relist: 'none',
    });
    expect(fileHistoryFailure(FILE_HISTORY_LOADING)).toBeNull();
  });

  test('the first page lists the versions with nothing older loading', () => {
    expect(run(firstPage).listing).toEqual({
      kind: 'listed',
      list: page(['v4', 'v3'], 'before-v3'),
      refreshFailure: null,
      older: { kind: 'idle' },
    });
  });

  test('a first read that fails is a failed history, and a later page lists it', () => {
    const failed = run(listFailed);
    expect(failed.listing).toEqual({ kind: 'failed', failure: 'unavailable' });
    expect(fileHistoryFailure(failed)).toBe('unavailable');
    expect(listedIds(transitionFileHistory(failed, firstPage))).toEqual(['v4', 'v3']);
  });

  test('a refresh that fails keeps the list and names the failure until a refresh succeeds', () => {
    const refreshFailed = run(firstPage, { ...listFailed, failure: 'offline' });
    expect(listedIds(refreshFailed)).toEqual(['v4', 'v3']);
    expect(fileHistoryFailure(refreshFailed)).toBe('offline');
    expect(fileHistoryFailure(transitionFileHistory(refreshFailed, firstPage))).toBeNull();
  });

  test('a newest page that overlaps the list adds the new versions above and keeps the cursor', () => {
    const state = run(firstPage, askOlder, {
      kind: 'newest-listed',
      reader: 0,
      newest: page(['v5', 'v4'], 'before-v4'),
    });
    expect(listedIds(state)).toEqual(['v5', 'v4', 'v3']);
    if (state.listing.kind !== 'listed') throw new Error('expected a list');
    expect(state.listing.list.nextCursor).toBe('before-v3');
    expect(olderOf(state)).toEqual({ kind: 'loading' });
  });

  test('a newest page that shares no version replaces the list and forgets any older load', () => {
    const replacing = {
      kind: 'newest-listed',
      reader: 0,
      newest: page(['v9', 'v8'], 'before-v8'),
    } as const;
    const whileLoading = run(firstPage, askOlder, replacing);
    expect(listedIds(whileLoading)).toEqual(['v9', 'v8']);
    expect(olderOf(whileLoading)).toEqual({ kind: 'idle' });
    const afterFailure = run(
      firstPage,
      askOlder,
      { kind: 'older-failed', cursor: 'before-v3', failure: 'unavailable' },
      replacing,
    );
    expect(olderOf(afterFailure)).toEqual({ kind: 'idle' });
  });

  test('a newest page of the file now at the path lists that file, so its older pages and restores reach it', () => {
    const replacedFile = 'ast_7c4g9q2w5e8r1t3y6u0i2o4p6a';
    const state = run(firstPage, {
      kind: 'newest-listed',
      reader: 0,
      newest: { ...page(['w2', 'w1'], 'before-w1'), assetId: replacedFile },
    });
    expect(listedIds(state)).toEqual(['w2', 'w1']);
    if (state.listing.kind !== 'listed') throw new Error('expected a list');
    expect(state.listing.list.assetId).toBe(replacedFile);
    const older = transitionFileHistory(state, {
      kind: 'older-listed',
      cursor: 'before-w1',
      older: { ...page(['w0']), assetId: replacedFile },
    });
    if (older.listing.kind !== 'listed') throw new Error('expected a list');
    expect(older.listing.list).toEqual({
      ...page(['w2', 'w1', 'w0']),
      assetId: replacedFile,
    });
  });

  test('an answer from a reader that has been replaced changes nothing', () => {
    const restarted = run(firstPage, { kind: 'reader-restarted' });
    expect(restarted.reader).toBe(1);
    expect(
      transitionFileHistory(restarted, { kind: 'newest-listed', reader: 0, newest: page(['v1']) }),
    ).toBe(restarted);
    expect(transitionFileHistory(restarted, listFailed)).toBe(restarted);
  });
});

describe('the list read again after a restore', () => {
  const asked = run(firstPage, { kind: 'relist-requested' });

  test('asking starts a new reader and keeps the list until it answers', () => {
    expect(asked.reader).toBe(1);
    expect(asked.relist).toBe('asked');
    expect(listedIds(asked)).toEqual(['v4', 'v3']);
    expect({ pending: relistPending(asked), answered: relistAnswered(asked) }).toEqual({
      pending: true,
      answered: false,
    });
  });

  test('a page from the new reader confirms it', () => {
    const confirmed = transitionFileHistory(asked, {
      kind: 'newest-listed',
      reader: 1,
      newest: page(['v5', 'v4'], 'before-v4'),
    });
    expect(confirmed.relist).toBe('none');
    expect({ pending: relistPending(confirmed), answered: relistAnswered(confirmed) }).toEqual({
      pending: false,
      answered: true,
    });
  });

  test('a failure from the new reader answers it but leaves it pending until a page lists', () => {
    const retrying = transitionFileHistory(asked, { ...listFailed, reader: 1 });
    expect(retrying.relist).toBe('retrying');
    expect({ pending: relistPending(retrying), answered: relistAnswered(retrying) }).toEqual({
      pending: true,
      answered: true,
    });
    expect(transitionFileHistory(retrying, { ...listFailed, reader: 1 }).relist).toBe('retrying');
    expect(transitionFileHistory(retrying, { ...firstPage, reader: 1 }).relist).toBe('none');
  });

  test('a page from the reader the relist replaced does not confirm it', () => {
    expect(transitionFileHistory(asked, firstPage)).toBe(asked);
  });

  test('a reader restarted while offline still confirms the relist when it lists', () => {
    const restarted = transitionFileHistory(asked, { kind: 'reader-restarted' });
    expect(restarted).toEqual({ ...asked, reader: 2 });
    expect(transitionFileHistory(restarted, { ...firstPage, reader: 2 }).relist).toBe('none');
  });
});

describe('Show older', () => {
  const loading = run(firstPage, askOlder);

  test('asks for the page the list ends at, once', () => {
    expect(olderOf(loading)).toEqual({ kind: 'loading' });
    expect(transitionFileHistory(loading, askOlder)).toBe(loading);
  });

  test('is refused for a cursor the list does not end at, or before anything is listed', () => {
    const listed = run(firstPage);
    expect(transitionFileHistory(listed, { kind: 'older-requested', cursor: 'before-v1' })).toBe(
      listed,
    );
    expect(transitionFileHistory(FILE_HISTORY_LOADING, askOlder)).toBe(FILE_HISTORY_LOADING);
  });

  test('appends the older page once, without repeating versions already listed', () => {
    const appended = transitionFileHistory(loading, {
      kind: 'older-listed',
      cursor: 'before-v3',
      older: page(['v3', 'v2', 'v1']),
    });
    expect(listedIds(appended)).toEqual(['v4', 'v3', 'v2', 'v1']);
    expect(olderOf(appended)).toEqual({ kind: 'idle' });
    if (appended.listing.kind !== 'listed') throw new Error('expected a list');
    expect(appended.listing.list.nextCursor).toBeNull();
  });

  test('a page for a cursor the list no longer ends at is dropped', () => {
    const replaced = transitionFileHistory(loading, {
      kind: 'newest-listed',
      reader: 0,
      newest: page(['v9', 'v8'], 'before-v8'),
    });
    expect(
      transitionFileHistory(replaced, {
        kind: 'older-listed',
        cursor: 'before-v3',
        older: page(['v2', 'v1']),
      }),
    ).toBe(replaced);
    expect(
      transitionFileHistory(replaced, {
        kind: 'older-failed',
        cursor: 'before-v3',
        failure: 'unavailable',
      }),
    ).toBe(replaced);
  });

  test('a late page of the replaced list leaves the new list loading its own older page', () => {
    const loadingNew = transitionFileHistory(
      transitionFileHistory(loading, {
        kind: 'newest-listed',
        reader: 0,
        newest: page(['v9', 'v8'], 'before-v8'),
      }),
      { kind: 'older-requested', cursor: 'before-v8' },
    );
    expect(olderOf(loadingNew)).toEqual({ kind: 'loading' });
    for (const late of [
      { kind: 'older-listed', cursor: 'before-v3', older: page(['v2', 'v1']) },
      { kind: 'older-failed', cursor: 'before-v3', failure: 'unavailable' },
    ] as const)
      expect(transitionFileHistory(loadingNew, late)).toBe(loadingNew);
  });

  test('a failed page says why and can be asked for again', () => {
    const failed = transitionFileHistory(loading, {
      kind: 'older-failed',
      cursor: 'before-v3',
      failure: 'offline',
    });
    expect(olderOf(failed)).toEqual({ kind: 'failed', failure: 'offline' });
    expect(olderOf(transitionFileHistory(failed, askOlder))).toEqual({ kind: 'loading' });
  });

  test('older answers before anything is listed change nothing', () => {
    expect(
      transitionFileHistory(FILE_HISTORY_LOADING, {
        kind: 'older-listed',
        cursor: 'before-v3',
        older: page(['v1']),
      }),
    ).toBe(FILE_HISTORY_LOADING);
  });
});

describe('the path naming no file, or another file', () => {
  const OTHER_FILE = 'ast_7c4g9q2w5e8r1t3y6u0i2o4p6a';

  test('the listed file at the path keeps the list, another file loads its own, and a replaced reader changes nothing', () => {
    const listed = run(firstPage);
    const same = transitionFileHistory(listed, {
      kind: 'binding-observed',
      reader: 0,
      assetId: ASSET_ID,
    });
    expect(same.listing).toBe(listed.listing);
    expect(same.pathAssetId).toBe(ASSET_ID);
    expect(
      transitionFileHistory(listed, { kind: 'binding-observed', reader: 0, assetId: OTHER_FILE }),
    ).toEqual({ ...listed, listing: { kind: 'loading' }, pathAssetId: OTHER_FILE });
    const restarted = transitionFileHistory(listed, { kind: 'reader-restarted' });
    expect(
      transitionFileHistory(restarted, {
        kind: 'binding-observed',
        reader: 0,
        assetId: OTHER_FILE,
      }),
    ).toBe(restarted);
  });

  test('no file at the path answers a pending relist and leaves the history unavailable, and a replaced reader changes nothing', () => {
    const asked = run(firstPage, { kind: 'relist-requested' });
    const absent = transitionFileHistory(asked, { kind: 'newest-absent', reader: 1 });
    expect(absent).toEqual({
      listing: { kind: 'failed', failure: 'unavailable' },
      reader: 1,
      relist: 'none',
      pathAssetId: null,
    });
    expect({ pending: relistPending(absent), answered: relistAnswered(absent) }).toEqual({
      pending: false,
      answered: true,
    });
    expect(transitionFileHistory(asked, { kind: 'newest-absent', reader: 0 })).toBe(asked);
  });

  test('Show older finding another file at the path starts a reader for it, so the replaced reader changes nothing', () => {
    const loading = run(firstPage, askOlder);
    const rebound = transitionFileHistory(loading, {
      kind: 'older-rebound',
      cursor: 'before-v3',
      assetId: OTHER_FILE,
    });
    expect(rebound).toEqual({
      listing: { kind: 'loading' },
      reader: 1,
      relist: 'none',
      pathAssetId: OTHER_FILE,
    });
    expect(transitionFileHistory(rebound, firstPage)).toBe(rebound);
    expect(
      transitionFileHistory(loading, {
        kind: 'older-rebound',
        cursor: 'before-v1',
        assetId: OTHER_FILE,
      }),
    ).toBe(loading);
  });

  test('Show older finding no file at the path answers a pending relist and starts a new reader', () => {
    const asked = transitionFileHistory(run(firstPage, askOlder), { kind: 'relist-requested' });
    const absent = transitionFileHistory(asked, { kind: 'older-absent', cursor: 'before-v3' });
    expect(absent).toEqual({
      listing: { kind: 'failed', failure: 'unavailable' },
      reader: 2,
      relist: 'none',
      pathAssetId: null,
    });
    expect(transitionFileHistory(absent, { ...firstPage, reader: 1 })).toBe(absent);
    expect(transitionFileHistory(asked, { kind: 'older-absent', cursor: 'before-v1' })).toBe(asked);
  });
});
