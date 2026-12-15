import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  screen,
  waitFor,
} from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: 'me', branch: 'main' },
  mintsPrefixed: false,
  servesPrefixed: false,
}));
vi.mock('@inkeep/openknowledge-core/comments-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/comments-api')>();
  const { resourceIdFromUuid } = await import('@inkeep/openknowledge-core/resource-ids');
  return {
    ...actual,
    commentOperationTarget: (operation: Parameters<typeof actual.commentOperationTarget>[0]) => {
      const target = actual.commentOperationTarget(operation);
      if (operation.kind !== 'reply') return target;
      return {
        ...target,
        messageId: fixture.mintsPrefixed
          ? resourceIdFromUuid('commentMessage', operation.operationId)
          : operation.operationId,
      };
    },
  };
});
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./v1-lifecycle', () => ({
  attachPendingCommentAnchor: () => false,
  releasePendingCommentAnchor: () => {},
}));

vi.mock('./comment-draft-repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./comment-draft-repository')>();
  return {
    ...actual,
    listCommentOutbox: vi.fn(actual.listCommentOutbox),
    claimCommentOutbox: vi.fn(actual.claimCommentOutbox),
  };
});
vi.mock('./v1-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./v1-client')>();
  return { ...actual, listCommentThreads: vi.fn(actual.listCommentThreads) };
});

import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  beginBrainSessionSignOut,
  cancelBrainSessionSignOut,
  reportBrainSessionRestored,
} from '@/lib/brain-session-ended';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus, useThreadOutbox } from './CommentOutboxStatus';
import {
  claimCommentOutbox,
  listCommentOutbox as coordinatorListCommentOutbox,
  enqueueCommentOperation,
  openCommentDraftSession,
  saveCommentDraft,
  updateCommentOutbox,
} from './comment-draft-repository';
import { setCommentsAvailable } from './provider';
import { listCommentThreads } from './v1-client';

const { listCommentOutbox } = await vi.importActual<typeof import('./comment-draft-repository')>(
  './comment-draft-repository',
);

import { currentCommentsScope, refreshCommentThreads, useCommentThreads } from './v1-store';

drainIndexedDbAfterEachTest();

let base = '/v1/brains/local/comments';
const replyText = 'The acknowledged reply must stay visible';
const fetchMock = vi.fn<typeof fetch>();
let messageId = '';
let posted = false;
let staleBrain = false;
let listFailure: number | null = null;
let threadReads = 0;
const lists: (string | null)[] = [];

function thread(withReply: boolean): CommentThread {
  return {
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
        id: 'root',
        threadId: 'thread',
        createdBy: { userId: 'me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'The original comment',
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
      ...(withReply
        ? [
            {
              brainId: FIXTURE_BRAIN_ID,
              documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
              id: fixture.servesPrefixed
                ? resourceIdFromUuid('commentMessage', messageId)
                : messageId,
              threadId: 'thread',
              createdBy: { userId: 'me', name: '', image: null, email: '' },
              actor: null,
              resolvedDocuments: [],
              resolvedMentions: [],
              body: replyText,
              createdAt: new Date(2).toISOString(),
              updatedAt: null,
            },
          ]
        : []),
    ],
  };
}

function ThreadView({ item }: { item: CommentThread }) {
  const card = useRef<HTMLElement>(null);
  const pending = useThreadOutbox(item, { focusFallback: card, reservesEditControl: false });
  return (
    <article ref={card}>
      <ol ref={pending.trackFocus}>
        {item.messages.map((message) => (
          <li key={message.id}>{message.body}</li>
        ))}
        {pending.replies}
      </ol>
    </article>
  );
}

function View({ docId }: { docId: string | null }) {
  const snapshot = useCommentThreads(docId);
  return (
    <section data-testid={docId ?? 'project'}>
      {snapshot.threads.map((item) => (
        <ThreadView key={item.id} item={item} />
      ))}
    </section>
  );
}

