import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import {
  type CommentOperation,
  type CommentThread,
  commentOperationTarget,
} from '@inkeep/openknowledge-core/comments-api';
import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: 'me', branch: 'main' },
  apply: vi.fn(),
  readMessages: vi.fn(),
  refresh: vi.fn(),
  release: vi.fn(),
}));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./v1-client', () => ({
  applyCommentOperation: fixture.apply,
  readCommentThread: vi.fn(),
  readCommentThreadMessages: fixture.readMessages,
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
  attachPendingCommentAnchor: () => 'marked',
  releasePendingCommentAnchor: fixture.release,
}));

import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
  updateCommentOutbox,
} from './comment-draft-repository';

type Session = Awaited<ReturnType<typeof openCommentDraftSession>>;

drainIndexedDbAfterEachTest();

const listed = {
  threads: [] as readonly CommentThread[],
  listeners: new Set<() => void>(),
};

function showListed(threads: readonly CommentThread[]): void {
  act(() => {
    listed.threads = threads;
    for (const listener of listed.listeners) listener();
  });
}

function ListedComments() {
  const threads = useSyncExternalStore(
    (listener) => {
      listed.listeners.add(listener);
      return () => listed.listeners.delete(listener);
    },
    () => listed.threads,
  );
  return (
    <CommentOutboxStatus
      docId="doc"
      threads={threads}
      threadIds={threads.map((thread) => thread.id)}
    />
  );
}

function renderPanel() {
  return renderWithI18n(
    <CommentOutboxProvider>
      <CommentOutboxCoordinator />
      <ListedComments />
    </CommentOutboxProvider>,
  );
}

