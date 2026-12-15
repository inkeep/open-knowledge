import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { endAccountSession } from '@/lib/data/resource';
import type { CommentsResult } from './v1-client';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads:
    vi.fn<
      (
        request: { docId?: string },
        options?: { readonly signal?: AbortSignal },
      ) => Promise<CommentsResult<readonly CommentThread[]>>
    >(),
}));

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads,
}));

import {
  documentThread,
  leaveCloudPlaces,
  newCloudPlace,
  openCloudPlace,
  openPlaceCacheScope,
  pageCloudServer,
} from './cached-comments.test-helper';
import { readCachedCommentThreadList } from './comment-thread-list-cache';
import { useCommentThreads } from './v1-store';

const CHANNEL = 'ok-comment-thread-lists';

function Pane({ docId }: { readonly docId: string }) {
  const snapshot = useCommentThreads(docId);
  return <output aria-label="comments" data-status={snapshot.status} />;
}

function nextMessage(channel: BroadcastChannel): Promise<unknown> {
  return new Promise((resolve) => {
    channel.onmessage = (event: MessageEvent<unknown>) => resolve(event.data);
  });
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
  listCommentThreads.mockReset();
  leaveCloudPlaces();
  localStorage.clear();
});

test("another tab's removal, announced before this page has cached anything, stops a read already out from caching", async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValue(read.promise);
  render(<Pane docId={place.docId} />);
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(1));
  const scope = openPlaceCacheScope();
  const anotherTab = new BroadcastChannel(CHANNEL);
  const witness = new BroadcastChannel(CHANNEL);
  const delivered = nextMessage(witness);

  anotherTab.postMessage({
    kind: 'forgotten',
    server: scope.backendId,
    accountId: place.accountId,
  });
  await delivered;
  anotherTab.close();
  witness.close();
  await act(async () =>
    read.resolve({ ok: true, value: [documentThread(place.docId, 'answered-after-sign-out')] }),
  );
  await waitFor(() =>
    expect(screen.getByRole('status', { name: 'comments' }).dataset.status).toBe('ready'),
  );

  expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
});

test("another tab's removal of every account's lists stops a read already out from caching", async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValue(read.promise);
  render(<Pane docId={place.docId} />);
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(1));
  const scope = openPlaceCacheScope();
  const anotherTab = new BroadcastChannel(CHANNEL);
  const witness = new BroadcastChannel(CHANNEL);
  const delivered = nextMessage(witness);

  anotherTab.postMessage({ kind: 'forgotten-every' });
  await delivered;
  anotherTab.close();
  witness.close();
  await act(async () =>
    read.resolve({ ok: true, value: [documentThread(place.docId, 'answered-after-sign-out')] }),
  );
  await waitFor(() =>
    expect(screen.getByRole('status', { name: 'comments' }).dataset.status).toBe('ready'),
  );

  expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
});

test('an account session that ends in this tab announces the removal to other tabs', async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  const scope = openPlaceCacheScope();
  const otherTab = new BroadcastChannel(CHANNEL);
  const announced = nextMessage(otherTab);

  await endAccountSession();

  expect(await announced).toEqual({
    kind: 'forgotten',
    server: scope.backendId,
    accountId: place.accountId,
  });
  otherTab.close();
});
