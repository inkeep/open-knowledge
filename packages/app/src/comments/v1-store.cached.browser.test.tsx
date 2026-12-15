import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { endAccountSession } from '@/lib/data/resource';
import { notePageAccountChanged } from '@/lib/page-account';
import { cloudAccountRef } from '@/lib/storage-scope';
import type { CommentsResult } from './v1-client';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads:
    vi.fn<
      (
        request: { documentId?: string },
        options?: { readonly signal?: AbortSignal },
      ) => Promise<CommentsResult<readonly CommentThread[]>>
    >(),
}));

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads,
}));

import {
  type CloudPlace,
  documentThread,
  leaveCloudPlaces,
  newCloudPlace,
  openCloudPlace,
  openPlaceCacheScope,
  pageCloudServer,
} from './cached-comments.test-helper';
import { purgeSignedOutCommentDrafts } from './comment-draft-sign-out';
import {
  __testStoredThreadListEntry,
  CACHED_THREAD_LIST_MAX_AGE_MS,
  CACHED_THREAD_LIST_REMOVAL_WAIT_MS,
  CACHED_THREAD_LISTS_PER_ACCOUNT,
  CachedCommentListRemovalStalled,
  forgetCachedCommentThreadLists,
  readCachedCommentThreadList,
  writeCachedCommentThreadList,
} from './comment-thread-list-cache';
import { commentsPanelStateLabel, deriveCommentsListReadiness } from './machines/panel-readiness';
import { showPostedCommentThread, useCommentThreads } from './v1-store';

type ListAnswer = CommentsResult<readonly CommentThread[]>;

function listed(place: CloudPlace, ...threadIds: string[]): ListAnswer {
  return { ok: true, value: threadIds.map((threadId) => documentThread(place.docId, threadId)) };
}

function Pane({ docId }: { readonly docId: string }) {
  const snapshot = useCommentThreads(docId);
  const readiness = deriveCommentsListReadiness({
    cloud: true,
    status: snapshot.status,
    failure: snapshot.failure?.reason ?? null,
  });
  return (
    <output
      aria-label="comments"
      data-comments-state={commentsPanelStateLabel(readiness)}
      data-refreshing={String(snapshot.refreshing)}
    >
      {snapshot.threads.map((each) => each.id).join(',')}
    </output>
  );
}

function pane(): HTMLElement {
  return screen.getByRole('status', { name: 'comments' });
}

async function visitAndCache(place: CloudPlace, answer: ListAnswer): Promise<void> {
  openCloudPlace(place);
  listCommentThreads.mockResolvedValue(answer);
  render(<Pane docId={place.docId} />);
  await waitFor(() => expect(pane().dataset.commentsState).toBe('ready'));
  const scope = openPlaceCacheScope();
  await vi.waitFor(async () =>
    expect(await readCachedCommentThreadList(scope, place.docId)).toEqual(
      answer.ok && answer.value.length > 0 ? answer.value : null,
    ),
  );
  cleanup();
}

async function reloadWithReadHeld(place: CloudPlace) {
  openCloudPlace(place);
  const read = Promise.withResolvers<ListAnswer>();
  listCommentThreads.mockReturnValue(read.promise);
  render(<Pane docId={place.docId} />);
  await waitFor(() =>
    expect(listCommentThreads).toHaveBeenCalledWith({ documentId: place.docId }, expect.anything()),
  );
  return read;
}

async function cacheAnswered(place: CloudPlace): Promise<void> {
  await readCachedCommentThreadList(openPlaceCacheScope(), place.docId);
  await act(async () => {});
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
      holdsAccountSettings: () => false,
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  listCommentThreads.mockReset();
  leaveCloudPlaces();
  localStorage.clear();
});

