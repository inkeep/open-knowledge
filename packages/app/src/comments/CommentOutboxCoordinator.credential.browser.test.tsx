import { refreshedOutboxPosts } from './comment-outbox-refresh.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { reportBrainAccountChanged, reportBrainSessionRestored } from '@/lib/brain-session-ended';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';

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
vi.mock('./v1-lifecycle', () => ({
  attachPendingCommentAnchor: () => false,
  releasePendingCommentAnchor: () => {},
}));

import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import {
  type CommentOutboxRecord,
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';

drainIndexedDbAfterEachTest();

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const CLOUD_ORIGIN = 'https://ok.example.com';
const REPLY_PATH = `/v1/brains/${BRAIN_ID}/comments/thread/messages`;
const EDIT_PATH = `${REPLY_PATH}/message`;
const THREAD_PATH = `/v1/brains/${BRAIN_ID}/comments/thread`;
const realSetTimeout = globalThis.setTimeout;
const fetchMock = vi.fn<typeof fetch>();

const applied = {
  brainId: BRAIN_ID,
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
  id: 'message',
  threadId: 'thread',
  createdBy: { userId: 'me', name: '', image: null, email: '' },
  actor: null,
  resolvedDocuments: [],
  resolvedMentions: [],
  body: 'queued',
  createdAt: new Date(1).toISOString(),
  updatedAt: null,
};

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function desktopCloudWindow(): LocalEndpointStandIn {
  const server = issued(parseCloudServer(CLOUD_ORIGIN));
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { config: {} },
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...endpoint.inputs,
      fetch: (url, init) => fetchMock(url, init),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'me' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Notes',
  });
  return endpoint;
}

async function queueReplies(count: number) {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: `${CLOUD_ORIGIN}/projects/${BRAIN_ID}`,
    principalId: 'me',
    branch: 'main',
  };
  const session = await openCommentDraftSession(fixture.scope);
  for (let index = 0; index < count; index += 1) {
    const id = `reply-${index}`;
    const draft = await saveCommentDraft(
      session,
      {
        id,
        kind: 'reply',
        docId: 'doc',
        threadId: 'thread',
        value: { body: 'queued', mentions: [] },
      },
      null,
    );
    await enqueueCommentOperation(session, id, draft.record.revision, {
      kind: 'reply',
      operationId: crypto.randomUUID(),
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: 'queued' },
    });
  }
  return session;
}

function queueReply() {
  return queueReplies(1);
}

async function queueEdit() {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: `${CLOUD_ORIGIN}/projects/${BRAIN_ID}`,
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

async function onlyRecord(
  session: Awaited<ReturnType<typeof queueReply>>,
): Promise<CommentOutboxRecord | undefined> {
  const [record] = await listCommentOutbox(session);
  return record;
}

function operationCalls(): number {
  return fetchMock.mock.calls.filter(([input]) =>
    [REPLY_PATH, EDIT_PATH].includes(new URL(String(input)).pathname),
  ).length;
}

function settle(): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, 100));
}

async function withoutMovingTheClock(assertion: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await vi.advanceTimersByTimeAsync(0);
    try {
      await assertion();
      return;
    } catch (error) {
      if (attempt >= 40) throw error;
    }
    await settle();
  }
}

beforeEach(() => {
  resetBrainApiReportsForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

test('an edit the page could not send while the desktop app’s background process was unavailable is sent once it is available, not read back as if it might have been saved', async () => {
  const endpoint = desktopCloudWindow();
  endpoint.becomeUnavailable();
  const session = await queueEdit();
  fetchMock.mockResolvedValue(Response.json(applied));

  render(<CommentOutboxCoordinator />);

  await vi.waitFor(
    async () =>
      expect(await onlyRecord(session)).toMatchObject({ status: 'unknown', lastStatus: null }),
    { timeout: 5000 },
  );
  expect((await onlyRecord(session))?.unconfirmed).toBeUndefined();
  expect(fetchMock).not.toHaveBeenCalled();

  endpoint.serve();
  await vi.waitFor(
    async () => {
      await vi.advanceTimersByTimeAsync(500);
      expect(await listCommentOutbox(session)).toEqual([]);
    },
    { timeout: 5000 },
  );
  expect(operationCalls()).toBe(1);
  expect(
    fetchMock.mock.calls.filter(([input]) => new URL(String(input)).pathname === THREAD_PATH),
  ).toEqual([]);
});

test('a 401 the API returned parks a queued comment until the window is focused again', async () => {
  desktopCloudWindow();
  const session = await queueReply();
  fetchMock
    .mockResolvedValueOnce(
      Response.json({ defined: false, code: 'UNAUTHORIZED', message: 'Sign in' }, { status: 401 }),
    )
    .mockResolvedValue(Response.json(applied));

  render(<CommentOutboxCoordinator />);

  await vi.waitFor(
    async () =>
      expect(await onlyRecord(session)).toMatchObject({ status: 'blocked', lastStatus: 401 }),
    { timeout: 5000 },
  );
  await vi.advanceTimersByTimeAsync(120_000);
  await settle();
  await vi.advanceTimersByTimeAsync(120_000);
  await settle();
  expect(operationCalls()).toBe(1);

  window.dispatchEvent(new Event('focus'));

  await vi.waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]), {
    timeout: 5000,
  });
  expect(operationCalls()).toBe(2);
});

test('a focus during a running attempt sends the next attempt as soon as that one ends, instead of after its backoff', async () => {
  desktopCloudWindow();
  const session = await queueReply();
  let answerFirst: (response: Response) => void = () => {};
  fetchMock
    .mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      answerFirst = resolve;
      return promise;
    })
    .mockImplementation(async () => Response.json(applied));

  render(<CommentOutboxCoordinator />);
  await withoutMovingTheClock(async () => expect(operationCalls()).toBe(1));
  const focusedAt = Date.now();

  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('focus'));
  answerFirst(
    Response.json(
      { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Busy' },
      { status: 503 },
    ),
  );

  await withoutMovingTheClock(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(Date.now()).toBe(focusedAt);
  expect(operationCalls()).toBe(2);
});

test('signing back in during a running attempt sends the comment paused by a 401 as soon as that attempt ends', async () => {
  desktopCloudWindow();
  const session = await queueReplies(2);
  let answerHeld: (response: Response) => void = () => {};
  fetchMock
    .mockResolvedValueOnce(
      Response.json({ defined: false, code: 'UNAUTHORIZED', message: 'Sign in' }, { status: 401 }),
    )
    .mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      answerHeld = resolve;
      return promise;
    })
    .mockImplementation(async () => Response.json(applied));

  render(<CommentOutboxCoordinator />);
  await withoutMovingTheClock(async () =>
    expect((await listCommentOutbox(session)).map((record) => record.status).sort()).toEqual([
      'blocked',
      'queued',
    ]),
  );
  await vi.advanceTimersByTimeAsync(500);
  await withoutMovingTheClock(async () => expect(operationCalls()).toBe(2));
  const restoredAt = Date.now();

  reportBrainAccountChanged();
  reportBrainSessionRestored();
  answerHeld(Response.json(applied));

  await withoutMovingTheClock(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(Date.now()).toBe(restoredAt);
  expect(operationCalls()).toBe(3);
});
