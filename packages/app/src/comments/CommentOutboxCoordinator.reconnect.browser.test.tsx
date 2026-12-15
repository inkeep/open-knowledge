import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import type { CommentOperation, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { DerivedViewChannelSchema } from '@inkeep/openknowledge-core/schemas/cc1';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: 'me', branch: 'main' },
}));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./v1-lifecycle', () => ({
  attachPendingCommentAnchor: () => 'marked',
  releasePendingCommentAnchor: () => {},
}));

import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { bindSystemChannel, type SystemChannelBinding } from '@/lib/system-channel-liveness';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';
import { setCommentsAvailable } from './provider';
import { currentCommentsScope, refreshCommentThreads, useCommentThreads } from './v1-store';

drainIndexedDbAfterEachTest();

const ANSWER = 'Item 2 should ship behind the flag first.';
const EXISTING = 'Item 1 needs a source.';
const LIST_LATENCY_MS = 300;
const PROMPT_SEND_MS = 1_000;

const fetchMock = vi.fn<typeof fetch>();
const server = {
  base: '',
  reachable: true,
  threads: [] as CommentThread[],
  creates: [] as number[],
  failedCreates: [] as number[],
  failedLists: 0,
  listings: [] as (readonly string[])[],
};
const collaboration = { connected: true, channel: null as SystemChannelBinding | null };

function thread(threadId: string, body: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    target: { kind: 'text', quote: 'item 2', prefix: 'about ', suffix: ' in the plan' },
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
        id: `${threadId}-message`,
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

function firstCreateAt(): number {
  const [sent] = server.creates;
  if (sent === undefined) throw new Error('The server has not received the create.');
  return sent;
}

function unreachable(): TypeError {
  return new TypeError('Failed to fetch');
}

function answerAfter(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });
}

function dropConnection(): void {
  act(() => {
    collaboration.connected = false;
    server.reachable = false;
    collaboration.channel?.lost();
  });
}

function reconnect(): void {
  act(() => {
    collaboration.connected = true;
    server.reachable = true;
    collaboration.channel?.live();
    emitDocumentsChanged([...DerivedViewChannelSchema.options], { reconnect: true });
  });
}

function CommentsPanel() {
  const snapshot = useCommentThreads('doc_01m7p56r9wf3jtg6dpvx1et013');
  return (
    <CommentOutboxProvider>
      <CommentOutboxStatus
        docId="doc_01m7p56r9wf3jtg6dpvx1et013"
        threads={snapshot.threads}
        threadIds={snapshot.threads.map((listed) => listed.id)}
      />
      {snapshot.threads.map((listed) => (
        <article key={listed.id} data-testid={`thread-${listed.id}`}>
          {listed.messages.map((message) => (
            <p key={message.id}>{message.body}</p>
          ))}
        </article>
      ))}
    </CommentOutboxProvider>
  );
}

function renderPage() {
  return renderWithI18n(
    <>
      <CommentOutboxCoordinator />
      <CommentsPanel />
    </>,
  );
}

async function post(body: string): Promise<{ readonly operationId: string; readonly at: number }> {
  const session = await openCommentDraftSession(fixture.scope);
  const draftId = JSON.stringify(['text', 'doc_01m7p56r9wf3jtg6dpvx1et013', 10, 16, 'item 2']);
  const draft = await saveCommentDraft(
    session,
    {
      id: draftId,
      kind: 'text',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      value: { body, mentions: [], visibility: 'shared' },
    },
    null,
  );
  const operation: CommentOperation = {
    kind: 'create',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    payload: {
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      target: { kind: 'text', quote: 'item 2', prefix: 'about ', suffix: ' in the plan' },
      visibility: 'shared',
      body,
    },
  };
  const at = Date.now();
  await enqueueCommentOperation(session, draftId, draft.record.revision, operation, {
    from: 10,
    to: 16,
    text: 'item 2',
  });
  return { operationId: operation.operationId, at };
}

