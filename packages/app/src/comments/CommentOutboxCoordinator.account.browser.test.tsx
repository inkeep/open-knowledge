import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { refreshedOutboxPosts } from './comment-outbox-refresh.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: '', branch: 'main' },
  refresh: vi.fn(() => refreshedOutboxPosts(fixture.scope)),
}));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./v1-store', () => ({
  showPostedCommentThread: vi.fn(),
  forgetPostedCommentThread: vi.fn(),
  currentCommentsScope: (docId: string | null) => ({ workspaceId: null, docId }),
  getLoadedCommentsScopes: (workspaceId: string | null) => [{ workspaceId, docId: 'doc' }],
  subscribeToLoadedCommentsScopes: () => () => {},
  refreshCommentThreads: fixture.refresh,
}));
vi.mock('./v1-lifecycle', () => ({
  attachPendingCommentAnchor: vi.fn(),
  releasePendingCommentAnchor: vi.fn(),
}));

import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainAccountChangePending,
  getBrainSessionRevision,
  reportBrainAccountChanged,
  reportBrainSessionRestored,
} from '@/lib/brain-session-ended';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import {
  type CommentDraftSession,
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';

drainIndexedDbAfterEachTest();

import { setCommentsAvailable } from './provider';

const BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const REPLY_PATH = `/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/comments/thread/messages`;
const EXPECTED_PRINCIPAL = 'openknowledge-expected-principal-id';
const testerLocation = `${location.pathname}${location.search}${location.hash}`;

const server = {
  cookiePrincipal: 'account-a',
  operations: [] as Array<string | null>,
  beforeAnswer: (): void => {},
};

function applied(threadId: string) {
  return {
    brainId: BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    id: 'message',
    threadId,
    createdBy: { userId: server.cookiePrincipal, name: '', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body: 'queued',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
  };
}

async function answerLikeTheBrainWorker(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  if (new URL(request.url).pathname !== REPLY_PATH) return Response.json({});
  const expected = request.headers.get(EXPECTED_PRINCIPAL);
  server.operations.push(expected);
  server.beforeAnswer();
  if (expected !== null && expected !== server.cookiePrincipal) {
    return Response.json(
      {
        defined: false,
        code: 'CONFLICT',
        message: 'This request was made for a different account.',
        data: { reason: 'principal_mismatch' },
      },
      {
        status: 409,
        headers: { 'cache-control': 'no-store', 'openknowledge-auth-error': 'principal_mismatch' },
      },
    );
  }
  return Response.json(applied('thread'));
}

async function openAccountASession(): Promise<CommentDraftSession> {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID(),
    principalId: 'account-a',
    branch: 'main',
  };
  return openCommentDraftSession(fixture.scope);
}

async function queueReplyIn(session: CommentDraftSession, id: string): Promise<string> {
  const draft = await saveCommentDraft(
    session,
    {
      id,
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: `queued ${id}`, mentions: [] },
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(session, id, draft.record.revision, {
    kind: 'reply',
    operationId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: `queued ${id}` },
  });
  return operationId;
}

async function queueReply(): Promise<CommentDraftSession> {
  const session = await openAccountASession();
  await queueReplyIn(session, 'reply');
  return session;
}

async function focusAndSettle(): Promise<void> {
  const online = vi.spyOn(navigator, 'onLine', 'get');
  try {
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(online).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 250));
  } finally {
    online.mockRestore();
  }
}

beforeAll(() => {
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  vi.stubGlobal('fetch', vi.fn(answerLikeTheBrainWorker));
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'account-a',
    display_name: 'A',
    display_email: '',
    source: 'synthesized',
    createdAt: '2026-09-21T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  installClientFetchWrapper({
    onBrainAccountChanged: reportBrainAccountChanged,
    onBrainAuthorized: reportBrainSessionRestored,
    getBrainSessionRevision,
  });
  setCommentsAvailable(true);
});

afterEach(() => {
  cleanup();
  server.operations = [];
  server.cookiePrincipal = 'account-a';
  server.beforeAnswer = () => {};
  reportBrainSessionRestored();
});

afterAll(() => {
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  window.history.replaceState(null, '', testerLocation);
});

test('sends nothing while the account question is open, even when the window regains focus', async () => {
  reportBrainAccountChanged();
  const session = await queueReply();

  render(<CommentOutboxCoordinator />);
  await focusAndSettle();
  await focusAndSettle();

  expect(server.operations).toEqual([]);
  expect((await listCommentOutbox(session))[0]?.status).toBe('queued');

  reportBrainSessionRestored();

  await waitFor(() => expect(server.operations).toEqual(['account-a']));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
});

test('holds a comment the Worker refuses with 409 principal_mismatch, because its cookie belongs to another account than the expected principal, until the account question is resolved', async () => {
  server.cookiePrincipal = 'account-b';
  const session = await queueReply();

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect((await listCommentOutbox(session))[0]).toMatchObject({
      status: 'blocked',
      lastStatus: 409,
    }),
  );
  expect(brainAccountChangePending()).toBe(true);
  await focusAndSettle();
  expect(server.operations).toEqual(['account-a']);
  expect((await listCommentOutbox(session))[0]?.status).toBe('blocked');

  server.cookiePrincipal = 'account-a';
  reportBrainSessionRestored();

  await waitFor(() => expect(server.operations).toEqual(['account-a', 'account-a']));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
});

test('checks the account question before each queued comment, so a batch stops sending once another request reports an account change', async () => {
  const session = await openAccountASession();
  const first = await queueReplyIn(session, 'first');
  const second = await queueReplyIn(session, 'second');
  server.beforeAnswer = () => {
    server.beforeAnswer = () => {};
    reportBrainAccountChanged();
  };

  render(<CommentOutboxCoordinator />);

  await waitFor(() => expect(server.operations).toEqual(['account-a']));
  await waitFor(async () => {
    const records = await listCommentOutbox(session);
    expect(records.filter((record) => record.status === 'queued')).toHaveLength(1);
    expect(records.filter((record) => record.status === 'confirmed')).toHaveLength(1);
  });
  await focusAndSettle();
  expect(server.operations).toEqual(['account-a']);
  const held = (await listCommentOutbox(session)).find((record) => record.status === 'queued');
  expect(held).toMatchObject({ status: 'queued', attempts: 0 });
  expect([first, second]).toContain(held?.operation.operationId);

  reportBrainSessionRestored();

  await waitFor(() => expect(server.operations).toEqual(['account-a', 'account-a']));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
});
