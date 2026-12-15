import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { refreshedOutboxPosts } from './comment-outbox-refresh.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import { BRAIN_FULL_AGENT_MESSAGE } from '@inkeep/openknowledge-core/cloud-constants';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: 'me', branch: 'main' },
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
  attachPendingCommentAnchor: vi.fn(),
  releasePendingCommentAnchor: vi.fn(),
}));

import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';

drainIndexedDbAfterEachTest();

import { setCommentsAvailable } from './provider';

const fetchMock = vi.fn<typeof fetch>();
const body = 'My comment must survive capacity refusal';
const applied = {
  brainId: FIXTURE_BRAIN_ID,
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
  id: 'reply',
  threadId: 'thread',
  createdBy: { userId: 'me', name: '', image: null, email: '' },
  actor: null,
  resolvedDocuments: [],
  resolvedMentions: [],
  body: body,
  createdAt: new Date(1).toISOString(),
  updatedAt: null,
};

beforeEach(() => {
  setCommentsAvailable(true);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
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
      value: { body, mentions: [] },
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body },
  });
  return { session, operationId };
}
function renderOutbox() {
  return renderWithI18n(
    <CommentOutboxProvider>
      <CommentOutboxCoordinator />
      <CommentOutboxStatus docId="doc" />
    </CommentOutboxProvider>,
  );
}
function storedRefusals(): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('ok-comment-drafts');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction('outbox', 'readonly').objectStore('outbox').getAll();
      read.onsuccess = () => {
        db.close();
        resolve(read.result.map((record: { lastRefusal?: unknown }) => record.lastRefusal));
      };
      read.onerror = () => {
        db.close();
        reject(read.error);
      };
    };
  });
}

function refusal(capacity: boolean) {
  return capacity
    ? Response.json(
        {
          defined: true,
          code: 'INSUFFICIENT_STORAGE',
          message: BRAIN_FULL_AGENT_MESSAGE,
          data: {
            reason: 'storage_full',
            committed: false,
            retryable: false,
            capacity: {
              state: 'full',
              usedBytes: 9_700_000_000,
              stopBytes: 9_500_000_000,
              resumeBelowBytes: 9_200_000_000,
              message: BRAIN_FULL_AGENT_MESSAGE,
            },
          },
        },
        { status: 507 },
      )
    : Response.json(
        { defined: true, code: 'SERVICE_UNAVAILABLE', message: 'Comment authority unavailable' },
        { status: 503, headers: { 'Retry-After': '0' } },
      );
}

test('a capacity refusal retains the queued text across remounts, stops automatic retry, and sends the same operation after manual recovery', async () => {
  const { session, operationId } = await queueReply();
  let recovered = false;
  fetchMock.mockImplementation(async () => (recovered ? Response.json(applied) : refusal(true)));
  const view = renderOutbox();
  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([
      {
        status: 'unknown',
        parked: 'retries',
        lastRefusal: 'project-storage-full',
        attempts: 1,
        lastStatus: 507,
        operation: { operationId, payload: { body } },
        displayDraft: { body },
      },
    ]),
  );
  expect(
    await screen.findByText(
      /This brain is full\. Keep this window open so you don't lose unsaved changes\. Delete pages and empty the trash to free space, or start a new brain for more room\./,
    ),
  ).toBeTruthy();
  expect(document.body.textContent).not.toContain('support@inkeep.com');
  expect(await storedRefusals()).toEqual(['project-storage-full']);
  expect(screen.getByText(body)).toBeTruthy();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(120_000);
  });
  vi.useRealTimers();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  view.unmount();
  renderOutbox();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy());
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  vi.useRealTimers();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  recovered = true;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [input, init] of fetchMock.mock.calls) {
    const request = input instanceof Request ? input.clone() : new Request(input, init);
    expect(request.method).toBe('POST');
    expect(new URL(request.url).pathname).toBe('/v1/brains/local/comments/thread/messages');
    expect(await request.json()).toEqual({ idempotencyKey: operationId, body });
  }
});

test('ordinary transient authority failure keeps its timed retry and eventually sends', async () => {
  const { session } = await queueReply();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  fetchMock
    .mockResolvedValueOnce(refusal(false))
    .mockImplementation(async () => Response.json(applied));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  renderOutbox();
  await act(async () => {
    await vi.waitFor(async () =>
      expect(await listCommentOutbox(session)).toMatchObject([
        {
          status: 'unknown',
          attempts: 1,
          lastStatus: 503,
        },
      ]),
    );
    expect((await listCommentOutbox(session))[0].parked).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]), {
      timeout: 5000,
    });
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