describe('comments cached on this device', () => {
  test('a reload shows the last list at once, marked as cached and refreshing, until the first read replaces it', async () => {
    const place = newCloudPlace();
    await visitAndCache(place, {
      ok: true,
      value: [
        documentThread(place.docId, 'kept', 'Is this still true?'),
        documentThread(place.docId, 'deleted-elsewhere'),
      ],
    });

    const stored = (await __testStoredThreadListEntry(openPlaceCacheScope(), place.docId)) as {
      threads: {
        id?: string;
        threadId?: string;
        messages: { id?: string; messageId?: string }[];
      }[];
    };
    expect(stored.threads[0]).not.toHaveProperty('id');
    expect(stored.threads[0]?.threadId).toBe('kept');
    expect(stored.threads[0]?.messages[0]).not.toHaveProperty('id');
    expect(stored.threads[0]?.messages[0]?.messageId).toBe('kept-first');
    const restored = await readCachedCommentThreadList(openPlaceCacheScope(), place.docId);
    expect(restored?.[0]?.id).toBe('kept');
    expect(restored?.[0]?.messages[0]?.id).toBe('kept-first');

    const read = await reloadWithReadHeld(place);

    await waitFor(() => expect(pane().textContent).toBe('kept,deleted-elsewhere'));
    expect(pane().dataset.commentsState).toBe('cached:threads');
    expect(pane().dataset.refreshing).toBe('true');

    await act(async () => read.resolve(listed(place, 'kept', 'added-elsewhere')));

    await waitFor(() => expect(pane().dataset.commentsState).toBe('ready'));
    expect(pane().textContent).toBe('kept,added-elsewhere');
    expect(pane().dataset.refreshing).toBe('false');
  });

  test('a first read that answers before the cache is the list shown', async () => {
    const place = newCloudPlace();
    await visitAndCache(place, listed(place, 'cached'));
    openCloudPlace(place);
    listCommentThreads.mockResolvedValue(listed(place, 'from-the-server'));

    render(<Pane docId={place.docId} />);
    await cacheAnswered(place);

    expect(pane().dataset.commentsState).toBe('ready');
    expect(pane().textContent).toBe('from-the-server');
  });

  test('a first read that fails shows the failure instead of the cached threads', async () => {
    const place = newCloudPlace();
    await visitAndCache(place, listed(place, 'cached'));
    const read = await reloadWithReadHeld(place);
    await waitFor(() => expect(pane().dataset.commentsState).toBe('cached:threads'));

    await act(async () =>
      read.resolve({ ok: false, reason: 'unreachable', status: null, source: 'network' }),
    );

    await waitFor(() => expect(pane().dataset.commentsState).toBe('failed:threads'));
    expect(pane().textContent).toBe('');
  });

  test('a comment posted while cached threads show stays shown until a read lists it', async () => {
    const place = newCloudPlace();
    await visitAndCache(place, listed(place, 'cached'));
    const read = await reloadWithReadHeld(place);
    await waitFor(() => expect(pane().dataset.commentsState).toBe('cached:threads'));

    act(() => showPostedCommentThread(documentThread(place.docId, 'just-posted')));
    expect(pane().textContent).toBe('cached,just-posted');

    await act(async () => read.resolve(listed(place, 'cached')));
    await waitFor(() => expect(pane().dataset.commentsState).toBe('ready'));
    expect(pane().textContent).toBe('cached,just-posted');
  });

  test.each([
    [
      'another account on the same brain',
      (place: CloudPlace) => ({ ...place, accountId: `${place.accountId}2` }),
    ],
    [
      'another brain of the same account',
      (place: CloudPlace) => ({ ...place, brainId: crypto.randomUUID() }),
    ],
  ])("%s sees none of an account's cached comments", async (_name, elsewhere) => {
    const place = newCloudPlace();
    await visitAndCache(place, listed(place, 'private-to-the-first-place'));
    const other = elsewhere(place);

    const read = await reloadWithReadHeld(other);
    await cacheAnswered(other);

    expect(pane().dataset.commentsState).toBe('waiting:threads');
    expect(pane().textContent).toBe('');
    read.resolve(listed(other));
  });

  test('a stored list that fails its schema is dropped and never shown', async () => {
    const place = newCloudPlace();
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    const fromAnOlderBuild = {
      id: 'from-an-older-build',
      docId: place.docId,
      target: { kind: 'document' },
    };
    await writeCachedCommentThreadList(scope, place.docId, [
      fromAnOlderBuild as unknown as CommentThread,
    ]);
    expect(await __testStoredThreadListEntry(scope, place.docId)).toMatchObject({
      threads: [{ threadId: 'from-an-older-build' }],
    });

    await reloadWithReadHeld(place);
    await cacheAnswered(place);

    expect(pane().dataset.commentsState).toBe('waiting:threads');
    expect(pane().textContent).toBe('');
    expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
    expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
  });

  test.each([
    [
      'signing out or switching accounts',
      (place: CloudPlace) => purgeSignedOutCommentDrafts(place.accountId),
    ],
    ['ending the account session', () => endAccountSession()],
  ])('%s removes the account’s cached lists from this device', async (_name, forget) => {
    const place = newCloudPlace();
    await visitAndCache(place, listed(place, 'cached'));
    openCloudPlace(place);
    const scope = openPlaceCacheScope();

    await forget(place);

    expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
  });

  test('signing out removes the account’s cached lists even when local storage refuses the retry marker', async () => {
    const place = newCloudPlace();
    await visitAndCache(place, listed(place, 'cached'));
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('the quota is full', 'QuotaExceededError');
    });

    await purgeSignedOutCommentDrafts(place.accountId);
    vi.mocked(Storage.prototype.setItem).mockRestore();

    expect(warn).toHaveBeenCalledWith(
      '[comments] cached comment list removal is not armed to finish later',
      { reason: 'storage-refused' },
    );
    expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
  });

  test.each([
    ['before', 'a', 'b'],
    ['after', 'b', 'a'],
  ])(
    'a list of an account no longer signed in, whose key sorts %s the opening account’s, is removed the next time another account opens the cache',
    async (_order, leftTail, openingTail) => {
      const place = newCloudPlace();
      const left = { ...place, accountId: `${place.accountId}${leftTail}` };
      await visitAndCache(left, listed(left, 'left-by-a-signed-out-account'));
      openCloudPlace(left);
      const scope = openPlaceCacheScope();

      openCloudPlace({ ...place, accountId: `${place.accountId}${openingTail}` });
      await readCachedCommentThreadList(openPlaceCacheScope(), 'any-document');

      expect(await readCachedCommentThreadList(scope, left.docId)).toBeNull();
    },
  );

  test('a session that ends with no account known removes every cached list', async () => {
    const place = newCloudPlace();
    await visitAndCache(place, listed(place, 'left-with-no-account-signed-in'));
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    leaveCloudPlaces();

    await endAccountSession();

    expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
  });
});

