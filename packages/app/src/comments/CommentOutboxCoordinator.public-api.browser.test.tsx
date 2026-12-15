import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { refreshedOutboxPosts } from './comment-outbox-refresh.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: '', branch: 'main' },
  refresh: vi.fn(() => refreshedOutboxPosts(fixture.scope)),
  attachAnchor: vi.fn(),
  releaseAnchor: vi.fn(),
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
  attachPendingCommentAnchor: fixture.attachAnchor,
  releasePendingCommentAnchor: fixture.releaseAnchor,
}));

import {
  mintedResourceIdFromUuid,
  resourceIdFromUuid,
} from '@inkeep/openknowledge-core/resource-ids';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { reportBrainAccountChanged, reportBrainSessionRestored } from '@/lib/brain-session-ended';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  type CommentOutboxRecord,
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  readCommentOutboxHold,
  saveCommentDraft,
  subscribeCommentDraftChanges,
  updateCommentOutbox,
} from './comment-draft-repository';
import { setCommentsAvailable } from './provider';

const COMMENTS_PATH = '/v1/brains/local/comments';
const THREAD_PATH = `${COMMENTS_PATH}/thread`;
const REPLY_PATH = `${THREAD_PATH}/messages`;
const EDIT_PATH = `${REPLY_PATH}/message`;
const fetchMock = vi.fn<typeof fetch>();

function createdThreadId(operationId: string): string {
  return mintedResourceIdFromUuid('commentThread', operationId);
}

function otherThreadIdForm(operationId: string): string {
  const created = createdThreadId(operationId);
  return created === operationId ? resourceIdFromUuid('commentThread', operationId) : operationId;
}

const appliedThread = {
  brainId: FIXTURE_BRAIN_ID,
  id: 'thread',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
  target: { kind: 'document' },
  visibility: 'shared',
  createdBy: { userId: 'me', name: '', image: null, email: '' },
  actor: null,
  status: 'open',
  createdAt: new Date(1).toISOString(),
  updatedAt: null,
  path: null,
  passage: null,
  messages: [
    {
      brainId: FIXTURE_BRAIN_ID,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      id: 'message',
      threadId: 'thread',
      createdBy: { userId: 'me', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'queued reply',
      createdAt: new Date(1).toISOString(),
      updatedAt: null,
    },
  ],
};

const applied = appliedThread.messages[0];

function appliedThreadAs(threadId: string) {
  return {
    ...appliedThread,
    id: threadId,
    messages: appliedThread.messages.map((message) => ({ ...message, threadId })),
  };
}

const UNCONFIRMED_TEXT =
  'Could not confirm that this comment was posted. OpenKnowledge will check again. Dismiss only removes this copy from this device.';

const RESEND_TEXT =
  'Could not confirm that this comment was posted. OpenKnowledge will send it again without posting it twice. Dismiss only removes this copy from this device.';

function workerGatewayTimeout(): Response {
  return Response.json(
    { defined: false, code: 'GATEWAY_TIMEOUT', message: 'Gateway Timeout' },
    { status: 504, headers: { 'cache-control': 'no-store' } },
  );
}

function renderOutbox() {
  return renderWithI18n(
    <CommentOutboxProvider>
      <CommentOutboxCoordinator />
      <CommentOutboxStatus docId="doc" />
    </CommentOutboxProvider>,
  );
}

function notFound(): Response {
  return Response.json(
    { defined: false, code: 'NOT_FOUND', message: 'Not Found' },
    { status: 404 },
  );
}

function apiAnswer(status: number, code: string, headers: Record<string, string> = {}): Response {
  return Response.json({ defined: false, code, message: code }, { status, headers });
}

function page(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html' } });
}

function redirected(response: Response): Response {
  Object.defineProperty(response, 'redirected', { value: true });
  return response;
}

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
      value: { body: 'queued reply', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'queued reply' },
  });
  return session;
}

async function queueAnchoredComment({ writesMark = true }: { writesMark?: boolean } = {}) {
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
      id: 'anchored',
      kind: 'text',
      docId: 'doc',
      value: { body: 'anchored comment', mentions: [], visibility: 'shared' },
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(
    session,
    'anchored',
    draft.record.revision,
    {
      kind: 'create',
      operationId,
      clientCreatedAt: Date.now(),
      payload: {
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
        target: { kind: 'text', quote: 'hi', prefix: 'say ', suffix: ' there' },
        visibility: 'shared',
        body: 'anchored comment',
      },
    },
    { from: 1, to: 3, text: 'hi' },
    { writesMark },
  );
  return { session, operationId };
}

async function onlyRecord(
  session: Awaited<ReturnType<typeof queueReply>>,
): Promise<CommentOutboxRecord | undefined> {
  const [record] = await listCommentOutbox(session);
  return record;
}

async function wakeAndSettle(): Promise<void> {
  const online = vi.spyOn(navigator, 'onLine', 'get');
  try {
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(online).toHaveBeenCalled(), { timeout: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 250));
  } finally {
    online.mockRestore();
  }
}

function pathOf(input: RequestInfo | URL): string {
  return new URL(String(input instanceof Request ? input.url : input)).pathname;
}

function isOperationRequest(input: RequestInfo | URL): boolean {
  const path = pathOf(input);
  return path === COMMENTS_PATH || path === REPLY_PATH || path === EDIT_PATH;
}

function requests(): string[] {
  return fetchMock.mock.calls.map(([input, init]) => {
    const method = input instanceof Request ? input.method : (init?.method ?? 'GET');
    return `${method} ${pathOf(input)}`;
  });
}

async function sentOperationIds(): Promise<string[]> {
  const ids: string[] = [];
  for (const [input, init] of fetchMock.mock.calls) {
    if (!isOperationRequest(input)) continue;
    const body = input instanceof Request ? await input.clone().text() : String(init?.body);
    ids.push((JSON.parse(body) as { idempotencyKey: string }).idempotencyKey);
  }
  return ids;
}

async function queueEdit() {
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
      id: 'edit',
      kind: 'edit',
      docId: 'doc',
      threadId: 'thread',
      messageId: 'message',
      value: { body: 'my edit', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'edit', draft.record.revision, {
    kind: 'edit',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    messageId: 'message',
    payload: { body: 'my edit' },
  });
  return session;
}

function operationCalls(): number {
  return fetchMock.mock.calls.filter(([input]) => isOperationRequest(input)).length;
}

drainIndexedDbAfterEachTest();

beforeEach(() => {
  setCommentsAvailable(true);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  fixture.refresh.mockReset();
  fixture.attachAnchor.mockReset();
  fixture.releaseAnchor.mockReset();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  reportBrainSessionRestored();
  resetAppUpdateRequiredForTests();
});

test.each([
  ['a gateway 401 sign-in page', () => page(401, '<html>Sign in to the proxy</html>'), 401],
  ['a gateway 403 page', () => page(403, '<html>Blocked by policy</html>'), 403],
  ['a gateway 404 page', () => page(404, '<html>Not found</html>'), 404],
  [
    'a network sign-in page the request was redirected to',
    () => redirected(page(200, '<html>Sign in to the network</html>')),
    200,
  ],
  ['an empty success answer', () => new Response(null, { status: 200 }), null],
  ['the Worker timing out with GATEWAY_TIMEOUT', workerGatewayTimeout, 504],
])('keeps a queued comment and posts it again after %s', async (_name, answer, status) => {
  const session = await queueReply();
  fetchMock.mockResolvedValueOnce(answer()).mockResolvedValueOnce(Response.json(applied));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('unknown'));
  expect((await onlyRecord(session))?.lastStatus).toBe(status);
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(operationCalls()).toBe(2));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
});

