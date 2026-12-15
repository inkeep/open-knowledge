import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { refreshedOutboxPosts } from './comment-outbox-refresh.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: '', branch: 'main' },
  apply: vi.fn(),
  read: vi.fn(),
  attachAnchor: vi.fn(),
  refresh: vi.fn(() => refreshedOutboxPosts(fixture.scope)),
  startedChats: [] as { agentId: string; commentThreadId?: string }[],
}));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./v1-client', () => ({
  applyCommentOperation: fixture.apply,
  readCommentThread: fixture.read,
}));
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    listThreads: async () => [],
    refreshThreads: async () => [],
    newChat: { composerHoldsFolder: () => false, startOutsideComposer: () => null },
    createThread: async (params: { agent: { id: string }; commentThreadId?: string }) => {
      fixture.startedChats.push({
        agentId: params.agent.id,
        commentThreadId: params.commentThreadId,
      });
      return { threadId: `chat-${fixture.startedChats.length}` };
    },
  }),
}));
vi.mock('./v1-store', () => ({
  showPostedCommentThread: vi.fn(),
  forgetPostedCommentThread: vi.fn(),
  currentCommentsScope: (docId: string | null) => ({ workspaceId: null, docId }),
  getLoadedCommentsScopes: (workspaceId: string | null) => [{ workspaceId, docId: 'doc' }],
  subscribeToLoadedCommentsScopes: () => () => {},
  refreshCommentThreads: fixture.refresh,
}));
vi.mock('./v1-lifecycle', () => ({
  attachPendingCommentAnchor: fixture.attachAnchor,
  releasePendingCommentAnchor: vi.fn(),
}));

import {
  type CommentThread,
  type CommentTokenMention,
  commentAgentMentionToken,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { beginServerExchange, noteServerAnswered } from '@/lib/server-reachability';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import { claimCommentAgentLaunch } from './comment-agent-launches';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';

drainIndexedDbAfterEachTest();

afterEach(() => {
  cleanup();
  fixture.startedChats = [];
  setBrainRuntime(false);
  Reflect.deleteProperty(window, 'okDesktop');
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  fixture.apply.mockReset();
  fixture.read.mockReset();
  fixture.attachAnchor.mockReset();
  fixture.refresh.mockReset();
});

async function queueOfflineReply(): Promise<Awaited<ReturnType<typeof openCommentDraftSession>>> {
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
      id: 'offline-reply',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: 'posted after reconnect', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, draft.record.id, draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now() - 91 * 24 * 60 * 60 * 1000,
    threadId: 'thread',
    payload: { body: 'posted after reconnect' },
  });
  return session;
}

function browserGoesOffline() {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => online.mockRestore());
  window.dispatchEvent(new Event('offline'));
  return online;
}

async function renderHeldWhileOffline(
  session: Awaited<ReturnType<typeof openCommentDraftSession>>,
  online: ReturnType<typeof browserGoesOffline>,
): Promise<void> {
  render(<CommentOutboxCoordinator />);
  const readsAtMount = online.mock.calls.length;
  await waitFor(() => expect(online.mock.calls.length).toBeGreaterThan(readsAtMount));
  expect(fixture.apply).not.toHaveBeenCalled();
  expect(await listCommentOutbox(session)).toMatchObject([{ status: 'queued', attempts: 0 }]);
}

test('keeps a queued comment offline and posts it when connectivity returns', async () => {
  const session = await queueOfflineReply();
  const online = browserGoesOffline();
  fixture.apply.mockResolvedValue({
    ok: true,
    value: { state: 'applied', thread: { id: 'thread' } },
  });

  await renderHeldWhileOffline(session, online);

  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  await waitFor(() => expect(fixture.apply).toHaveBeenCalledTimes(1));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.apply).toHaveBeenCalledTimes(1);
});

test('posts a comment held by an offline reading once the server answers a request, with no online or focus event', async () => {
  const session = await queueOfflineReply();
  const online = browserGoesOffline();
  fixture.apply.mockResolvedValue({
    ok: true,
    value: { state: 'applied', thread: { id: 'thread' } },
  });

  await renderHeldWhileOffline(session, online);

  noteServerAnswered(beginServerExchange());
  await waitFor(() => expect(fixture.apply).toHaveBeenCalledTimes(1));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.apply).toHaveBeenCalledTimes(1);
  expect(navigator.onLine).toBe(false);
});

test('attaches the selected text of a posted comment before refreshing the threads, then forgets the comment on this device', async () => {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID(),
    principalId: 'me',
    branch: 'main',
  };
  const session = await openCommentDraftSession(fixture.scope);
  const saved = await saveCommentDraft(
    session,
    {
      id: 'anchored-comment',
      kind: 'text',
      docId: 'doc',
      value: { body: 'comment', mentions: [], visibility: 'shared' },
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(
    session,
    'anchored-comment',
    saved.record.revision,
    {
      kind: 'create',
      operationId,
      clientCreatedAt: Date.now(),
      payload: {
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
        target: { kind: 'text' },
        visibility: 'shared',
        body: 'comment',
      },
    },
    { from: 1, to: 3, text: 'hi' },
  );
  fixture.apply.mockResolvedValue({
    ok: true,
    value: { state: 'applied', thread: { id: 'thread' } },
  });
  render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(fixture.attachAnchor).toHaveBeenCalledWith(operationId, 'thread'));
  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  expect(fixture.attachAnchor.mock.invocationCallOrder[0]).toBeLessThan(
    fixture.refresh.mock.invocationCallOrder[0],
  );
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
});