function thread(threadId: string, body: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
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
        id: 'message-1',
        threadId,
        createdBy: { userId: 'me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body,
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function ready(threads: readonly CommentThread[]): CommentsSnapshot {
  return { status: 'ready', threads, refreshing: false, failure: null };
}

function failedRead(): CommentsSnapshot {
  return {
    status: 'error',
    threads: [],
    refreshing: false,
    failure: { ok: false, reason: 'unavailable', status: 503, source: 'api' },
  };
}

function holdReads(): { readonly settle: (snapshot: CommentsSnapshot) => void } {
  const held: Array<(snapshot: CommentsSnapshot) => void> = [];
  fixture.refresh.mockImplementation(
    () => new Promise<CommentsSnapshot>((resolve) => held.push(resolve)),
  );
  onTestFinished(() => {
    for (const resolve of held.splice(0)) resolve(ready([]));
  });
  return {
    settle: (snapshot) => {
      for (const resolve of held.splice(0)) resolve(snapshot);
    },
  };
}

async function openSession(): Promise<Session> {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID(),
    principalId: 'me',
    branch: 'main',
  };
  return openCommentDraftSession(fixture.scope);
}

async function queue(
  session: Session,
  operation: CommentOperation,
  kind: 'text' | 'edit',
): Promise<string> {
  const draftId = `${kind}-${operation.operationId}`;
  const draft = await saveCommentDraft(
    session,
    {
      id: draftId,
      kind,
      docId: 'doc',
      ...(operation.kind === 'edit'
        ? { threadId: operation.threadId, messageId: operation.messageId }
        : {}),
      value: { body: operation.payload.body, mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, draftId, draft.record.revision, operation);
  return operation.operationId;
}

function create(body: string): CommentOperation {
  return {
    kind: 'create',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    payload: {
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      target: { kind: 'document' },
      visibility: 'shared',
      body,
    },
  };
}

function edit(body: string): CommentOperation {
  return {
    kind: 'edit',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread-1',
    messageId: 'message-1',
    payload: { body },
  };
}

function appliedAs(threadId: string, body: string) {
  return { ok: true, value: { state: 'applied', thread: thread(threadId, body) } };
}

beforeEach(() => {
  listed.threads = [];
});

afterEach(() => {
  cleanup();
  fixture.apply.mockReset();
  fixture.readMessages.mockReset();
  fixture.refresh.mockReset();
  fixture.release.mockReset();
  vi.restoreAllMocks();
});

test('a posted comment stays on screen while its list read is held and leaves once the list shows it', async () => {
  const session = await openSession();
  const reads = holdReads();
  const operationId = await queue(session, create('first thoughts'), 'text');
  fixture.apply.mockResolvedValue(appliedAs('thread-new', 'first thoughts'));

  renderPanel();

  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  expect(await listCommentOutbox(session)).toMatchObject([
    { status: 'confirmed', threadId: 'thread-new' },
  ]);
  expect(screen.getByTestId(`comment-outbox-${operationId}`).textContent).toContain(
    'first thoughts',
  );

  showListed([thread('thread-new', 'first thoughts')]);
  reads.settle(ready([thread('thread-new', 'first thoughts')]));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();
});

test('a comment the list shows before its post is answered is shown once, by the list', async () => {
  const session = await openSession();
  const operation = create('listed before answered');
  const operationId = await queue(session, operation, 'text');
  const { threadId } = commentOperationTarget(operation);
  const answer = Promise.withResolvers<ReturnType<typeof appliedAs>>();
  fixture.apply.mockReturnValue(answer.promise);
  onTestFinished(() => answer.resolve(appliedAs(threadId, 'listed before answered')));
  fixture.refresh.mockResolvedValue(ready([thread(threadId, 'listed before answered')]));

  renderPanel();

  await waitFor(() => expect(fixture.apply).toHaveBeenCalled());
  expect(screen.getByTestId(`comment-outbox-${operationId}`).textContent).toContain(
    'listed before answered',
  );

  showListed([thread(threadId, 'listed before answered')]);

  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();
  answer.resolve(appliedAs(threadId, 'listed before answered'));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();
});

test.each([
  {
    state: 'stopped retrying',
    settled: { status: 'unknown', parked: 'retries', unconfirmed: 'resend', attempts: 8 },
    control: 'Dismiss',
  },
  { state: 'failed', settled: { status: 'failed', attempts: 1 }, control: 'Remove' },
] as const)(
  'a create that $state keeps its card and controls when the list shows its thread',
  async ({ settled, control }) => {
    const session = await openSession();
    const operation = create('answer was lost');
    const operationId = await queue(session, operation, 'text');
    await updateCommentOutbox(session, operationId, (record) => ({
      ...record,
      ...settled,
      lastStatus: null,
    }));
    showListed([thread(commentOperationTarget(operation).threadId, 'answer was lost')]);

    renderPanel();

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(card.textContent).toContain('answer was lost');
    expect(within(card).getByRole('button', { name: control })).toBeTruthy();
    expect(fixture.apply).not.toHaveBeenCalled();
  },
);

test('a posted comment stays on screen when its list read fails', async () => {
  const session = await openSession();
  const reads = holdReads();
  const operationId = await queue(session, create('still here'), 'text');
  fixture.apply.mockResolvedValue(appliedAs('thread-new', 'still here'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  renderPanel();

  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  reads.settle(failedRead());

  await waitFor(async () =>
    expect((await listCommentOutbox(session))[0]).toMatchObject({
      status: 'confirmed',
      lastStatus: 503,
    }),
  );
  expect(screen.getByTestId(`comment-outbox-${operationId}`).textContent).toContain('still here');
});

test('a posted comment whose list read needs sign-in says it was posted and keeps its text', async () => {
  const session = await openSession();
  const reads = holdReads();
  const operationId = await queue(session, create('kept for later'), 'text');
  fixture.apply.mockResolvedValue(appliedAs('thread-new', 'kept for later'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  renderPanel();

  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  reads.settle({
    status: 'error',
    threads: [],
    refreshing: false,
    failure: { ok: false, reason: 'unauthenticated', status: 401, source: 'api' },
  });

  const card = await screen.findByTestId(`comment-outbox-${operationId}`);
  await waitFor(() =>
    expect(card.textContent).toContain(
      'Your comment was posted. Sign in, then choose Try again to refresh this view. Your text is kept here.',
    ),
  );
  expect(card.textContent).toContain('kept for later');
  expect(await listCommentOutbox(session)).toMatchObject([
    { status: 'confirmed', parked: 'retries', lastStatus: 401 },
  ]);
});

test('a saved edit stays on screen until the list carries the new text', async () => {
  const session = await openSession();
  const reads = holdReads();
  showListed([thread('thread-1', 'old text')]);
  const operationId = await queue(session, edit('new text'), 'edit');
  fixture.apply.mockResolvedValue(appliedAs('thread-1', 'new text'));

  renderPanel();

  await waitFor(() => expect(fixture.refresh).toHaveBeenCalledTimes(1));
  expect(await listCommentOutbox(session)).toMatchObject([{ status: 'confirmed' }]);
  expect(screen.getByTestId(`comment-outbox-${operationId}`).textContent).toContain('new text');

  fixture.readMessages.mockResolvedValue({
    ok: true,
    value: { id: 'thread-1', messages: [{ id: 'message-1', body: 'new text' }] },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  reads.settle(ready([thread('thread-1', 'old text')]));

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([
      { status: 'confirmed', lastStatus: 200 },
    ]),
  );
  expect(screen.getByTestId(`comment-outbox-${operationId}`).textContent).toContain('new text');

  await waitFor(() => expect(fixture.refresh).toHaveBeenCalledTimes(2), { timeout: 5000 });
  showListed([thread('thread-1', 'new text')]);
  reads.settle(ready([thread('thread-1', 'new text')]));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();
});

test('a posted check that fails is logged with its comment and tried again later', async () => {
  const session = await openSession();
  const failure = new Error('the list could not be read');
  fixture.refresh.mockRejectedValueOnce(failure);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const operationId = await queue(session, create('checked again'), 'text');
  fixture.apply.mockResolvedValue(appliedAs('thread-new', 'checked again'));

  renderPanel();

  await waitFor(() =>
    expect(errors).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ operationId, kind: 'create', failures: 1, error: failure }),
    ),
  );
  fixture.refresh.mockResolvedValue(ready([thread('thread-new', 'checked again')]));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]), {
    timeout: 5000,
  });
});

async function whileTheClockStands(check: () => void, budgetMs = 3_000): Promise<void> {
  const until = performance.now() + budgetMs;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (performance.now() > until) throw error;
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
  }
}

test('a failing posted check does not push back another comment’s earlier retry', async () => {
  const session = await openSession();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const posted = await queue(session, create('check keeps failing'), 'text');
  await updateCommentOutbox(session, posted, (record) => ({
    ...record,
    status: 'confirmed',
    threadId: 'thread-posted',
    lastStatus: 200,
  }));
  const waiting = await queue(session, create('due shortly'), 'text');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await updateCommentOutbox(session, waiting, (record) => ({
    ...record,
    status: 'unknown',
    attempts: 1,
    lastStatus: 503,
    nextAttemptAt: Date.now() + 2_500,
  }));
  fixture.refresh.mockImplementation(
    () =>
      new Promise<CommentsSnapshot>((_resolve, reject) =>
        setTimeout(() => reject(new Error('the list could not be read')), 2_000),
      ),
  );
  fixture.apply.mockImplementation(async (operation: CommentOperation) =>
    appliedAs(`thread-${operation.operationId}`, operation.payload.body),
  );

  const timers = vi.spyOn(window, 'setTimeout');
  const armedAfterCheckStarted = () => {
    const delays = timers.mock.calls.map(([, delay]) => delay ?? 0);
    const checkTimer = delays.indexOf(2_000);
    return checkTimer >= 0 && delays.slice(checkTimer + 1).some((delay) => delay > 2_000);
  };

  renderPanel();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await whileTheClockStands(() => expect(armedAfterCheckStarted()).toBe(true));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_100);
  });
  await whileTheClockStands(() => expect(errors).toHaveBeenCalled());
  expect(fixture.apply).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });
  await whileTheClockStands(() =>
    expect(
      fixture.apply.mock.calls.map(([operation]: [CommentOperation]) => operation.operationId),
    ).toEqual([waiting]),
  );
});