test.each([
  ['FORBIDDEN', 403],
  ['NOT_FOUND', 404],
  ['CONFLICT', 409],
  ['PAYLOAD_TOO_LARGE', 413],
  ['UNSUPPORTED_MEDIA_TYPE', 415],
])(
  'marks a comment the API refused with %s as failed and does not post it again',
  async (code, status) => {
    const session = await queueReply();
    fetchMock.mockResolvedValue(
      Response.json({ defined: false, code, message: 'Refused' }, { status }),
    );

    render(<CommentOutboxCoordinator />);

    await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('failed'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    await wakeAndSettle();
    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(operationCalls()).toBe(1);
    expect((await onlyRecord(session))?.attempts).toBe(1);
  },
);

test('keeps comments paused except for one explicit retry until an updated coordinator mounts', async () => {
  const session = await queueReply();
  const queued = await onlyRecord(session);
  if (queued === undefined) throw new Error('Expected a queued reply.');
  await updateCommentOutbox(session, queued.operation.operationId, (record) => ({
    ...record,
    attempts: 7,
    unconfirmed: 'resend',
  }));
  fetchMock.mockImplementation(() =>
    Promise.resolve(
      Response.json(
        {
          defined: true,
          code: 'CONFLICT',
          message: 'Update OpenKnowledge',
          data: { reason: 'client-outdated', minAppVersion: '0.88.0', appVersion: '0.87.0' },
        },
        { status: 409 },
      ),
    ),
  );

  const mounted = renderOutbox();

  await waitFor(async () => {
    expect(operationCalls()).toBe(1);
    expect(await onlyRecord(session)).toMatchObject({
      status: 'blocked',
      attempts: 7,
      lastStatus: 409,
      unconfirmed: 'resend',
    });
  });
  expect((await onlyRecord(session))?.claim).toBeUndefined();
  expect(await screen.findByText(/Could not confirm that this comment was posted/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(61_000);
  });
  expect(operationCalls()).toBe(1);
  expect((await onlyRecord(session))?.operation).toEqual(queued.operation);

  vi.useRealTimers();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  });
  await waitFor(async () => {
    expect(operationCalls()).toBe(1);
    expect(await onlyRecord(session)).toMatchObject({
      status: 'unknown',
      attempts: 7,
      lastStatus: 409,
      unconfirmed: 'resend',
    });
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('online'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(61_000);
  });
  expect(operationCalls()).toBe(1);
  expect((await onlyRecord(session))?.attempts).toBe(7);

  mounted.unmount();
  vi.useRealTimers();
  fetchMock.mockResolvedValue(Response.json(applied));
  renderOutbox();

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(await sentOperationIds()).toEqual([
    queued.operation.operationId,
    queued.operation.operationId,
  ]);
});

test('sends no queued comment once the app needs an update, whichever signal said so', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const session = await queueReply();
  fetchMock.mockResolvedValue(Response.json(applied));
  reportAppUpdateRequired({
    source: 'release-floor',
    appVersion: '0.84.1-cloud.1861',
    minAppVersion: '0.85.0',
  });

  renderOutbox();
  await wakeAndSettle();

  expect(operationCalls()).toBe(0);
  expect((await onlyRecord(session))?.attempts).toBe(0);
});

test('marks a comment the client refuses to send as failed without sending anything', async () => {
  setBrowserBrainId('p'.repeat(201));
  const session = await queueReply();
  fetchMock.mockResolvedValue(Response.json(applied));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('failed'));
  expect((await onlyRecord(session))?.lastStatus).toBe(400);
  await wakeAndSettle();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('a brain change between a queued comment’s claim and its send sends the brain shown next nothing, and the comment goes out once its brain is shown again', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  const { session, operationId } = await queueAnchoredComment();
  const attemptsBeforeClaim = (await onlyRecord(session))?.attempts;
  fetchMock.mockImplementation(async () => Response.json(appliedThreadAs(operationId)));
  let brainPage: ReturnType<typeof render> | null = null;
  let changedBrain = false;
  const stopListening = subscribeCommentDraftChanges(() => {
    stopListening();
    brainPage?.unmount();
    switchBrainScope({ brainPath: '/projects/brain-b' });
    setBrowserBrainId('brain-b');
    changedBrain = true;
  });
  onTestFinished(stopListening);

  brainPage = render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(changedBrain).toBe(true));
  await waitFor(async () => expect((await onlyRecord(session))?.status).not.toBe('attempting'));

  expect(requests().filter((request) => request.includes('/v1/brains/brain-b/'))).toEqual([]);
  const left = await onlyRecord(session);
  expect(left).toMatchObject({
    status: 'unknown',
    anchorState: 'pending',
    attempts: attemptsBeforeClaim,
  });
  expect(left?.claim).toBeUndefined();
  expect(fixture.releaseAnchor).not.toHaveBeenCalled();

  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await sentOperationIds()).toEqual([operationId]));
  expect(requests().filter((request) => request.includes('/v1/brains/brain-b/'))).toEqual([]);
});

test('a brain change as a queued comment’s request leaves stops that request and counts the attempt, and the comment goes out once its brain is shown again', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  const { session, operationId } = await queueAnchoredComment();
  const attemptsBeforeClaim = (await onlyRecord(session))?.attempts;
  const answered: string[] = [];
  let brainPage: ReturnType<typeof render> | null = null;
  let changedBrain = false;
  fetchMock.mockImplementation(async (input, init) => {
    if (isOperationRequest(input) && !changedBrain) {
      changedBrain = true;
      brainPage?.unmount();
      switchBrainScope({ brainPath: '/projects/brain-b' });
      setBrowserBrainId('brain-b');
    }
    (input instanceof Request ? input.signal : init?.signal)?.throwIfAborted();
    if (isOperationRequest(input)) answered.push(operationId);
    return Response.json(appliedThreadAs(operationId));
  });

  brainPage = render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(changedBrain).toBe(true));
  await waitFor(async () => expect((await onlyRecord(session))?.status).not.toBe('attempting'));

  expect(answered).toEqual([]);
  const left = await onlyRecord(session);
  expect(left).toMatchObject({
    status: 'unknown',
    anchorState: 'pending',
    attempts: (attemptsBeforeClaim ?? 0) + 1,
  });
  expect(left?.claim).toBeUndefined();

  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  render(<CommentOutboxCoordinator />);

  await waitFor(() => expect(answered).toEqual([operationId]));
  expect(requests().filter((request) => request.includes('/v1/brains/brain-b/'))).toEqual([]);
});

test('an edit the server applied and that is then cut at a brain change is read back before any resend', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  const session = await queueEdit();
  const sentEdits: string[] = [];
  let brainPage: ReturnType<typeof render> | null = null;
  let changedBrain = false;
  fetchMock.mockImplementation(async (input, init) => {
    const path = pathOf(input);
    if (path === THREAD_PATH) {
      return Response.json({ ...appliedThread, messages: [{ id: 'message', body: 'my edit' }] });
    }
    if (path === EDIT_PATH) {
      sentEdits.push(path);
      if (!changedBrain) {
        changedBrain = true;
        brainPage?.unmount();
        switchBrainScope({ brainPath: '/projects/brain-b' });
        setBrowserBrainId('brain-b');
      }
      (input instanceof Request ? input.signal : init?.signal)?.throwIfAborted();
    }
    return Response.json(applied);
  });

  brainPage = render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(changedBrain).toBe(true));
  await waitFor(async () => expect((await onlyRecord(session))?.status).not.toBe('attempting'));
  expect(await onlyRecord(session)).toMatchObject({ unconfirmed: 'read-back' });

  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await onlyRecord(session)).toBeUndefined());
  expect(sentEdits).toHaveLength(1);
});

test('posts an anchored comment whose answer carries a thread shape this build does not know', async () => {
  const { session, operationId } = await queueAnchoredComment();
  fetchMock.mockImplementation(async () =>
    Response.json({ ...appliedThreadAs(operationId), status: 'archived' }),
  );

  render(<CommentOutboxCoordinator />);

  await waitFor(() => expect(fixture.attachAnchor).toHaveBeenCalledWith(operationId, operationId));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  await wakeAndSettle();
  expect(operationCalls()).toBe(1);
  expect(fixture.releaseAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
});

test('forgets a posted comment whose selection no tab holds once the handoff window passes, without asking the server about its highlight', async () => {
  const { session, operationId } = await queueAnchoredComment();
  fixture.attachAnchor.mockReturnValue('missing');
  fetchMock.mockImplementation(async () => Response.json(appliedThreadAs(operationId)));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'confirmed',
      threadId: operationId,
      anchorState: 'pending',
    }),
  );
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  window.dispatchEvent(new Event('focus'));
  let elapsed = 0;
  while (elapsed < 60_000 && (await listCommentOutbox(session)).length > 0) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    elapsed += 1_000;
  }

  expect(elapsed).toBeGreaterThanOrEqual(5_000);
  expect(elapsed).toBeLessThanOrEqual(15_000);
  expect(await listCommentOutbox(session)).toEqual([]);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(operationCalls()).toBe(1);
});