function watchVisibility(text: string) {
  const record = { shownAt: null as number | null, gaps: [] as number[] };
  const check = () => {
    const shown = document.body.textContent?.includes(text) === true;
    if (shown && record.shownAt === null) record.shownAt = performance.now();
    if (!shown && record.shownAt !== null) record.gaps.push(performance.now());
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return {
    record,
    stop: () => {
      check();
      observer.disconnect();
    },
  };
}

async function settledList(): Promise<void> {
  await waitFor(() => expect(screen.getByText(EXISTING)).toBeTruthy());
}

beforeEach(async () => {
  const brainId = crypto.randomUUID();
  setBrowserBrainId(brainId);
  setCommentsAvailable(true);
  server.base = `/v1/brains/${brainId}/comments`;
  server.reachable = true;
  server.threads = [thread('thread-existing', EXISTING)];
  server.creates = [];
  server.failedCreates = [];
  server.failedLists = 0;
  server.listings = [];
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input.clone() : new Request(input, init);
    const url = new URL(request.url);
    const creating = request.method === 'POST' && url.pathname === server.base;
    const listing = request.method === 'GET' && url.pathname === server.base;
    if (!server.reachable) {
      if (creating) server.failedCreates.push(Date.now());
      if (listing) server.failedLists += 1;
      throw unreachable();
    }
    if (creating) {
      const sent = (await request.json()) as { idempotencyKey: string; body: string };
      server.creates.push(Date.now());
      const created = thread(`thread-${sent.idempotencyKey}`, sent.body);
      server.threads = [...server.threads, created];
      return Response.json(created);
    }
    if (listing) {
      await answerAfter(LIST_LATENCY_MS, request.signal);
      if (!server.reachable) {
        server.failedLists += 1;
        throw unreachable();
      }
      server.listings.push(server.threads.map((listed) => listed.id));
      return Response.json({ items: server.threads, nextCursor: null });
    }
    return Response.json(
      { defined: false, code: 'NOT_FOUND', message: 'Not Found' },
      { status: 404 },
    );
  });
  await refreshCommentThreads({ workspaceId: crypto.randomUUID(), docId: 'reset' });
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: currentCommentsScope(null).workspaceId ?? crypto.randomUUID(),
    principalId: 'me',
    branch: 'main',
  };
  collaboration.connected = true;
  collaboration.channel = bindSystemChannel(() => collaboration.connected);
  collaboration.channel.live();
});

afterEach(() => {
  cleanup();
  collaboration.channel?.release();
  collaboration.channel = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
});

test('a comment posted just after a 1006 reconnect stays on screen through the next drop until its thread lists', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  renderPage();
  await settledList();
  dropConnection();
  reconnect();
  await settledList();

  const visibility = watchVisibility(ANSWER);
  const { operationId, at } = await post(ANSWER);

  await waitFor(() => expect(server.creates).toHaveLength(1), { timeout: 5_000 });
  const failedLists = server.failedLists;
  dropConnection();
  await waitFor(() => expect(server.failedLists).toBeGreaterThan(failedLists), { timeout: 5_000 });
  reconnect();

  await waitFor(() => expect(screen.getByTestId(`thread-thread-${operationId}`)).toBeTruthy(), {
    timeout: 5_000,
  });
  await waitFor(
    async () =>
      expect(await listCommentOutbox(await openCommentDraftSession(fixture.scope))).toEqual([]),
    {
      timeout: 5_000,
    },
  );
  visibility.stop();

  expect(firstCreateAt() - at).toBeLessThan(PROMPT_SEND_MS);
  expect(visibility.record.shownAt).not.toBeNull();
  expect(visibility.record.gaps).toEqual([]);
  expect(server.listings.some((ids) => ids.includes(`thread-${operationId}`))).toBe(true);
  expect(screen.getAllByText(ANSWER)).toHaveLength(1);
});

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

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
    await nextTask();
  }
}

async function advanceUntil(check: () => void, retryMs: number): Promise<void> {
  for (let advanced = 0; ; advanced += 100) {
    try {
      check();
      return;
    } catch (error) {
      if (advanced > retryMs + 1_000) throw error;
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await nextTask();
  }
}

async function releasedRecord(budgetMs = 3_000) {
  const until = performance.now() + budgetMs;
  for (;;) {
    const [record] = await listCommentOutbox(await openCommentDraftSession(fixture.scope));
    if (record === undefined) throw new Error('The comment is no longer queued.');
    if (record.claim === undefined || performance.now() > until) return record;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await nextTask();
  }
}

test('a comment whose sends failed during a 1006 drop is sent on reconnect without waiting for its retry timer', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  renderPage();
  await settledList();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  dropConnection();

  const visibility = watchVisibility(ANSWER);
  const { operationId } = await post(ANSWER);
  await whileTheClockStands(() => expect(server.failedCreates).toHaveLength(1));
  await advanceUntil(() => expect(server.failedCreates).toHaveLength(2), 1_000);
  const record = await releasedRecord();
  expect(record.status).toBe('unknown');
  expect(record.claim).toBeUndefined();
  const reconnectedAt = Date.now();
  expect(record.nextAttemptAt).toBeGreaterThan(reconnectedAt);

  reconnect();

  await whileTheClockStands(() => expect(server.creates).toHaveLength(1));
  expect(Date.now()).toBe(reconnectedAt);
  expect(server.creates).toEqual([reconnectedAt]);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(LIST_LATENCY_MS);
  });
  await whileTheClockStands(() =>
    expect(screen.getByTestId(`thread-thread-${operationId}`)).toBeTruthy(),
  );
  visibility.stop();

  expect(server.creates).toHaveLength(1);
  expect(visibility.record.gaps).toEqual([]);
});