test('a second comment is sent while the first comment’s list read is still held', async () => {
  const session = await openSession();
  holdReads();
  const first = await queue(session, create('first'), 'text');
  fixture.apply.mockImplementation(async (operation: CommentOperation) =>
    appliedAs(`thread-${operation.operationId}`, operation.payload.body),
  );

  renderPanel();

  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  const second = await queue(session, create('second'), 'text');

  await waitFor(() =>
    expect(
      fixture.apply.mock.calls.map(([operation]: [CommentOperation]) => operation.operationId),
    ).toEqual([first, second]),
  );
  expect(screen.getByTestId(`comment-outbox-${first}`)).toBeTruthy();
});

test('each step of a comment from claim to listing is reported with the state it entered', async () => {
  const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];
  vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (name: string, options?: SpanOptions) => {
      spans.push({ name, attributes: options?.attributes });
      return {
        end: () => undefined,
        isRecording: () => true,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      } as unknown as Span;
    },
  } as unknown as Tracer);
  const session = await openSession();
  const reads = holdReads();
  await queue(session, create('traced'), 'text');
  fixture.apply
    .mockResolvedValueOnce({ ok: false, reason: 'unreachable', status: null, source: 'transport' })
    .mockResolvedValueOnce(appliedAs('thread-traced', 'traced'));

  renderPanel();

  await waitFor(async () => expect((await listCommentOutbox(session))[0]?.status).toBe('unknown'));
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  reads.settle(ready([thread('thread-traced', 'traced')]));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));

  const steps = spans
    .filter((span) => span.name === 'ok.comments.outbox_record.transition')
    .map(({ attributes }) => [attributes?.trigger, attributes?.from, attributes?.to]);
  expect(steps).toEqual([
    ['claimed', 'opened', 'claimed'],
    ['sent', 'claimed', 'sending'],
    ['deferred', 'sending', 'waiting:unanswered'],
    ['claimed', 'waiting:unanswered', 'claimed'],
    ['sent', 'claimed', 'sending'],
    ['applied', 'sending', 'posted:list'],
    ['listed', 'posted:list', 'listed'],
  ]);
});