test('a tab that holds the selection of a comment another tab posted attaches it and forgets the comment', async () => {
  const { session, operationId } = await queueAnchoredComment();
  fixture.attachAnchor.mockReturnValue('missing');
  fetchMock.mockImplementation(async () => Response.json(appliedThreadAs(operationId)));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'confirmed',
      anchorState: 'pending',
    }),
  );
  fixture.attachAnchor.mockReturnValue('marked');
  window.dispatchEvent(new Event('focus'));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.attachAnchor).toHaveBeenLastCalledWith(operationId, operationId);
});

test('finishes a quote-anchored comment from a read-only editor once it posts, without waiting for a highlight mark', async () => {
  const { session, operationId } = await queueAnchoredComment({ writesMark: false });
  const [queued] = await listCommentOutbox(session);
  expect(queued).toMatchObject({ anchor: { text: 'hi' } });
  expect(queued?.anchorState).toBeUndefined();
  expect(queued?.operation.kind === 'create' && queued.operation.payload.target).toEqual({
    kind: 'text',
    quote: 'hi',
    prefix: 'say ',
    suffix: ' there',
  });
  fetchMock.mockImplementation(async () => Response.json(appliedThreadAs(operationId)));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  await wakeAndSettle();
  expect(requests()).toEqual([`POST ${COMMENTS_PATH}`]);
  expect(fixture.attachAnchor).not.toHaveBeenCalled();
});

test('finishes an anchored comment whose editor turned read-only before it posted', async () => {
  const { session, operationId } = await queueAnchoredComment();
  fixture.attachAnchor.mockReturnValue('read-only');
  fetchMock.mockImplementation(async () => Response.json(appliedThreadAs(operationId)));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  await wakeAndSettle();
  expect(fixture.attachAnchor).toHaveBeenCalledExactlyOnceWith(operationId, operationId);
  expect(requests()).toEqual([`POST ${COMMENTS_PATH}`]);
});

test('finishes a confirmed comment whose pending highlight reports a read-only editor, without reading its anchor status', async () => {
  const { session, operationId } = await queueAnchoredComment();
  await updateCommentOutbox(session, operationId, (record) => ({
    ...record,
    status: 'confirmed',
    threadId: operationId,
    lastStatus: 200,
  }));
  fixture.attachAnchor.mockReturnValue('read-only');

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.attachAnchor).toHaveBeenCalledExactlyOnceWith(operationId, operationId);
  expect(requests()).toEqual([]);
});

test('says a reply whose answer it cannot read is unconfirmed, then settles it from the server and clears the card once the answer confirms it', async () => {
  const session = await queueReply();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let unreadable = true;
  fetchMock.mockImplementation(async (input) => {
    if (isOperationRequest(input)) {
      if (unreadable) return Response.json({ id: 'message' });
      return Response.json(applied);
    }
    if (pathOf(input) !== THREAD_PATH) return notFound();
    const record = (await listCommentOutbox(session))[0];
    const messageId = record?.operation.kind === 'reply' ? record.operation.operationId : 'message';
    return Response.json({
      ...appliedThread,
      messages: [{ id: messageId, body: 'queued reply' }],
    });
  });

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'unknown',
      unconfirmed: 'read-back',
    }),
  );
  expect((await screen.findByText(UNCONFIRMED_TEXT)).closest('[role="status"]')).not.toBeNull();
  expect(screen.queryByText(/accepted/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
  expect(fixture.refresh).toHaveBeenCalled();

  unreadable = false;
  window.dispatchEvent(new Event('focus'));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBe(1);
  await waitFor(() => expect(screen.queryByText('queued reply')).toBeNull());
});

test('says an anchored comment whose answer it cannot read is unconfirmed, keeps its highlight pending, and attaches it when the server confirms it', async () => {
  const { session, operationId } = await queueAnchoredComment();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let created = false;
  fetchMock.mockImplementation(async (input) => {
    if (created) {
      if (pathOf(input) !== `${COMMENTS_PATH}/${createdThreadId(operationId)}`) return notFound();
      return Response.json({ ...appliedThread, id: createdThreadId(operationId), messages: [] });
    }
    created = true;
    return Response.json({});
  });

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'unknown',
      unconfirmed: 'read-back',
      anchorState: 'pending',
      threadId: null,
    }),
  );
  expect(await screen.findByText(UNCONFIRMED_TEXT)).toBeTruthy();
  expect(screen.getByText('“hi”')).toBeTruthy();
  expect(fixture.releaseAnchor).not.toHaveBeenCalled();
  expect(fixture.attachAnchor).not.toHaveBeenCalled();

  window.dispatchEvent(new Event('focus'));

  await waitFor(() =>
    expect(fixture.attachAnchor).toHaveBeenCalledWith(operationId, createdThreadId(operationId)),
  );
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBe(1);
  expect(fixture.releaseAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
  await waitFor(() => expect(screen.queryByText(UNCONFIRMED_TEXT)).toBeNull());
});

test('confirms an anchored comment against the thread ID the server reports in the other form, and hides it once the thread lists in either form', async () => {
  const { session, operationId } = await queueAnchoredComment();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fixture.attachAnchor.mockReturnValue('missing');
  const serverThreadId = otherThreadIdForm(operationId);
  let created = false;
  fetchMock.mockImplementation(async (input) => {
    if (created) {
      if (pathOf(input) !== `${COMMENTS_PATH}/${createdThreadId(operationId)}`) return notFound();
      return Response.json({ ...appliedThread, id: serverThreadId, messages: [] });
    }
    created = true;
    return Response.json({});
  });

  const app = renderOutbox();
  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ unconfirmed: 'read-back' }),
  );
  window.dispatchEvent(new Event('focus'));

  await waitFor(() =>
    expect(fixture.attachAnchor).toHaveBeenCalledWith(operationId, serverThreadId),
  );
  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'confirmed',
      threadId: serverThreadId,
    }),
  );
  app.unmount();

  const card = `comment-outbox-${operationId}`;
  renderWithI18n(
    <CommentOutboxProvider>
      <section data-testid="unlisted">
        <CommentOutboxStatus docId="doc" threadIds={[]} />
      </section>
      <section data-testid="listed-as-uuid">
        <CommentOutboxStatus docId="doc" threadIds={[operationId]} />
      </section>
      <section data-testid="listed-as-prefixed">
        <CommentOutboxStatus docId="doc" threadIds={[serverThreadId]} />
      </section>
    </CommentOutboxProvider>,
  );
  expect(await within(screen.getByTestId('unlisted')).findByTestId(card)).toBeTruthy();
  expect(within(screen.getByTestId('listed-as-uuid')).queryByTestId(card)).toBeNull();
  expect(within(screen.getByTestId('listed-as-prefixed')).queryByTestId(card)).toBeNull();
});

test('dismissing an unconfirmed comment removes only its local copy', async () => {
  const session = await queueReply();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockResolvedValue(Response.json({ id: 'message' }));

  renderOutbox();

  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBe(1);
});

test('an edit of a message someone else wrote fails as the author rule and keeps its text', async () => {
  const session = await queueEdit();
  fetchMock.mockResolvedValue(
    Response.json(
      {
        defined: true,
        code: 'FORBIDDEN',
        message: 'Only the author can change or delete this comment',
        data: {
          type: 'urn:openknowledge:error:comments-forbidden',
          reason: 'not_author',
          retryable: false,
          reasons: ['not_author'],
        },
      },
      { status: 403 },
    ),
  );

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'failed',
      lastRefusal: 'not-author',
    }),
  );
  expect(
    await screen.findByText(
      'Could not save this edit: only the person who wrote this comment can change it. Your text is kept here.',
    ),
  ).toBeTruthy();
  expect(screen.queryByText('Could not save this edit. Your text is kept here.')).toBeNull();
  expect(screen.getByText('my edit')).toBeTruthy();
  expect(operationCalls()).toBe(1);
});

test('releases the pending highlight of an anchored comment the API refuses for good', async () => {
  const { session, operationId } = await queueAnchoredComment();
  fetchMock.mockResolvedValue(
    Response.json({ defined: false, code: 'NOT_FOUND', message: 'Not Found' }, { status: 404 }),
  );

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('failed'));
  expect(fixture.releaseAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
  expect(fixture.attachAnchor).not.toHaveBeenCalled();
});