function Application({ brain = false, comments = true }: { brain?: boolean; comments?: boolean }) {
  return (
    <CommentOutboxProvider>
      <CommentOutboxCoordinator />
      {comments ? (
        <View docId="doc_01m7p56r9wf3jtg6dpvx1et013" />
      ) : (
        <CommentOutboxStatus docId="doc_01m7p56r9wf3jtg6dpvx1et013" />
      )}
      {brain && <View docId={null} />}
    </CommentOutboxProvider>
  );
}

async function completedReconciliationPass(after = 0) {
  const reads = vi.mocked(coordinatorListCommentOutbox);
  await waitFor(() => expect(reads.mock.results.length).toBeGreaterThanOrEqual(after + 3));
  await Promise.all(reads.mock.results.slice(after, after + 3).map((result) => result.value));
}

async function mountPausedApplication(app: RenderResult) {
  app.unmount();
  const reads = vi.mocked(coordinatorListCommentOutbox);
  let pending = -1;
  while (pending !== reads.mock.results.length) {
    pending = reads.mock.results.length;
    await Promise.all(reads.mock.results.map((result) => result.value));
  }
  reads.mockClear();
  const paused = renderWithI18n(<Application comments={false} />);
  await completedReconciliationPass();
  return paused;
}

async function queueReply() {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: currentCommentsScope(null).workspaceId ?? crypto.randomUUID(),
    principalId: 'me',
    branch: 'main',
  };
  const session = await openCommentDraftSession(fixture.scope);
  const draft = await saveCommentDraft(
    session,
    {
      id: 'reply',
      kind: 'reply',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      threadId: 'thread',
      value: { body: replyText, mentions: [] },
    },
    null,
  );
  messageId = crypto.randomUUID();
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId: messageId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: replyText },
  });
  return session;
}

beforeEach(async () => {
  fixture.mintsPrefixed = false;
  fixture.servesPrefixed = false;
  vi.mocked(coordinatorListCommentOutbox).mockClear();
  vi.mocked(claimCommentOutbox).mockClear();
  vi.mocked(listCommentThreads).mockClear();
  base = '/v1/brains/local/comments';
  posted = false;
  staleBrain = false;
  listFailure = null;
  threadReads = 0;
  lists.length = 0;
  setBrowserBrainId(null);
  setCommentsAvailable(true);
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input.clone() : new Request(input, init);
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === `${base}/thread/messages`) {
      expect(await request.json()).toEqual({ idempotencyKey: messageId, body: replyText });
      posted = true;
      return Response.json({ id: messageId, threadId: 'thread' });
    }
    if (url.pathname === base) {
      const docId = url.searchParams.get('documentId');
      lists.push(docId);
      if (listFailure !== null)
        return Response.json(
          {
            defined: false,
            code: listFailure === 401 ? 'UNAUTHORIZED' : 'SERVICE_UNAVAILABLE',
            message: 'Unavailable',
          },
          { status: listFailure },
        );
      return Response.json({
        items: [thread(posted && !(staleBrain && docId === null))],
        nextCursor: null,
      });
    }
    threadReads += 1;
    return Response.json(thread(posted));
  });
  await refreshCommentThreads({ workspaceId: crypto.randomUUID(), docId: 'reset' });
  lists.length = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  reportBrainSessionRestored();
});

test('a confirmed reply keeps its text in a stale brain list while the document list and server already contain it', async () => {
  const session = await queueReply();
  staleBrain = true;
  renderWithI18n(<Application brain />);
  await waitFor(() => expect(threadReads).toBeGreaterThan(0));
  await waitFor(async () => {
    const [record] = await listCommentOutbox(session);
    expect(record?.claim).toBeUndefined();
    expect(screen.getAllByText(replyText)).toHaveLength(2);
    expect(record?.status).toBe('confirmed');
    expect(record?.nextAttemptAt).toBeGreaterThan(Date.now());
  });

  staleBrain = false;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 120_000);
  window.dispatchEvent(new Event('focus'));

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(screen.getAllByText(replyText)).toHaveLength(2);
  expect(
    fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/thread/messages')),
  ).toHaveLength(1);
});