test('a pass held by an offline browser is reported as gated', async () => {
  const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];
  vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (name: string, options?: SpanOptions) => {
      spans.push({ name, attributes: options?.attributes });
      return {
        end: () => undefined,
        isRecording: () => true,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      } as unknown as Span;
    },
  } as unknown as Tracer);
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => online.mockRestore());
  window.dispatchEvent(new Event('offline'));
  const session = await openSession();
  await queue(session, create('offline'), 'text');

  renderPanel();

  await waitFor(() =>
    expect(
      spans
        .filter((span) => span.name === 'ok.comments.outbox_scheduler.transition')
        .map(({ attributes }) => attributes?.to),
    ).toContain('gated:offline'),
  );
  expect(fixture.apply).not.toHaveBeenCalled();
});

test('a posted comment the server no longer has is removed as gone, not as listed, and logged', async () => {
  const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];
  vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (name: string, options?: SpanOptions) => {
      spans.push({ name, attributes: options?.attributes });
      return {
        end: () => undefined,
        isRecording: () => true,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      } as unknown as Span;
    },
  } as unknown as Tracer);
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const session = await openSession();
  const operationId = await queue(session, create('deleted elsewhere'), 'text');
  fixture.apply.mockResolvedValue(appliedAs('thread-new', 'deleted elsewhere'));
  fixture.refresh.mockResolvedValue(ready([]));
  fixture.readMessages.mockResolvedValue({
    ok: false,
    reason: 'not-found',
    status: 404,
    source: 'api',
  });

  renderPanel();

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(warnings).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ operationId, kind: 'create', reason: 'not-found' }),
  );
  expect(
    spans
      .filter((span) => span.name === 'ok.comments.outbox_record.transition')
      .map(({ attributes }) => attributes?.to)
      .at(-1),
  ).toBe('gone');
});

test('a posted comment another tab already removed is not reported as gone by this tab', async () => {
  const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];
  vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (name: string, options?: SpanOptions) => {
      spans.push({ name, attributes: options?.attributes });
      return {
        end: () => undefined,
        isRecording: () => true,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      } as unknown as Span;
    },
  } as unknown as Tracer);
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const session = await openSession();
  const reads = holdReads();
  const operationId = await queue(session, create('removed elsewhere'), 'text');
  fixture.apply.mockResolvedValue(appliedAs('thread-new', 'removed elsewhere'));
  fixture.readMessages.mockResolvedValue({
    ok: false,
    reason: 'not-found',
    status: 404,
    source: 'api',
  });

  renderPanel();

  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  await updateCommentOutbox(session, operationId, () => null);
  reads.settle(ready([]));

  await waitFor(() => expect(fixture.release).toHaveBeenCalledWith(operationId));
  expect(warnings).not.toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ operationId, reason: 'not-found' }),
  );
  expect(
    spans
      .filter((span) => span.name === 'ok.comments.outbox_record.transition')
      .map(({ attributes }) => attributes?.to),
  ).not.toContain('gone');
  expect(fixture.release).toHaveBeenCalledTimes(1);
});

test('a posted edit the server replaced with later text is removed and logged as replaced, not absent', async () => {
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const session = await openSession();
  const operationId = await queue(session, edit('my edit'), 'edit');
  fixture.apply.mockResolvedValue(appliedAs('thread-1', 'my edit'));
  fixture.refresh.mockResolvedValue(ready([thread('thread-1', 'a later edit')]));
  fixture.readMessages.mockResolvedValue({
    ok: true,
    value: { id: 'thread-1', messages: [{ id: 'message-1', body: 'a later edit' }] },
  });

  renderPanel();

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(warnings).toHaveBeenCalledWith(
    expect.stringContaining('replaced'),
    expect.objectContaining({ operationId, kind: 'edit' }),
  );
  expect(warnings).not.toHaveBeenCalledWith(
    expect.stringContaining('no longer on the server'),
    expect.anything(),
  );
});