test('posts a reply whose answer carries a message shape this build does not know, without resending it', async () => {
  const session = await queueReply();
  fetchMock.mockImplementation(async () =>
    Response.json({ ...applied, resolvedMentions: [{ userId: 'someone' }] }),
  );

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.refresh).toHaveBeenCalled();
  await wakeAndSettle();
  expect(operationCalls()).toBe(1);
});

test('posts the valid record beside one this build cannot read, and logs the unreadable one once', async () => {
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
      value: { body: 'queued reply', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'queued reply' },
  });

  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('ok-comment-drafts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('outbox', 'readwrite');
      const store = tx.objectStore('outbox');
      const scopeKey = JSON.stringify([
        fixture.scope.backendId,
        fixture.scope.principalId,
        fixture.scope.brainKey,
        fixture.scope.branch ?? null,
      ]);
      const broken = {
        schemaVersion: 1,
        account: JSON.stringify([fixture.scope.backendId, fixture.scope.principalId]),
        scope: scopeKey,
        operation: { kind: 'nonsense' },
        draftId: 'broken',
        docId: 'doc',
        status: 'queued',
        attempts: 0,
        nextAttemptAt: Date.now(),
        lastStatus: null,
        threadId: null,
      };
      store.put(broken, JSON.stringify([scopeKey, 'broken-operation']));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockResolvedValue(Response.json(applied));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBeGreaterThanOrEqual(1);
  await wakeAndSettle();
  const unreadable = warn.mock.calls.filter(
    ([message]) => message === '[comments] queued comment this build cannot read',
  );
  expect(unreadable).toHaveLength(1);
  warn.mockRestore();
});

test.each([
  ['TOO_MANY_REQUESTS', 429, 'blocked'],
  ['SERVICE_UNAVAILABLE', 503, 'unknown'],
])(
  'a comment the API answered with %s waits at least the Retry-After it sent before the next try',
  async (code, status, recorded) => {
    const session = await queueReply();
    fetchMock.mockImplementation(async () =>
      Response.json(
        { defined: false, code, message: code },
        { status, headers: { 'retry-after': '7' } },
      ),
    );

    render(<CommentOutboxCoordinator />);

    await waitFor(async () =>
      expect(await onlyRecord(session)).toMatchObject({ status: recorded, lastStatus: status }),
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(operationCalls()).toBe(1);
    expect(((await onlyRecord(session))?.nextAttemptAt ?? 0) - Date.now()).toBeGreaterThan(6000);
  },
);

test('stops the batch at the first comment the API refused with 401', async () => {
  const session = await queueReply();
  const secondDraft = await saveCommentDraft(
    session,
    {
      id: 'second',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: 'second reply', mentions: [] },
    },
    null,
  );
  const { record: second } = await enqueueCommentOperation(
    session,
    'second',
    secondDraft.record.revision,
    {
      kind: 'reply',
      operationId: crypto.randomUUID(),
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: 'second reply' },
    },
  );
  fetchMock.mockImplementation(async () =>
    Response.json(
      { defined: false, code: 'UNAUTHORIZED', message: 'Unauthorized' },
      { status: 401 },
    ),
  );

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect((await listCommentOutbox(session)).map((record) => record.status).sort()).toEqual([
      'blocked',
      'queued',
    ]),
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(operationCalls()).toBe(1);
  const records = await listCommentOutbox(session);
  expect(records.find((record) => record.status === 'blocked')?.lastStatus).toBe(401);
  expect(records.find((record) => record.status === 'queued')?.attempts).toBe(0);
  expect(records.map((record) => record.operation.operationId)).toContain(
    second.operation.operationId,
  );
});

test('clicking Try again sends an unknown comment now instead of waiting out the backoff', async () => {
  const session = await queueReply();
  const [record] = await listCommentOutbox(session);
  if (record === undefined) throw new Error('Expected a queued comment.');
  await updateCommentOutbox(session, record.operation.operationId, (current) => ({
    ...current,
    attempts: 5,
  }));
  fetchMock
    .mockResolvedValueOnce(apiAnswer(503, 'SERVICE_UNAVAILABLE'))
    .mockResolvedValueOnce(Response.json(applied));

  renderOutbox();

  await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('unknown'));
  expect(((await onlyRecord(session))?.nextAttemptAt ?? 0) - Date.now()).toBeGreaterThan(20_000);
  const before = operationCalls();
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(() => expect(operationCalls()).toBeGreaterThan(before));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
});

test('clicking Try again while the server asks to wait sends nothing until the wait ends', async () => {
  const session = await queueReply();
  fetchMock
    .mockResolvedValueOnce(apiAnswer(503, 'SERVICE_UNAVAILABLE', { 'retry-after': '30' }))
    .mockResolvedValueOnce(Response.json(applied));

  renderOutbox();

  await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('unknown'));
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(async () =>
    expect(((await onlyRecord(session))?.nextAttemptAt ?? 0) - Date.now()).toBeLessThan(1000),
  );
  await wakeAndSettle();
  expect(operationCalls()).toBe(1);

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 31_000);
  await wakeAndSettle();

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBe(2);
});

test('a Try again clicked while a pass is still refreshing a posted reply is sent at once instead of waiting out the backoff', async () => {
  const session = await queueReply();
  const draft = await saveCommentDraft(
    session,
    {
      id: 'edit',
      kind: 'edit',
      docId: 'doc',
      threadId: 'thread',
      messageId: 'message',
      value: { body: 'my edit', mentions: [] },
    },
    null,
  );
  const editId = crypto.randomUUID();
  await enqueueCommentOperation(session, 'edit', draft.record.revision, {
    kind: 'edit',
    operationId: editId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    messageId: 'message',
    payload: { body: 'my edit' },
  });
  await updateCommentOutbox(session, editId, (current) => ({ ...current, attempts: 5 }));
  let refreshHeld = false;
  let releaseRefresh = () => {};
  fixture.refresh.mockImplementationOnce(async () => {
    refreshHeld = true;
    const { promise, resolve } = Promise.withResolvers<void>();
    releaseRefresh = resolve;
    await promise;
    return refreshedOutboxPosts(fixture.scope);
  });
  fetchMock.mockImplementation(async (input) => {
    const path = pathOf(input);
    if (path === THREAD_PATH) {
      return Response.json({ ...appliedThread, messages: [{ id: 'message', body: 'my edit' }] });
    }
    return path === EDIT_PATH ? apiAnswer(500, 'INTERNAL_SERVER_ERROR') : Response.json(applied);
  });
  const editRecord = async () =>
    (await listCommentOutbox(session)).find((record) => record.operation.operationId === editId);

  renderOutbox();

  await waitFor(() => expect(refreshHeld).toBe(true));
  expect(((await editRecord())?.nextAttemptAt ?? 0) - Date.now()).toBeGreaterThan(20_000);
  expect(await screen.findByText(/edit was saved\. OpenKnowledge will check again/)).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(async () =>
    expect((await editRecord())?.nextAttemptAt).toBeLessThanOrEqual(Date.now()),
  );
  releaseRefresh();

  await waitFor(async () => expect(await editRecord()).toBeUndefined());
  expect(requests().filter((request) => request === `GET ${THREAD_PATH}`)).toHaveLength(1);
});

test('a send that fails while the account question opens holds the second record as queued and sends nothing further', async () => {
  const session = await queueReply();
  const secondDraft = await saveCommentDraft(
    session,
    {
      id: 'second',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: 'second reply', mentions: [] },
    },
    null,
  );
  const { record: second } = await enqueueCommentOperation(
    session,
    'second',
    secondDraft.record.revision,
    {
      kind: 'reply',
      operationId: crypto.randomUUID(),
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: 'second reply' },
    },
  );
  let sent = 0;
  fetchMock.mockImplementation(async () => {
    sent += 1;
    if (sent === 1) reportBrainAccountChanged();
    return Response.json(
      { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
      { status: 500 },
    );
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect((await listCommentOutbox(session)).map((record) => record.status).sort()).toEqual([
      'blocked',
      'queued',
    ]),
  );
  expect(operationCalls()).toBe(1);
  await wakeAndSettle();
  await wakeAndSettle();
  expect(operationCalls()).toBe(1);
  const records = await listCommentOutbox(session);
  expect(records.find((record) => record.status === 'blocked')?.lastStatus).toBe(500);
  expect(records.find((record) => record.status === 'queued')?.attempts).toBe(0);
  expect(records.map((record) => record.operation.operationId)).toContain(
    second.operation.operationId,
  );
});