test('a removal cut off during sign-out finishes on the next open, and nothing is restored before it does', async () => {
  const place = newCloudPlace();
  await visitAndCache(place, listed(place, 'from-before-sign-out'));
  openCloudPlace(place);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const open = indexedDB.open.bind(indexedDB);
  const cutOff = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    if (name.includes('ok-comment-thread-lists'))
      throw new DOMException('the page navigated away', 'AbortError');
    return open(name, version);
  });

  await purgeSignedOutCommentDrafts(place.accountId);
  cutOff.mockRestore();

  expect(warn).toHaveBeenCalledWith(
    '[account-menu] cached comment list cleanup failed',
    expect.any(DOMException),
  );
  const read = await reloadWithReadHeld(place);
  await cacheAnswered(place);
  expect(pane().dataset.commentsState).toBe('waiting:threads');
  expect(pane().textContent).toBe('');
  const scope = openPlaceCacheScope();
  await writeCachedCommentThreadList(scope, 'after-signing-in-again', [
    documentThread(place.docId, 'new'),
  ]);
  expect(await readCachedCommentThreadList(scope, 'after-signing-in-again')).toHaveLength(1);
  expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
  read.resolve(listed(place));
});

test('a removal that never finishes holds sign-out for one wait, however many cleanup steps ask for it', async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const open = indexedDB.open.bind(indexedDB);
  vi.spyOn(indexedDB, 'open').mockImplementation((name, version) =>
    name.includes('ok-comment-thread-lists') ? ({} as IDBOpenDBRequest) : open(name, version),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const outcomes: unknown[] = [];
  const askToRemove = () =>
    void forgetCachedCommentThreadLists(cloudAccountRef(place.accountId)).then(
      () => outcomes.push('removed'),
      (error: unknown) => outcomes.push(error),
    );

  askToRemove();
  await vi.advanceTimersByTimeAsync(CACHED_THREAD_LIST_REMOVAL_WAIT_MS);
  expect(outcomes).toEqual([expect.any(CachedCommentListRemovalStalled)]);

  askToRemove();
  await vi.advanceTimersByTimeAsync(0);
  expect(outcomes).toEqual([
    expect.any(CachedCommentListRemovalStalled),
    expect.any(CachedCommentListRemovalStalled),
  ]);
});