test.each([
  { mints: 'UUID', serves: 'prefixed', mintsPrefixed: false, servesPrefixed: true },
  { mints: 'prefixed', serves: 'UUID', mintsPrefixed: true, servesPrefixed: false },
  { mints: 'prefixed', serves: 'prefixed', mintsPrefixed: true, servesPrefixed: true },
])(
  'a confirmed reply is recognised in the server thread when this build derives its message id in the $mints form and the server names it in the $serves form',
  async ({ mintsPrefixed, servesPrefixed }) => {
    fixture.mintsPrefixed = mintsPrefixed;
    fixture.servesPrefixed = servesPrefixed;
    const session = await queueReply();
    staleBrain = true;
    renderWithI18n(<Application brain />);
    await waitFor(() => expect(threadReads).toBeGreaterThan(0));
    await waitFor(async () => {
      const [record] = await listCommentOutbox(session);
      expect(record?.claim).toBeUndefined();
      expect(record?.status).toBe('confirmed');
      expect(record?.nextAttemptAt).toBeGreaterThan(Date.now());
      expect(screen.getAllByText(replyText)).toHaveLength(2);
    });

    staleBrain = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 120_000);
    window.dispatchEvent(new Event('focus'));

    await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
    expect(screen.getAllByText(replyText)).toHaveLength(2);
  },
);

async function confirmedReply() {
  const session = await queueReply();
  posted = true;
  await updateCommentOutbox(session, messageId, (record) => ({
    ...record,
    status: 'confirmed',
    threadId: 'thread',
    attempts: 0,
    lastStatus: 200,
  }));
  return session;
}

test('confirmed reply refresh failures stop after a shared bounded budget without resending or losing the text', async () => {
  const session = await confirmedReply();
  posted = false;
  await refreshCommentThreads(currentCommentsScope('doc_01m7p56r9wf3jtg6dpvx1et013'));
  posted = true;
  listFailure = 503;
  vi.useFakeTimers({ toFake: ['Date'] });

  const coordinatorReads = vi.mocked(coordinatorListCommentOutbox);
  const implementation = coordinatorReads.getMockImplementation();
  if (implementation === undefined) throw new Error('missing list implementation');
  onTestFinished(() => {
    coordinatorReads.mockImplementation(implementation);
  });
  let targetAttempt = 1;
  let resolveTarget: (() => void) | undefined;
  coordinatorReads.mockImplementation(async (...args) => {
    const result = await implementation(...args);
    if (result[0]?.attempts === targetAttempt && result[0]?.claim === undefined) {
      const resolve = resolveTarget;
      resolveTarget = undefined;
      resolve?.();
    }
    return result;
  });
  const waitForAttempt = (attempt: number) => {
    targetAttempt = attempt;
    const { promise, resolve } = Promise.withResolvers<void>();
    resolveTarget = resolve;
    return promise;
  };
  const firstAttempt = waitForAttempt(1);
  const app = renderWithI18n(<Application />);
  await firstAttempt;
  expect((await listCommentOutbox(session))[0]).toMatchObject({
    status: 'confirmed',
    attempts: 1,
    lastStatus: 503,
  });
  for (let attempt = 2; attempt <= 8; attempt += 1) {
    const nextAttempt = waitForAttempt(attempt);
    vi.setSystemTime(Date.now() + 65_000);
    await act(async () => window.dispatchEvent(new Event('focus')));
    await nextAttempt;
    expect((await listCommentOutbox(session))[0]?.attempts).toBe(attempt);
  }
  expect(await listCommentOutbox(session)).toMatchObject([
    { status: 'confirmed', attempts: 8, parked: 'retries', lastStatus: 503 },
  ]);
  expect(await screen.findByText(replyText)).toBeTruthy();
  await mountPausedApplication(app);
  const requests = fetchMock.mock.calls.length;
  const reads = vi.mocked(coordinatorListCommentOutbox).mock.results.length;
  vi.setSystemTime(Date.now() + 600_000);
  window.dispatchEvent(new Event('focus'));
  await completedReconciliationPass(reads);
  expect(fetchMock.mock.calls.length).toBe(requests);
  expect(
    fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/thread/messages')),
  ).toEqual([]);
});