test.each([
  [
    'a persistent API 503',
    () =>
      Response.json(
        { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable' },
        { status: 503 },
      ),
    /stopped trying/,
  ],
  [
    'a persistent API 500, which may have posted it',
    () =>
      Response.json(
        { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
        { status: 500 },
      ),
    /Could not confirm that this comment was posted after several tries, so OpenKnowledge stopped trying/,
  ],
  [
    'a persistent gateway page, which may have posted it',
    () => page(502, '<html>Bad gateway</html>'),
    /Could not confirm that this comment was posted after several tries, so OpenKnowledge stopped trying/,
  ],
])(
  'a record answered with %s leaves the automatic loop into a parked card, and Try again puts it back',
  async (_name, answer, parkedText) => {
    const session = await queueReply();
    fetchMock.mockImplementation(async () => answer());

    renderOutbox();

    await waitFor(async () =>
      expect(await listCommentOutbox(session)).toMatchObject([{ status: 'unknown' }]),
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let parked: CommentOutboxRecord | undefined;
      for (let round = 0; round < 12 && parked === undefined; round += 1) {
        vi.setSystemTime(Date.now() + 61_000);
        await wakeAndSettle();
        const [record] = await listCommentOutbox(session);
        if (record?.parked === 'retries') parked = record;
      }
      expect(parked?.attempts).toBe(8);
      expect(await screen.findByText(parkedText)).toBeTruthy();

      vi.setSystemTime(Date.now() + 61_000);
      await wakeAndSettle();
      await wakeAndSettle();
      expect((await onlyRecord(session))?.attempts).toBe(8);
    } finally {
      vi.useRealTimers();
    }

    fetchMock.mockResolvedValue(Response.json(applied));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  },
);

test('an unconfirmed create whose thread is gone settles as absent, parks the card, and sends nothing further', async () => {
  const { session, operationId } = await queueAnchoredComment();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockImplementation(async (input) => {
    if (isOperationRequest(input)) return Response.json({});
    return Response.json(
      { defined: false, code: 'NOT_FOUND', message: 'Not Found' },
      { status: 404 },
    );
  });

  renderOutbox();

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([{ unconfirmed: 'read-back' }]),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([
      { parked: 'absent', status: 'unknown' },
    ]),
  );
  expect(await screen.findByText(/not on the server now/)).toBeTruthy();
  expect(fixture.releaseAnchor).not.toHaveBeenCalled();
  const sent = operationCalls();
  await wakeAndSettle();
  await wakeAndSettle();
  expect(operationCalls()).toBe(sent);
  expect((await listCommentOutbox(session))[0]?.operation.operationId).toBe(operationId);
});

test('dismissing an unconfirmed anchored comment removes it at once and releases its pending highlight when the undo window closes', async () => {
  const { session, operationId } = await queueAnchoredComment();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockResolvedValue(Response.json({}));

  renderOutbox();

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([
      { unconfirmed: 'read-back', status: 'unknown' },
    ]),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fixture.releaseAnchor).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(fixture.releaseAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
});

test('an unconfirmed edit whose message was changed again later settles as absent and is never resent over the newer text', async () => {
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
      id: 'edit',
      kind: 'edit',
      docId: 'doc',
      threadId: 'thread',
      messageId: 'message',
      value: { body: 'my edit', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'edit', draft.record.revision, {
    kind: 'edit',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    messageId: 'message',
    payload: { body: 'my edit' },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockImplementation(async (input) => {
    if (isOperationRequest(input)) return Response.json({ id: 'message' });
    return Response.json({
      ...appliedThread,
      messages: [{ id: 'message', body: 'a later edit' }],
    });
  });

  renderOutbox();

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([{ unconfirmed: 'read-back' }]),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([{ parked: 'absent' }]),
  );
  await wakeAndSettle();
  expect(operationCalls()).toBe(1);
});

test('an unconfirmed comment whose check is refused stays unconfirmed instead of claiming it was not posted', async () => {
  const session = await queueReply();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockImplementation(async (input) => {
    if (isOperationRequest(input)) return Response.json({ id: 'message' });
    return Response.json(
      { defined: false, code: 'FORBIDDEN', message: 'Forbidden' },
      { status: 403 },
    );
  });

  renderOutbox();

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([{ unconfirmed: 'read-back' }]),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([
      { status: 'unknown', unconfirmed: 'read-back', lastStatus: 403 },
    ]),
  );
  expect(screen.queryByText('Could not post this comment. Your text is kept here.')).toBeNull();
  expect(operationCalls()).toBe(1);
});

test('a comment the API keeps pacing with 429 is parked as stopped, not left as paused', async () => {
  const session = await queueReply();
  fetchMock.mockImplementation(async () =>
    Response.json(
      { defined: false, code: 'TOO_MANY_REQUESTS', message: 'Too Many Requests' },
      { status: 429 },
    ),
  );

  renderOutbox();

  await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('blocked'));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let round = 0; round < 12; round += 1) {
      vi.setSystemTime(Date.now() + 61_000);
      await wakeAndSettle();
      if ((await onlyRecord(session))?.parked === 'retries') break;
    }
  } finally {
    vi.useRealTimers();
  }

  expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', parked: 'retries' });
  expect(await screen.findByText(/stopped trying/)).toBeTruthy();
});

const editedThread = { ...appliedThread, messages: [{ id: 'message', body: 'my edit' }] };

test.each([
  ['a transport timeout', () => Promise.reject(new DOMException('Timed out', 'TimeoutError'))],
  ['a gateway 504 page', async () => page(504, '<html>Gateway Timeout</html>')],
  ['an API 500', async () => apiAnswer(500, 'INTERNAL_SERVER_ERROR')],
])(
  'an edit answered by %s, which may have applied, is read back before any second write',
  async (_name, firstAnswer) => {
    const session = await queueEdit();
    let first = true;
    fetchMock.mockImplementation(async (input) => {
      if (isOperationRequest(input) && first) {
        first = false;
        return firstAnswer();
      }
      if (pathOf(input) === THREAD_PATH) return Response.json(editedThread);
      return Response.json(applied);
    });

    renderOutbox();

    await waitFor(async () =>
      expect(await onlyRecord(session)).toMatchObject({
        status: 'unknown',
        unconfirmed: 'read-back',
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
    expect(requests().slice(0, 2)).toEqual([`PATCH ${EDIT_PATH}`, `GET ${THREAD_PATH}`]);
    expect(operationCalls()).toBe(1);
  },
);

test('a reply whose answer was lost is sent again unread, because its operation id makes the server answer with the reply it already has', async () => {
  const session = await queueReply();
  const operationId = (await onlyRecord(session))?.operation.operationId;
  expect(operationId).toMatch(/^[0-9a-f-]{36}$/i);
  fetchMock
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValue(Response.json(applied));

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', unconfirmed: 'resend' }),
  );
  expect(await screen.findByText(RESEND_TEXT)).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests()).toEqual([`POST ${REPLY_PATH}`, `POST ${REPLY_PATH}`]);
  expect(await sentOperationIds()).toEqual([operationId, operationId]);
});

test('an edit that may have applied while the account question opens is read back once the question is resolved', async () => {
  const session = await queueEdit();
  let sent = 0;
  fetchMock.mockImplementation(async (input) => {
    if (pathOf(input) === THREAD_PATH) return Response.json(editedThread);
    sent += 1;
    if (sent === 1) {
      reportBrainAccountChanged();
      return apiAnswer(500, 'INTERNAL_SERVER_ERROR');
    }
    return Response.json(applied);
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'blocked',
      unconfirmed: 'read-back',
    }),
  );
  reportBrainSessionRestored();

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests().slice(0, 2)).toEqual([`PATCH ${EDIT_PATH}`, `GET ${THREAD_PATH}`]);
  expect(operationCalls()).toBe(1);
});