test('a lost POST response retries the queued comment', async () => {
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
      value: { body: 'hello offline', mentions: [] },
    },
    null,
  );
  const operation = {
    kind: 'reply' as const,
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'hello offline' },
  };
  await enqueueCommentOperation(session, 'reply', draft.record.revision, operation);
  fixture.apply
    .mockResolvedValueOnce({
      ok: false,
      reason: 'unreachable',
      status: null,
      source: 'transport',
    })
    .mockResolvedValueOnce({
      ok: true,
      value: { state: 'applied', thread: { id: 'thread' } },
    });
  render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(fixture.apply).toHaveBeenCalledTimes(1));
  await waitFor(async () => expect((await listCommentOutbox(session))[0]?.status).toBe('unknown'));
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(fixture.apply).toHaveBeenCalledTimes(2));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.refresh).toHaveBeenCalled();
});

test('a comment the app has no credential to send stays queued, not paused for sign-in or failed', async () => {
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
      value: { body: 'waiting for sign-in', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'waiting for sign-in' },
  });
  fixture.apply.mockResolvedValue({
    ok: false,
    reason: 'unavailable',
    status: null,
    source: 'client',
  });

  renderWithI18n(
    <CommentOutboxProvider>
      <CommentOutboxCoordinator />
      <CommentOutboxStatus docId="doc" />
    </CommentOutboxProvider>,
  );

  await waitFor(async () =>
    expect((await listCommentOutbox(session))[0]).toMatchObject({
      status: 'unknown',
      lastStatus: null,
      attempts: 0,
    }),
  );
  expect(await screen.findByText('Queued to post')).toBeTruthy();
  expect(screen.queryByText('Posting paused; access or connection needs attention.')).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(fixture.apply).toHaveBeenCalledTimes(1);
});

async function queueAgentRequest(): Promise<{
  session: Awaited<ReturnType<typeof openCommentDraftSession>>;
  operationId: string;
}> {
  return queueReply({
    body: 'Codex tighten this',
    mentions: [{ kind: 'agent' as const, agentId: 'codex-acp', start: 0, end: 5 }],
  });
}

async function queueReply(value: {
  readonly body: string;
  readonly mentions: readonly CommentTokenMention[];
}): Promise<{
  session: Awaited<ReturnType<typeof openCommentDraftSession>>;
  operationId: string;
}> {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID(),
    principalId: 'me',
    branch: 'main',
  };
  const session = await openCommentDraftSession(fixture.scope);
  const body = serializeCommentDraft(value.body, value.mentions);
  const draft = await saveCommentDraft(
    session,
    {
      id: 'agent-reply',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value,
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(session, draft.record.id, draft.record.revision, {
    kind: 'reply',
    operationId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body },
  });
  return { session, operationId };
}

async function queueNote(
  session: Awaited<ReturnType<typeof openCommentDraftSession>>,
  body: string,
): Promise<void> {
  const note = await saveCommentDraft(
    session,
    {
      id: 'plain-reply',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body, mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, note.record.id, note.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body },
  });
}