test('a confirmed reply waits without network polling until a relevant comment view is loaded', async () => {
  const session = await confirmedReply();
  fetchMock.mockClear();
  const app = renderWithI18n(
    <CommentOutboxProvider>
      <CommentOutboxCoordinator />
      <CommentOutboxStatus docId="doc_01m7p56r9wf3jtg6dpvx1et013" />
    </CommentOutboxProvider>,
  );
  await screen.findByText(replyText);
  await completedReconciliationPass();
  expect((await listCommentOutbox(session))[0]?.status).toBe('confirmed');
  expect(fetchMock).not.toHaveBeenCalled();

  app.rerender(<Application />);

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(screen.getByText(replyText)).toBeTruthy();
  expect(lists).toEqual(['doc_01m7p56r9wf3jtg6dpvx1et013', 'doc_01m7p56r9wf3jtg6dpvx1et013']);
});

test('a posted reply refused during refresh tells the user to sign in and retry without reposting', async () => {
  const session = await confirmedReply();
  posted = false;
  await refreshCommentThreads(currentCommentsScope('doc_01m7p56r9wf3jtg6dpvx1et013'));
  posted = true;
  listFailure = 401;
  const app = renderWithI18n(<Application />);

  await waitFor(async () =>
    expect((await listCommentOutbox(session))[0]).toMatchObject({
      status: 'confirmed',
      lastStatus: 401,
      parked: 'retries',
      attempts: 1,
    }),
  );
  expect(await screen.findByText(replyText)).toBeTruthy();
  const paused = await mountPausedApplication(app);
  expect((await screen.findAllByRole('status'))[0]?.textContent).toContain(
    'Your reply was posted. Sign in, then choose Try again to refresh this view. Your text is kept here.',
  );
  const before = fetchMock.mock.calls.length;
  let reads = vi.mocked(coordinatorListCommentOutbox).mock.results.length;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 65_000);
  window.dispatchEvent(new Event('focus'));
  await completedReconciliationPass(reads);
  expect(fetchMock.mock.calls.length).toBe(before);

  listFailure = null;
  reads = vi.mocked(coordinatorListCommentOutbox).mock.results.length;
  beginBrainSessionSignOut();
  cancelBrainSessionSignOut();
  await completedReconciliationPass(reads);
  expect(fetchMock.mock.calls.length).toBe(before);
  expect((await listCommentOutbox(session))[0]?.parked).toBe('retries');
  paused.rerender(<Application />);
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(
    fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/thread/messages')),
  ).toEqual([]);
});

test('closing the comment view stops invalidation reads while its coordinator remains mounted', async () => {
  const session = await queueReply();
  const app = renderWithI18n(<Application />);
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(screen.getByText(replyText)).toBeTruthy();
  const reader = vi.mocked(listCommentThreads);
  const mounted = reader.mock.results.length;
  await act(async () => emitDocumentsChanged(['comments']));
  await waitFor(() => expect(reader.mock.results.length).toBeGreaterThan(mounted));
  await Promise.all(reader.mock.results.map((result) => result.value));
  app.rerender(<Application comments={false} />);
  const before = reader.mock.results.length;

  await act(async () => emitDocumentsChanged(['comments']));

  expect(reader.mock.results.length).toBe(before);
});