test('an edit already waiting to be read back keeps that check when its read fails while the account question opens, so the next request after sign-in is a read, not a second write', async () => {
  const session = await queueEdit();
  const [record] = await listCommentOutbox(session);
  if (record === undefined) throw new Error('Expected a queued edit.');
  await updateCommentOutbox(session, record.operation.operationId, (current) => ({
    ...current,
    status: 'unknown',
    attempts: 1,
    unconfirmed: 'read-back',
  }));
  let reads = 0;
  fetchMock.mockImplementation(async (input) => {
    if (pathOf(input) !== THREAD_PATH) return Response.json(applied);
    reads += 1;
    if (reads === 1) {
      reportBrainAccountChanged();
      return apiAnswer(503, 'SERVICE_UNAVAILABLE');
    }
    return Response.json(editedThread);
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'blocked',
      unconfirmed: 'read-back',
    }),
  );
  expect(requests()).toEqual([`GET ${THREAD_PATH}`]);
  reportBrainSessionRestored();

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests()).toEqual([`GET ${THREAD_PATH}`, `GET ${THREAD_PATH}`]);
  expect(operationCalls()).toBe(0);
});

test('an unconfirmed reply whose thread does not carry it is kept as not on the server', async () => {
  const session = await queueReply();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockImplementation(async (input) => {
    if (isOperationRequest(input)) return Response.json({ id: 'message' });
    if (pathOf(input) !== THREAD_PATH) return notFound();
    return Response.json({
      ...appliedThread,
      messages: [{ id: 'someone-else', body: 'queued reply' }],
    });
  });

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ unconfirmed: 'read-back' }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', parked: 'absent' }),
  );
  expect(operationCalls()).toBe(1);
});

test('a queued comment removed while a batch is sending is never posted', async () => {
  const session = await queueReply();
  const secondDraft = await saveCommentDraft(
    session,
    {
      id: 'second',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: 'second reply', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'second', secondDraft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'second reply' },
  });
  const all = (await listCommentOutbox(session)).map((record) => record.operation.operationId);
  fetchMock.mockImplementation(async (input, init) => {
    const body = input instanceof Request ? await input.clone().text() : String(init?.body);
    const sending = (JSON.parse(body) as { idempotencyKey: string }).idempotencyKey;
    const other = all.find((id) => id !== sending);
    if (other !== undefined) await updateCommentOutbox(session, other, () => null);
    return Response.json(applied);
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(operationCalls()).toBe(1);
});

test('an unconfirmed comment whose check keeps failing leaves the automatic loop into a parked card that does not claim it was not posted', async () => {
  const session = await queueReply();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockImplementation(async (input) =>
    isOperationRequest(input)
      ? Response.json({ id: 'message' })
      : apiAnswer(503, 'SERVICE_UNAVAILABLE'),
  );

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ unconfirmed: 'read-back' }),
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let round = 0; round < 12; round += 1) {
      vi.setSystemTime(Date.now() + 61_000);
      await wakeAndSettle();
      if ((await onlyRecord(session))?.parked === 'retries') break;
    }
  } finally {
    vi.useRealTimers();
  }

  expect(await onlyRecord(session)).toMatchObject({
    status: 'unknown',
    parked: 'retries',
    unconfirmed: 'read-back',
    attempts: 8,
  });
  expect(await screen.findByText(/stopped checking/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
  expect(operationCalls()).toBe(1);
});

test('a refusal answered after the account changed and came back during the send is held, not marked failed', async () => {
  const session = await queueReply();
  let sent = 0;
  fetchMock.mockImplementation(async () => {
    sent += 1;
    if (sent > 1) return Response.json(applied);
    reportBrainAccountChanged();
    reportBrainSessionRestored();
    return apiAnswer(403, 'FORBIDDEN');
  });

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBe(2);
});

test('a comment refused with 401 after its eighth try waits for sign-in instead of being parked', async () => {
  const session = await queueReply();
  const [record] = await listCommentOutbox(session);
  if (record === undefined) throw new Error('Expected a queued comment.');
  await updateCommentOutbox(session, record.operation.operationId, (current) => ({
    ...current,
    status: 'unknown',
    attempts: 8,
    nextAttemptAt: Date.now(),
  }));
  fetchMock.mockResolvedValue(apiAnswer(401, 'UNAUTHORIZED'));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'blocked', lastStatus: 401 }),
  );
  expect((await onlyRecord(session))?.parked).toBeUndefined();
});

test('focus events while the API asks to wait send nothing more and do not use up the tries', async () => {
  const session = await queueReply();
  fetchMock.mockImplementation(async () =>
    apiAnswer(503, 'SERVICE_UNAVAILABLE', { 'retry-after': '30' }),
  );

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('unknown'));
  for (let round = 0; round < 9; round += 1) await wakeAndSettle();
  window.dispatchEvent(new Event('online'));
  await new Promise((resolve) => setTimeout(resolve, 250));

  expect(operationCalls()).toBe(1);
  expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', attempts: 1 });
  expect((await onlyRecord(session))?.parked).toBeUndefined();
});

test('focus events with no wait from the API send again without using up the tries', async () => {
  const session = await queueReply();
  fetchMock.mockImplementation(async () => apiAnswer(503, 'SERVICE_UNAVAILABLE'));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('unknown'));
  for (let round = 0; round < 9; round += 1) await wakeAndSettle();

  expect(operationCalls()).toBeGreaterThan(8);
  expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', attempts: 1 });
  expect((await onlyRecord(session))?.parked).toBeUndefined();
});

test.each([
  ['ten minutes', '600', 600_000],
  ['a month', '2592000', 2_592_000_000],
  ['a number too large to wait for', '9'.repeat(30), Number.MAX_SAFE_INTEGER],
])(
  'a Retry-After of %s holds the outbox for the whole wait, while no timer is set more than a minute ahead',
  async (_name, header, wait) => {
    const session = await queueReply();
    const timers = vi.spyOn(window, 'setTimeout');
    fetchMock.mockImplementation(async () =>
      apiAnswer(503, 'SERVICE_UNAVAILABLE', { 'retry-after': header }),
    );
    const sentAt = Date.now();

    render(<CommentOutboxCoordinator />);

    await waitFor(async () => expect((await onlyRecord(session))?.status).toBe('unknown'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    const holdEnds = await readCommentOutboxHold(session);
    const expectedEnd = Math.min(Number.MAX_SAFE_INTEGER, sentAt + wait);
    expect(holdEnds).toBeGreaterThanOrEqual(expectedEnd);
    expect(holdEnds - expectedEnd).toBeLessThan(5_000);
    expect((await onlyRecord(session))?.nextAttemptAt).toBeGreaterThanOrEqual(holdEnds);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    await wakeAndSettle();
    await wakeAndSettle();

    expect(timers.mock.calls.every(([, delay]) => (delay ?? 0) <= 60_000)).toBe(true);
    expect(operationCalls()).toBe(1);
    expect((await onlyRecord(session))?.attempts).toBe(1);
  },
);

async function queueReplyNamed(session: Awaited<ReturnType<typeof queueReply>>, id: string) {
  const draft = await saveCommentDraft(
    session,
    {
      id,
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: `${id} reply`, mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, id, draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: `${id} reply` },
  });
}

async function queueSecondReply(session: Awaited<ReturnType<typeof queueReply>>) {
  const secondDraft = await saveCommentDraft(
    session,
    {
      id: 'second',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: 'second reply', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'second', secondDraft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'second reply' },
  });
}

test('Try again sends a comment paused by a 401', async () => {
  const session = await queueReply();
  fetchMock.mockResolvedValueOnce(apiAnswer(401, 'UNAUTHORIZED'));
  fetchMock.mockResolvedValue(Response.json(applied));

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'blocked', lastStatus: 401 }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBe(2);
});

test('signing back in sends a comment paused by a 401', async () => {
  const session = await queueReply();
  fetchMock.mockResolvedValueOnce(apiAnswer(401, 'UNAUTHORIZED'));
  fetchMock.mockResolvedValue(Response.json(applied));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'blocked', lastStatus: 401 }),
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(operationCalls()).toBe(1);
  reportBrainAccountChanged();
  reportBrainSessionRestored();

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBe(2);
});

