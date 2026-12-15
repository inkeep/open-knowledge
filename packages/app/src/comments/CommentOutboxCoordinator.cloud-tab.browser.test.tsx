import { refreshedOutboxPosts } from './comment-outbox-refresh.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainScopeFromPath, initializeBrainScope } from '@/lib/brain-scope';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: '', branch: 'main' },
}));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./v1-store', () => ({
  showPostedCommentThread: vi.fn(),
  forgetPostedCommentThread: vi.fn(),
  currentCommentsScope: (docId: string | null) => ({ workspaceId: null, docId }),
  getLoadedCommentsScopes: (workspaceId: string | null) => [{ workspaceId, docId: 'doc' }],
  subscribeToLoadedCommentsScopes: () => () => {},
  refreshCommentThreads: () => refreshedOutboxPosts(fixture.scope),
}));
vi.mock('./v1-lifecycle', () => ({ attachPendingCommentAnchor: () => false }));

import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';

drainIndexedDbAfterEachTest();

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const testerLocation = `${location.pathname}${location.search}${location.hash}`;
const realSetTimeout = globalThis.setTimeout;
const REPLY_PATH = `/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/comments/thread/messages`;

const thread = {
  brainId: BRAIN_ID,
  id: 'thread',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
  target: { kind: 'text' },
  visibility: 'shared',
  createdBy: { userId: 'me', name: '', image: null, email: '' },
  actor: null,
  status: 'open',
  createdAt: new Date(1000).toISOString(),
  updatedAt: null,
  path: null,
  passage: null,
  messages: [
    {
      brainId: BRAIN_ID,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      messageId: 'message',
      threadId: 'thread',
      createdBy: { userId: 'me', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'hello',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
    },
  ],
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

async function withoutMovingTheClock(assertion: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await vi.advanceTimersByTimeAsync(0);
    try {
      await assertion();
      return;
    } catch (error) {
      if (attempt >= 40) throw error;
    }
    await new Promise((resolve) => realSetTimeout(resolve, 100));
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', testerLocation);
  vi.unstubAllGlobals();
});

test('a cloud tab keeps a queued comment until its brain id loads, then posts it there', async () => {
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/notes`);
  initializeBrainScope(brainScopeFromPath(window.location.pathname));
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: `/projects/${BRAIN_ID}`,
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
      value: { body: 'hello', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'hello' },
  });
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      requests.push(path);
      return path === REPLY_PATH
        ? Response.json(thread.messages[0])
        : Response.json(
            { defined: false, code: 'NOT_FOUND', message: 'No such project' },
            { status: 404 },
          );
    }),
  );

  render(<CommentOutboxCoordinator />);
  await withoutMovingTheClock(async () =>
    expect((await listCommentOutbox(session))[0]?.status).toBe('unknown'),
  );
  expect(requests).toEqual([]);
  const focusedAt = Date.now();

  setBrowserBrainId(BRAIN_ID);
  window.dispatchEvent(new Event('focus'));

  await withoutMovingTheClock(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(Date.now()).toBe(focusedAt);
  expect(requests).toEqual([REPLY_PATH]);
});