function threadWithRequest(messageId: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    path: 'notes.md',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: { userId: 'me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
        id: messageId,
        threadId: 'thread',
        createdBy: { userId: 'me', name: 'Me', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${commentAgentMentionToken('codex-acp')} tighten this`,
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function runAgentsInThisWindow(): void {
  setBrainRuntime(true);
  (window as { okDesktop?: unknown }).okDesktop = {
    config: {
      mcpLauncher: 'cloud',
      projectKind: 'cloud',
      projectPath: '',
      cloudProject: { projectUrl: 'https://cloud.example/projects/p-1' },
    },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
  };
  const server = parseCloudServer('https://cloud.example');
  const brainId = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
  if (server === undefined || brainId === undefined) throw new Error('not a Cloud brain');
  setBrowserBrainId(brainId);
  enterBrain({
    brain: { host: 'cloud', account: { server, accountId: 'me' }, workspaceId: 'wsp_1', brainId },
    name: 'Pricing',
  });
  bindBrowserBrainPrincipal({
    id: 'me',
    display_name: 'me',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
}

test('a posted comment that asks one of your agents starts it once the post is confirmed', async () => {
  runAgentsInThisWindow();
  const { session, operationId } = await queueAgentRequest();
  fixture.apply.mockResolvedValue({
    ok: true,
    value: {
      state: 'applied',
      thread: threadWithRequest(resourceIdFromUuid('commentMessage', operationId)),
    },
  });
  fixture.read.mockResolvedValue({
    ok: true,
    value: threadWithRequest(resourceIdFromUuid('commentMessage', operationId)),
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(() =>
    expect(fixture.startedChats).toEqual([{ agentId: 'codex-acp', commentThreadId: 'thread' }]),
  );
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
});

test('a confirmed reply starts its requested agent while list reconciliation is still held', async () => {
  runAgentsInThisWindow();
  const { session, operationId } = await queueAgentRequest();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  onTestFinished(() => release());
  fixture.refresh.mockImplementation(async () => {
    await held;
    return refreshedOutboxPosts(fixture.scope);
  });
  fixture.apply.mockResolvedValue({
    ok: true,
    value: {
      state: 'applied',
      thread: threadWithRequest(resourceIdFromUuid('commentMessage', operationId)),
    },
  });
  fixture.read.mockResolvedValue({
    ok: true,
    value: threadWithRequest(resourceIdFromUuid('commentMessage', operationId)),
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect((await listCommentOutbox(session))[0]?.status).toBe('confirmed'),
  );
  await waitFor(() =>
    expect(fixture.startedChats).toEqual([{ agentId: 'codex-acp', commentThreadId: 'thread' }]),
  );
});

function threadWithFollowUp(messageId: string): CommentThread {
  const asked = threadWithRequest('request-1');
  return {
    ...asked,
    messages: [
      ...asked.messages,
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
        id: messageId,
        threadId: 'thread',
        createdBy: { userId: 'me', name: 'Me', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Annual, please.',
        createdAt: new Date(2).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

test('your follow-up to your agent is posted as queued, also when retried, and goes to the thread’s agent once posted', async () => {
  runAgentsInThisWindow();
  await claimCommentAgentLaunch({
    threadId: 'thread',
    requestMessageId: 'request-1',
    agentId: 'codex-acp',
  });
  const { session, operationId } = await queueReply({ body: 'Annual, please.', mentions: [] });
  fixture.apply
    .mockResolvedValueOnce({ ok: false, reason: 'unreachable', status: null, problem: null })
    .mockResolvedValue({
      ok: true,
      value: {
        state: 'applied',
        thread: threadWithFollowUp(resourceIdFromUuid('commentMessage', operationId)),
      },
    });
  fixture.read.mockResolvedValue({
    ok: true,
    value: threadWithFollowUp(resourceIdFromUuid('commentMessage', operationId)),
  });

  render(<CommentOutboxCoordinator />);
  await waitFor(async () => expect((await listCommentOutbox(session))[0]?.status).toBe('unknown'));
  window.dispatchEvent(new Event('focus'));

  await waitFor(() =>
    expect(fixture.startedChats).toEqual([{ agentId: 'codex-acp', commentThreadId: 'thread' }]),
  );
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.apply.mock.calls.map(([operation]) => operation.payload)).toEqual([
    { body: 'Annual, please.' },
    { body: 'Annual, please.' },
  ]);
});

test('your follow-up is confirmed and shown in its thread before its agent run is looked up', async () => {
  runAgentsInThisWindow();
  await claimCommentAgentLaunch({
    threadId: 'thread',
    requestMessageId: 'request-1',
    agentId: 'codex-acp',
  });
  const { promise: held, resolve: threadRead } = Promise.withResolvers<void>();
  const { session, operationId } = await queueReply({ body: 'Annual, please.', mentions: [] });
  fixture.apply.mockResolvedValue({
    ok: true,
    value: {
      state: 'applied',
      thread: threadWithFollowUp(resourceIdFromUuid('commentMessage', operationId)),
    },
  });
  fixture.read.mockImplementation(async () => {
    await held;
    return {
      ok: true,
      value: threadWithFollowUp(resourceIdFromUuid('commentMessage', operationId)),
    };
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.refresh).toHaveBeenCalled();
  expect(fixture.startedChats).toEqual([]);

  threadRead();
  await waitFor(() =>
    expect(fixture.startedChats).toEqual([{ agentId: 'codex-acp', commentThreadId: 'thread' }]),
  );
});

test('a plain reply from a window that cannot run agents is posted and starts nothing', async () => {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  const { session } = await queueReply({ body: 'Annual, please.', mentions: [] });
  fixture.apply.mockResolvedValue({
    ok: true,
    value: { state: 'applied', thread: threadWithRequest('request-1') },
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.apply).toHaveBeenCalledTimes(1);
  expect(fixture.read).not.toHaveBeenCalled();
  expect(fixture.startedChats).toEqual([]);
});

test('a window that cannot run agents leaves a comment asking for one to a window that can', async () => {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  const { session, operationId } = await queueAgentRequest();
  await queueNote(session, 'just a note');
  fixture.apply.mockResolvedValue({
    ok: true,
    value: {
      state: 'applied',
      thread: threadWithRequest(resourceIdFromUuid('commentMessage', operationId)),
    },
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(() => expect(fixture.apply).toHaveBeenCalledTimes(1));
  expect(fixture.apply.mock.calls[0]?.[0]).toMatchObject({ payload: { body: 'just a note' } });
  await waitFor(async () =>
    expect(
      (await listCommentOutbox(session)).map((record) => record.operation.operationId),
    ).toEqual([operationId]),
  );
  window.dispatchEvent(new Event('focus'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(fixture.apply).toHaveBeenCalledTimes(1);
  expect(fixture.startedChats).toEqual([]);
});