test('signing back in sends the paused comments until the API refuses one with 401 again', async () => {
  const session = await queueReply();
  await queueSecondReply(session);
  fetchMock.mockImplementation(async () => apiAnswer(401, 'UNAUTHORIZED'));

  render(<CommentOutboxCoordinator />);

  await waitFor(() => expect(operationCalls()).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const [paused] = (await listCommentOutbox(session)).filter(
    (record) => record.status === 'queued',
  );
  if (paused === undefined) throw new Error('Expected a comment held behind the 401.');
  await updateCommentOutbox(session, paused.operation.operationId, (current) => ({
    ...current,
    status: 'blocked',
    attempts: 1,
    lastStatus: 401,
  }));
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(operationCalls()).toBe(1);

  reportBrainAccountChanged();
  reportBrainSessionRestored();

  await waitFor(() => expect(operationCalls()).toBe(2));
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(operationCalls()).toBe(2);
});

async function queueCreate() {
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
      id: 'create',
      kind: 'text',
      docId: 'doc',
      value: { body: 'new comment', mentions: [], visibility: 'shared' },
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(session, 'create', draft.record.revision, {
    kind: 'create',
    operationId,
    clientCreatedAt: Date.now(),
    payload: {
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'new comment',
    },
  });
  return { session, operationId };
}

test('an edit whose attempt started but whose answer was never recorded is read back before any second write, in the next window once the first window has gone', async () => {
  const session = await queueEdit();
  fetchMock.mockImplementation((input) =>
    isOperationRequest(input) ? new Promise<Response>(() => {}) : Promise.resolve(notFound()),
  );

  const first = render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'attempting', attempts: 1 }),
  );
  await waitFor(() => expect(operationCalls()).toBe(1));
  first.unmount();
  expect((await onlyRecord(session))?.status).toBe('attempting');
  fetchMock.mockImplementation(async (input) =>
    pathOf(input) === THREAD_PATH ? Response.json(editedThread) : Response.json(applied),
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 91_000);

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests()).toEqual([`PATCH ${EDIT_PATH}`, `GET ${THREAD_PATH}`]);
});

test('a second window leaves alone an edit the first window is still sending: one request, one try, and no read-back that could find it missing', async () => {
  const session = await queueEdit();
  let answer: (response: Response) => void = () => {};
  fetchMock.mockImplementation((input) => {
    if (!isOperationRequest(input)) return Promise.resolve(notFound());
    const { promise, resolve } = Promise.withResolvers<Response>();
    answer = resolve;
    return promise;
  });

  render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(operationCalls()).toBe(1));
  render(<CommentOutboxCoordinator />);
  await wakeAndSettle();
  await wakeAndSettle();

  expect(requests()).toEqual([`PATCH ${EDIT_PATH}`]);
  expect(await onlyRecord(session)).toMatchObject({ status: 'attempting', attempts: 1 });

  answer(Response.json(applied));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests()).toEqual([`PATCH ${EDIT_PATH}`]);
});

test('an answer that arrives after the window lost its claim to a newer window is dropped, so it cannot overwrite the newer read-back', async () => {
  const session = await queueEdit();
  let answerPost: (response: Response) => void = () => {};
  let answerRead: (response: Response) => void = () => {};
  fetchMock.mockImplementation((input) => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    if (isOperationRequest(input)) answerPost = resolve;
    else answerRead = resolve;
    return promise;
  });

  render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(operationCalls()).toBe(1));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 91_000);
  render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(requests()).toEqual([`PATCH ${EDIT_PATH}`, `GET ${THREAD_PATH}`]));

  answerPost(apiAnswer(503, 'SERVICE_UNAVAILABLE'));
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect((await onlyRecord(session))?.status).toBe('attempting');
  answerRead(Response.json(editedThread));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests()).toEqual([`PATCH ${EDIT_PATH}`, `GET ${THREAD_PATH}`]);
});

test('a focus while a pass is sending runs another pass right after it', async () => {
  const session = await queueReply();
  const [waiting] = await listCommentOutbox(session);
  if (waiting === undefined) throw new Error('Expected a queued comment.');
  await updateCommentOutbox(session, waiting.operation.operationId, (current) => ({
    ...current,
    status: 'unknown',
    attempts: 1,
    nextAttemptAt: Date.now() + 600_000,
  }));
  await queueReplyNamed(session, 'due');
  let answerFirst: (response: Response) => void = () => {};
  fetchMock
    .mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      answerFirst = resolve;
      return promise;
    })
    .mockImplementation(async () => Response.json(applied));

  render(<CommentOutboxCoordinator />);
  await waitFor(() => expect(operationCalls()).toBe(1));
  window.dispatchEvent(new Event('focus'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  answerFirst(Response.json(applied));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(await sentOperationIds()).toContain(waiting.operation.operationId);
});

test('two windows working one outbox send each queued comment once and count one try for it', async () => {
  const session = await queueReply();
  await queueSecondReply(session);
  fetchMock.mockImplementation(() => new Promise<Response>(() => {}));

  render(<CommentOutboxCoordinator />);
  render(<CommentOutboxCoordinator />);

  await waitFor(() => expect(operationCalls()).toBe(2));
  window.dispatchEvent(new Event('focus'));
  await new Promise((resolve) => setTimeout(resolve, 300));

  expect(operationCalls()).toBe(2);
  expect(new Set(await sentOperationIds()).size).toBe(2);
  expect((await listCommentOutbox(session)).map((record) => record.attempts)).toEqual([1, 1]);
});

test.each([
  ['TOO_MANY_REQUESTS with Retry-After', 429, { 'retry-after': '30' }],
  ['SERVICE_UNAVAILABLE with Retry-After', 503, { 'retry-after': '30' }],
  ['TOO_MANY_REQUESTS without Retry-After', 429, {}],
])(
  'a %s answer holds every other queued comment, including one queued afterwards, without using a try',
  async (_name, status, headers) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const session = await queueReply();
    await queueSecondReply(session);
    fetchMock.mockImplementation(async () =>
      apiAnswer(status, status === 429 ? 'TOO_MANY_REQUESTS' : 'SERVICE_UNAVAILABLE', headers),
    );

    render(<CommentOutboxCoordinator />);

    await waitFor(async () =>
      expect((await listCommentOutbox(session)).some((record) => record.attempts === 1)).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    const answered = (await listCommentOutbox(session)).find((record) => record.attempts === 1);
    const holdEnds = await readCommentOutboxHold(session);
    expect(holdEnds - Date.now()).toBeGreaterThan('retry-after' in headers ? 25_000 : 0);
    expect(holdEnds).toBeLessThanOrEqual(answered?.nextAttemptAt ?? 0);
    expect(answered?.lastStatus).toBe(status);
    await queueReplyNamed(session, 'later');
    await wakeAndSettle();
    await wakeAndSettle();

    expect(operationCalls()).toBe(1);
    const held = (await listCommentOutbox(session)).filter(
      (record) => record.operation.operationId !== answered?.operation.operationId,
    );
    expect(held.filter((record) => record.attempts === 0)).toHaveLength(2);
    for (const record of held.filter((candidate) => candidate.attempts === 0))
      expect(record).toMatchObject({ status: 'queued', attempts: 0 });

    vi.setSystemTime(holdEnds + 1);
    fetchMock.mockImplementation(async () => Response.json(applied));
    await wakeAndSettle();
    await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
    expect(operationCalls()).toBe(4);
  },
);

test('an edit an earlier build already tried to send is read back before it is sent again', async () => {
  const session = await queueEdit();
  const [record] = await listCommentOutbox(session);
  if (record === undefined) throw new Error('Expected a queued edit.');
  await updateCommentOutbox(session, record.operation.operationId, (current) => {
    const { attemptMarkers: _markers, ...earlierBuild } = current;
    return { ...earlierBuild, status: 'unknown', attempts: 1, lastStatus: 504 };
  });
  fetchMock.mockImplementation(async (input) =>
    pathOf(input) === THREAD_PATH ? Response.json(editedThread) : Response.json(applied),
  );

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests()).toEqual([`GET ${THREAD_PATH}`]);
});

test('an edit this build sent and the API said it did not apply is sent again without a read-back', async () => {
  const session = await queueEdit();
  fetchMock
    .mockResolvedValueOnce(apiAnswer(503, 'SERVICE_UNAVAILABLE'))
    .mockImplementation(async (input) =>
      pathOf(input) === THREAD_PATH ? Response.json(editedThread) : Response.json(applied),
    );

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', attempts: 1 }),
  );
  expect((await onlyRecord(session))?.unconfirmed).toBeUndefined();
  window.dispatchEvent(new Event('focus'));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests()).toEqual([`PATCH ${EDIT_PATH}`, `PATCH ${EDIT_PATH}`]);
});