test('two coordinators share one durable reconciliation claim before the list read completes', async () => {
  const session = await confirmedReply();
  posted = false;
  const reader = vi.mocked(listCommentThreads);
  const tree = (coordinators: boolean) => (
    <CommentOutboxProvider>
      <View docId="doc_01m7p56r9wf3jtg6dpvx1et013" />
      {coordinators && <CommentOutboxCoordinator />}
      {coordinators && <CommentOutboxCoordinator />}
    </CommentOutboxProvider>
  );
  const app = renderWithI18n(tree(false));
  await screen.findByText('The original comment');
  await Promise.all(reader.mock.results.map((result) => result.value));
  posted = true;
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  onTestFinished(() => release());
  const answer = fetchMock.getMockImplementation();
  if (answer === undefined) throw new Error('HTTP fixture was not installed');
  fetchMock.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname === base) await held;
    return answer(input, init);
  });
  const claims = vi.mocked(claimCommentOutbox);
  const before = reader.mock.results.length;
  app.rerender(tree(true));

  await waitFor(() => expect(claims.mock.results.length).toBeGreaterThanOrEqual(2));
  const decisions = await Promise.all(
    claims.mock.results.slice(0, 2).map((result) => result.value),
  );
  expect(decisions.filter((record) => record !== null)).toHaveLength(1);
  await waitFor(() => expect(reader.mock.results.length - before).toBe(1));
  await waitFor(async () => {
    const [record] = await listCommentOutbox(session);
    expect(record?.attempts).toBe(1);
    expect(record?.status).toBe('confirmed');
    expect(record?.claim?.holder).toBeTruthy();
  });
  await act(async () => release());
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(screen.getByText(replyText)).toBeTruthy();
});

test('a coordinator that unmounts while its list read is out releases the durable claim once the read settles, keeping the reply queued', async () => {
  const session = await confirmedReply();
  posted = false;
  const reader = vi.mocked(listCommentThreads);
  const tree = (coordinator: boolean) => (
    <CommentOutboxProvider>
      <View docId="doc_01m7p56r9wf3jtg6dpvx1et013" />
      {coordinator && <CommentOutboxCoordinator />}
    </CommentOutboxProvider>
  );
  const app = renderWithI18n(tree(false));
  await screen.findByText('The original comment');
  await Promise.all(reader.mock.results.map((result) => result.value));
  posted = true;
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  onTestFinished(() => release());
  const answer = fetchMock.getMockImplementation();
  if (answer === undefined) throw new Error('HTTP fixture was not installed');
  fetchMock.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname === base) await held;
    return answer(input, init);
  });
  const before = reader.mock.results.length;
  app.rerender(tree(true));

  await waitFor(() => expect(reader.mock.results.length - before).toBe(1));
  const [claimed] = await listCommentOutbox(session);
  expect(claimed?.claim?.holder).toBeTruthy();
  expect(claimed?.attempts).toBe(1);

  app.rerender(tree(false));
  expect((await listCommentOutbox(session))[0]?.claim).toEqual(claimed?.claim);
  await act(async () => release());

  await waitFor(async () => expect((await listCommentOutbox(session))[0]?.claim).toBeUndefined());
  const [record] = await listCommentOutbox(session);
  expect(record).toMatchObject({ status: 'confirmed', attempts: 1 });
  expect(reader.mock.results.length - before).toBe(1);
  expect(screen.getByText(replyText)).toBeTruthy();
});

test.each(['local', 'cloud'])(
  'reconciling a reply in a %s document does not load the brain-wide list',
  async (host) => {
    if (host === 'cloud') {
      const brainId = crypto.randomUUID();
      setBrowserBrainId(brainId);
      base = `/v1/brains/${brainId}/comments`;
    }
    const session = await queueReply();
    renderWithI18n(<Application />);
    await screen.findByText('The original comment');
    await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
    expect(screen.getByText(replyText)).toBeTruthy();
    expect(lists.length).toBeGreaterThan(0);
    expect(lists).not.toContain(null);
  },
);
