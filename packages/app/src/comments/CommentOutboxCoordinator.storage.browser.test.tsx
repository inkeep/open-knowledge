import { refreshedOutboxPosts } from './comment-outbox-refresh.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: 'me', branch: 'main' },
  apply: vi.fn(),
}));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./v1-client', () => ({
  applyCommentOperation: fixture.apply,
  readCommentThreadMessages: vi.fn(),
}));
vi.mock('./v1-store', () => ({
  showPostedCommentThread: vi.fn(),
  forgetPostedCommentThread: vi.fn(),
  currentCommentsScope: (docId: string | null) => ({ workspaceId: null, docId }),
  getLoadedCommentsScopes: (workspaceId: string | null) => [{ workspaceId, docId: 'doc' }],
  subscribeToLoadedCommentsScopes: () => () => {},
  refreshCommentThreads: () => refreshedOutboxPosts(fixture.scope),
}));
vi.mock('./v1-lifecycle', () => ({
  attachPendingCommentAnchor: vi.fn(),
  releasePendingCommentAnchor: vi.fn(),
}));

import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';

drainIndexedDbAfterEachTest();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fixture.apply.mockReset();
});

async function queueReply() {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID(),
    principalId: 'me',
    branch: 'main',
  };
  const session = await openCommentDraftSession(fixture.scope);
  const draft = await saveCommentDraft(
    session,
    {
      id: 'reply',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: 'kept while storage is down', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'kept while storage is down' },
  });
  return session;
}

test('a storage failure in the real repository is logged once with its stage, retried after a growing delay, and the comment is sent once storage is back', async () => {
  const session = await queueReply();
  const storage = indexedDB;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const timers = vi.spyOn(window, 'setTimeout');
  fixture.apply.mockResolvedValue({
    ok: true,
    value: { state: 'applied', thread: { id: 'thread' } },
  });
  vi.stubGlobal('indexedDB', undefined);

  render(<CommentOutboxCoordinator />);

  await waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      '[comments] queued comments could not be read or saved on this device',
      { stage: 'open', failure: 'unavailable' },
    ),
  );
  await waitFor(() => expect(timers.mock.calls.some(([, delay]) => delay === 1000)).toBe(true));
  expect(fixture.apply).not.toHaveBeenCalled();

  vi.stubGlobal('indexedDB', storage);

  await waitFor(() => expect(fixture.apply).toHaveBeenCalledOnce(), { timeout: 5000 });
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(
    warn.mock.calls.filter(
      ([message]) =>
        message === '[comments] queued comments could not be read or saved on this device',
    ),
  ).toHaveLength(1);
});