test('a read refused as forbidden removes its list from this device', async () => {
  const place = newCloudPlace();
  await visitAndCache(place, listed(place, 'from-a-brain-no-longer-readable'));
  const read = await reloadWithReadHeld(place);
  await waitFor(() => expect(pane().dataset.commentsState).toBe('cached:threads'));

  await act(async () =>
    read.resolve({ ok: false, reason: 'forbidden', status: 403, source: 'api' }),
  );

  await waitFor(() => expect(pane().dataset.commentsState).toBe('refused:forbidden'));
  expect(pane().textContent).toBe('');
  const scope = openPlaceCacheScope();
  await vi.waitFor(async () =>
    expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull(),
  );
});

test('a removal that lands while the cached list is still being read keeps it from being restored', async () => {
  const place = newCloudPlace();
  await visitAndCache(place, listed(place, 'removed-during-the-restore'));
  openCloudPlace(place);
  listCommentThreads.mockReturnValue(Promise.withResolvers<ListAnswer>().promise);

  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('the quota is full', 'QuotaExceededError');
  });

  render(<Pane docId={place.docId} />);
  const removal = purgeSignedOutCommentDrafts(place.accountId);
  await cacheAnswered(place);
  await removal;

  expect(pane().dataset.commentsState).toBe('waiting:threads');
  expect(pane().textContent).toBe('');
});

test('a read that answers after its account signed out of this page is not cached', async () => {
  const place = newCloudPlace();
  const read = await reloadWithReadHeld(place);
  const scope = openPlaceCacheScope();

  await purgeSignedOutCommentDrafts(place.accountId);
  await act(async () => read.resolve(listed(place, 'answered-after-sign-out')));
  await waitFor(() => expect(pane().dataset.commentsState).toBe('ready'));

  expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
});

test('a read that answers after this page noticed another account is not cached', async () => {
  const place = newCloudPlace();
  const read = await reloadWithReadHeld(place);
  const scope = openPlaceCacheScope();

  notePageAccountChanged();
  await act(async () => read.resolve(listed(place, 'answered-for-another-account')));
  await waitFor(() => expect(pane().dataset.commentsState).toBe('ready'));

  expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
});

describe('the cached lists kept on this device', () => {
  test('are kept for a bounded age', async () => {
    const place = newCloudPlace();
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    await writeCachedCommentThreadList(scope, 'aging', [
      documentThread(place.docId, 'aging-thread'),
    ]);

    vi.setSystemTime(1_800_000_000_000 + CACHED_THREAD_LIST_MAX_AGE_MS);
    expect(await readCachedCommentThreadList(scope, 'aging')).toHaveLength(1);
    vi.setSystemTime(1_800_000_000_000 + CACHED_THREAD_LIST_MAX_AGE_MS + 1);
    expect(await readCachedCommentThreadList(scope, 'aging')).toBeNull();
  });

  test('are removed once expired, whichever list is read next', async () => {
    const place = newCloudPlace();
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    await writeCachedCommentThreadList(scope, 'left-behind', [
      documentThread(place.docId, 'left-behind-thread'),
    ]);

    vi.setSystemTime(1_800_000_000_000 + CACHED_THREAD_LIST_MAX_AGE_MS + 1);
    await readCachedCommentThreadList(scope, 'any-document');
    vi.setSystemTime(1_800_000_000_001);

    expect(await readCachedCommentThreadList(scope, 'left-behind')).toBeNull();
  });

  test('are bounded in number per account, dropping the least recently saved', async () => {
    const place = newCloudPlace();
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    vi.useFakeTimers({ toFake: ['Date'] });
    const docIds = Array.from(
      { length: CACHED_THREAD_LISTS_PER_ACCOUNT + 1 },
      (_, index) => `doc-${index}`,
    );
    for (const [index, docId] of docIds.entries()) {
      vi.setSystemTime(1_800_000_000_000 + index);
      await writeCachedCommentThreadList(scope, docId, [
        documentThread(place.docId, `thread-${index}`),
      ]);
    }

    expect(await readCachedCommentThreadList(scope, 'doc-0')).toBeNull();
    expect(await readCachedCommentThreadList(scope, 'doc-1')).toHaveLength(1);
    expect(
      await readCachedCommentThreadList(scope, `doc-${CACHED_THREAD_LISTS_PER_ACCOUNT}`),
    ).toHaveLength(1);
  });

  test('an empty list replaces the stored one, so a reload waits for the read', async () => {
    const place = newCloudPlace();
    await visitAndCache(place, listed(place, 'deleted-later'));
    await visitAndCache(place, listed(place));

    expect(await readCachedCommentThreadList(openPlaceCacheScope(), place.docId)).toBeNull();
  });
});