test('a resent reply that the API then refuses is read back instead of being sent again', async () => {
  const session = await queueReply();
  fetchMock
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(apiAnswer(404, 'NOT_FOUND'))
    .mockResolvedValue(notFound());

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', unconfirmed: 'resend' }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      status: 'unknown',
      unconfirmed: 'read-back',
      lastStatus: 404,
    }),
  );
  expect(await screen.findByText(UNCONFIRMED_TEXT)).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', parked: 'absent' }),
  );
  expect(requests()).toEqual([`POST ${REPLY_PATH}`, `POST ${REPLY_PATH}`, `GET ${THREAD_PATH}`]);
  expect((await onlyRecord(session))?.unconfirmed).toBeUndefined();
  expect(await screen.findByRole('button', { name: 'Remove' })).toBeTruthy();
});

test('a resent reply parked after its tries says OpenKnowledge stopped trying, not that it stopped checking', async () => {
  const session = await queueReply();
  fetchMock.mockImplementation(async () => apiAnswer(500, 'INTERNAL_SERVER_ERROR'));

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ unconfirmed: 'resend' }),
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let round = 0; round < 12; round += 1) {
      vi.setSystemTime(Date.now() + 61_000);
      await wakeAndSettle();
      if ((await onlyRecord(session))?.parked === 'retries') break;
    }
  } finally {
    vi.useRealTimers();
  }

  expect(await onlyRecord(session)).toMatchObject({ parked: 'retries', unconfirmed: 'resend' });
  expect(await screen.findByText(/stopped trying/)).toBeTruthy();
  expect(screen.queryByText(/stopped checking/)).toBeNull();
  expect(requests().every((request) => request === `POST ${REPLY_PATH}`)).toBe(true);
});

test('an edit whose eighth send may have applied is read back once before it is parked', async () => {
  const session = await queueEdit();
  const [record] = await listCommentOutbox(session);
  if (record === undefined) throw new Error('Expected a queued edit.');
  await updateCommentOutbox(session, record.operation.operationId, (current) => ({
    ...current,
    status: 'unknown',
    attempts: 8,
    nextAttemptAt: Date.now(),
  }));
  fetchMock.mockImplementation(async (input) =>
    pathOf(input) === THREAD_PATH
      ? apiAnswer(503, 'SERVICE_UNAVAILABLE')
      : apiAnswer(500, 'INTERNAL_SERVER_ERROR'),
  );

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ unconfirmed: 'read-back', attempts: 9 }),
  );
  expect((await onlyRecord(session))?.parked).toBeUndefined();
  expect(await screen.findByText(/edit was saved\. OpenKnowledge will check again/)).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({
      unconfirmed: 'read-back',
      parked: 'retries',
    }),
  );
  expect(requests()).toEqual([`PATCH ${EDIT_PATH}`, `GET ${THREAD_PATH}`]);
  expect(await screen.findByText(/edit was saved after several tries/)).toBeTruthy();
});

test('an unexpected error in one pass is reported and the next queued comment is still sent without any user event', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const session = await queueReply();
  await queueSecondReply(session);
  const failure = new Error('the thread list could not be refreshed');
  fixture.refresh.mockRejectedValueOnce(failure);
  fetchMock.mockImplementation(async () => Response.json(applied));

  render(<CommentOutboxCoordinator />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]), {
    timeout: 5000,
  });
  expect(operationCalls()).toBe(2);
  expect(errors).toHaveBeenCalledWith(
    '[comments] checking a posted comment against its list failed',
    expect.objectContaining({ stage: 'reconcile-read', error: failure }),
  );
});

test.each([
  ['a dropped connection', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a gateway page', async () => page(502, '<html>Bad gateway</html>')],
  ['an API 500', async () => apiAnswer(500, 'INTERNAL_SERVER_ERROR')],
])(
  'a create answered by %s is sent again with the same operation id and nothing read in between',
  async (_name, firstAnswer) => {
    const { session, operationId } = await queueCreate();
    let first = true;
    fetchMock.mockImplementation(async (input) => {
      if (!isOperationRequest(input)) return notFound();
      if (first) {
        first = false;
        return firstAnswer();
      }
      return Response.json(appliedThreadAs(operationId));
    });

    renderOutbox();

    await waitFor(async () =>
      expect(await onlyRecord(session)).toMatchObject({ unconfirmed: 'resend' }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
    expect(requests()).toEqual([`POST ${COMMENTS_PATH}`, `POST ${COMMENTS_PATH}`]);
    expect(await sentOperationIds()).toEqual([operationId, operationId]);
  },
);

test('a create whose success answer cannot be read is read back, not sent again', async () => {
  const { session, operationId } = await queueCreate();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock.mockImplementation(async (input) => {
    if (isOperationRequest(input)) return Response.json({});
    if (pathOf(input) === `${COMMENTS_PATH}/${createdThreadId(operationId)}`)
      return Response.json({ ...appliedThread, id: createdThreadId(operationId), messages: [] });
    return notFound();
  });

  renderOutbox();

  await waitFor(async () =>
    expect(await onlyRecord(session)).toMatchObject({ unconfirmed: 'read-back' }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(requests()).toEqual([
    `POST ${COMMENTS_PATH}`,
    `GET ${COMMENTS_PATH}/${createdThreadId(operationId)}`,
  ]);
});

test('an acknowledged reply remains visible while refresh is held and survives a failed refresh without resending', async () => {
  const session = await queueReply();
  const [record] = await listCommentOutbox(session);
  if (!record) throw new Error('Reply was not queued');
  const { promise: held, resolve: releaseRefresh } = Promise.withResolvers<void>();
  onTestFinished(() => releaseRefresh());
  const failure: import('./v1-store').CommentsSnapshot = {
    status: 'error',
    threads: [],
    refreshing: false,
    failure: { ok: false, source: 'client', reason: 'unavailable', status: null },
  };
  fixture.refresh.mockImplementation(async () => {
    await held;
    return failure;
  });
  fetchMock.mockResolvedValue(Response.json(applied));
  renderOutbox();
  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  expect(await screen.findByTestId(`comment-outbox-${record.operation.operationId}`)).toBeTruthy();
  expect((await listCommentOutbox(session))[0]?.status).toBe('confirmed');
  await act(async () => releaseRefresh());
  await waitFor(async () =>
    expect((await listCommentOutbox(session))[0]).toMatchObject({
      attempts: 1,
      lastStatus: null,
    }),
  );
  const reads = fixture.refresh.mock.calls.length;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 65_000);
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(fixture.refresh.mock.calls.length).toBeGreaterThan(reads));
  expect(operationCalls()).toBe(1);
  expect(await screen.findByTestId(`comment-outbox-${record.operation.operationId}`)).toBeTruthy();
  await waitFor(async () => expect((await listCommentOutbox(session))[0]?.attempts).toBe(2));
  fixture.refresh.mockImplementation(() => refreshedOutboxPosts(fixture.scope));
  vi.setSystemTime(Date.now() + 65_000);
  fireEvent(window, new Event('focus'));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(operationCalls()).toBe(1);
  await waitFor(() =>
    expect(screen.queryByTestId(`comment-outbox-${record.operation.operationId}`)).toBeNull(),
  );
});

test.each(['message', 'thread'])(
  'cleans up a confirmed reply when its %s was deleted before refresh',
  async (deleted) => {
    const session = await queueReply();
    fixture.refresh.mockResolvedValue({
      status: 'ready',
      threads: [],
      refreshing: false,
      failure: null,
    });
    fetchMock.mockImplementation(async (input) =>
      pathOf(input) === THREAD_PATH
        ? deleted === 'thread'
          ? notFound()
          : Response.json({ id: 'thread', messages: [] })
        : Response.json(applied),
    );
    renderOutbox();
    await waitFor(() => expect(operationCalls()).toBe(1));
    await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
    expect(operationCalls()).toBe(1);
    fixture.refresh.mockImplementation(() => refreshedOutboxPosts(fixture.scope));
  },
);
