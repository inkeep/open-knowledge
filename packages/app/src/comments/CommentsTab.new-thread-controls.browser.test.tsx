import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import type { CommentOperation, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { PrincipalState } from './machines/principal-machine';
import type { CommentsResult, CommentThreadMessages } from './v1-client';

interface ListPage {
  readonly items: readonly CommentThread[];
  readonly nextCursor: null;
}

const fixture = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    context: {} as Record<string, unknown>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: () => {
      for (const listener of listeners) listener();
    },
    listReads: [] as PromiseWithResolvers<ListPage>[],
    posts: [] as PromiseWithResolvers<{ readonly id: string }>[],
    deletes: [] as PromiseWithResolvers<{ readonly threadId: string }>[],
    threadReads: [] as PromiseWithResolvers<CommentsResult<CommentThreadMessages>>[],
    sessionRevision: 0,
  };
});

vi.mock('@/editor/DocumentContext', async () => {
  const { useSyncExternalStore } = await import('react');
  const useContextValue = () => useSyncExternalStore(fixture.subscribe, () => fixture.context);
  return { useOptionalDocumentContext: useContextValue, useDocumentContext: useContextValue };
});
vi.mock('@/lib/single-file-mode', () => ({ useSingleFileMode: () => true }));
vi.mock('@/lib/brain-capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-capabilities')>()),
  useControlPlane: () => ({ kind: 'cloud', links: null }),
}));
vi.mock('@/lib/data/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/resource')>()),
  useResourceQuery: (_resource: unknown, { enabled }: { readonly enabled: boolean }) =>
    enabled
      ? {
          isPending: false,
          error: null,
          data: brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
          fetchStatus: 'idle',
        }
      : { isPending: true, error: null, data: undefined, fetchStatus: 'idle' },
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    getInitialRosterThreadIds: () => new Set<string>(),
    getThread: () => null,
    subscribe: () => () => {},
    refreshThreads: async () => [],
  }),
}));
vi.mock('@/lib/brain-api-support', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-support')>()),
  connectBrainApi: async () => ({
    brainId: 'brain-1',
    api: {
      brains: {
        comments: {
          list: () => {
            const read = Promise.withResolvers<ListPage>();
            fixture.listReads.push(read);
            return read.promise;
          },
          create: () => {
            const post = Promise.withResolvers<{ readonly id: string }>();
            fixture.posts.push(post);
            return post.promise;
          },
          delete: () => {
            const removal = Promise.withResolvers<{ readonly threadId: string }>();
            fixture.deletes.push(removal);
            return removal.promise;
          },
        },
      },
    },
  }),
}));

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  readCommentThreadMessages: () => {
    const read = Promise.withResolvers<CommentsResult<CommentThreadMessages>>();
    fixture.threadReads.push(read);
    return read.promise;
  },
}));
vi.mock('@/lib/brain-session-ended', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-session-ended')>()),
  getBrainSessionRevision: () => fixture.sessionRevision,
}));

import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { pageBrainKey } from '@/lib/storage-scope';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentsTab } from './CommentsTab';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  queueCommentAwaitingDocument,
  saveCommentDraft,
} from './comment-draft-repository';
import { resolveCommentDraftBackendId } from './comment-draft-scope';
import { setCommentsAvailable } from './provider';
import { emitOpenThread } from './thread-bus';

drainIndexedDbAfterEachTest();

const ME = 'principal-me';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

let brainId = '';

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(window.location.origin)), accountId: ME },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Notes',
  });
}
const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et023';
const BODY = 'test only me';

const known: PrincipalState = {
  kind: 'known',
  principal: {
    id: ME,
    display_name: 'Me',
    display_email: '',
    displayName: 'Me',
    displayEmail: '',
    source: 'authenticated',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
};

function identifiedProvider(name: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOC_ID);
  return {
    configuration: { name },
    document,
    isSynced: true,
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

function settlePrincipal(state: PrincipalState) {
  fixture.context = {
    ...fixture.context,
    principal: state.kind === 'known' ? state.principal : null,
    principalState: state,
  };
  act(() => fixture.publish());
}

const UNAVAILABLE = { ok: false, reason: 'unavailable', status: 503, source: 'api' } as const;
const NOT_FOUND = { ok: false, reason: 'not-found', status: 404, source: 'api' } as const;

let posted: { readonly operationId: string; readonly threadId: string } | null = null;

function postedThreadId(): string {
  if (posted === null) throw new Error('no thread was submitted');
  return posted.threadId;
}

function createdThread(): CommentThread {
  const createdAt = Date.now();
  const createdAtIso = new Date(createdAt).toISOString();
  const threadId = postedThreadId();
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: DOC_ID,
    target: { kind: 'document' },
    visibility: 'private',
    createdBy: { id: ME, name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: createdAtIso,
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: DOC_ID,
        id: 'message-new',
        threadId,
        createdBy: { id: ME, name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: BODY,
        createdAt: createdAtIso,
        updatedAt: null,
      },
    ],
  };
}

function settleListRead(index: number, threads: readonly CommentThread[]) {
  const read = fixture.listReads[index];
  if (read === undefined) throw new Error(`list read ${index + 1} was never sent`);
  read.resolve({ items: threads, nextCursor: null });
}

function draftSession() {
  return openCommentDraftSession({
    backendId: resolveCommentDraftBackendId(),
    brainKey: pageBrainKey() ?? expect.unreachable('the page shows a brain'),
    principalId: ME,
    branch: 'main',
  });
}

async function submitNewThread(): Promise<string> {
  const session = await draftSession();
  const operation: CommentOperation = {
    kind: 'create',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    payload: {
      documentId: DOC_ID,
      target: { kind: 'document' },
      visibility: 'private',
      body: BODY,
    },
  };
  const draftId = `text-${operation.operationId}`;
  const draft = await saveCommentDraft(
    session,
    { id: draftId, kind: 'text', docId: DOC_ID, value: { body: BODY, mentions: [] } },
    null,
  );
  posted = {
    operationId: operation.operationId,
    threadId: resourceIdFromUuid('commentThread', operation.operationId),
  };
  await act(() => enqueueCommentOperation(session, draftId, draft.record.revision, operation));
  return operation.operationId;
}

function newCard(): HTMLElement | null {
  return posted === null ? null : screen.queryByTestId(`comment-thread-${posted.threadId}`);
}

function newCardControls(): string[] {
  const card = newCard();
  if (card === null) return [];
  return ['Resolve', 'Delete thread', 'Edit message'].filter(
    (name) => within(card).queryByRole('button', { name }) !== null,
  );
}

beforeEach(() => {
  brainId = crypto.randomUUID();
  fixture.listReads.length = 0;
  fixture.posts.length = 0;
  posted = null;
  fixture.deletes.length = 0;
  fixture.threadReads.length = 0;
  fixture.sessionRevision = 0;
  fixture.context = {
    activeProvider: identifiedProvider('notes'),
    principal: null,
    principalState: { kind: 'resolving' },
    retryPrincipal: () => {},
    recycleDocument: () => {},
  };
  setCommentsAvailable(true);
  showCloudBrain();
});

afterEach(() => {
  for (const read of fixture.listReads) read.resolve({ items: [], nextCursor: null });
  for (const post of fixture.posts) post.reject(new Error('the test ended'));
  for (const removal of fixture.deletes) removal.reject(new Error('the test ended'));
  for (const read of fixture.threadReads) read.resolve(UNAVAILABLE);
  act(() => emitOpenThread(null));
  cleanup();
  setCommentsAvailable(false);
  switchBrainScope({ brainPath: null });
});

const NO_COMMENTS_YET = 'No comments yet. Select text in the document to add one.';

async function postNewThreadWithListReadsSlow(): Promise<string> {
  renderWithI18n(
    <TooltipProvider>
      <CommentOutboxCoordinator />
      <CommentsTab documentPath="notes" />
    </TooltipProvider>,
  );
  expect(screen.getByRole('region', { name: 'Comments' }).getAttribute('data-comments-state')).toBe(
    'waiting:identity',
  );
  expect(fixture.listReads).toHaveLength(0);

  settlePrincipal(known);
  await waitFor(() => expect(fixture.listReads).toHaveLength(1));
  settleListRead(0, []);
  expect(await screen.findByText(NO_COMMENTS_YET)).toBeTruthy();

  const operationId = await submitNewThread();
  await waitFor(() => expect(fixture.posts).toHaveLength(1));
  expect(await screen.findByTestId(`comment-outbox-${operationId}`)).toBeTruthy();
  expect(newCardControls()).toEqual([]);
  return operationId;
}

async function selectNewCard() {
  await userEvent.click(within(newCard() as HTMLElement).getByText(BODY));
  await waitFor(() =>
    expect(newCardControls()).toEqual(['Resolve', 'Delete thread', 'Edit message']),
  );
}

test('a new thread can be resolved, deleted and edited once its post is answered, while the list read after it is still slow', async () => {
  const operationId = await postNewThreadWithListReadsSlow();
  const shownTwice: string[] = [];
  const watcher = new MutationObserver(() => {
    if (newCard() !== null && screen.queryByTestId(`comment-outbox-${operationId}`) !== null)
      shownTwice.push(document.body.innerHTML);
  });
  watcher.observe(document.body, { subtree: true, childList: true });
  onTestFinished(() => watcher.disconnect());

  const thread = createdThread();
  fixture.posts[0]?.resolve(thread);
  await waitFor(() => expect(fixture.listReads).toHaveLength(2));

  await waitFor(() => expect(newCardControls()).toEqual(['Resolve']));
  await waitFor(() => expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull());
  expect(shownTwice).toEqual([]);
  await selectNewCard();
  expect(newCard()?.getAttribute('data-comments-card-state')).toBe('ready');
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();

  settleListRead(1, [thread]);
  const session = await draftSession();
  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(newCardControls()).toEqual(['Resolve', 'Delete thread', 'Edit message']);
});

test('a post answer that does not carry the whole thread keeps the posted comment on screen until the list read shows it', async () => {
  const operationId = await postNewThreadWithListReadsSlow();

  fixture.posts[0]?.resolve({ id: postedThreadId() });
  await waitFor(() => expect(fixture.listReads).toHaveLength(2));
  await waitFor(async () =>
    expect(await listCommentOutbox(await draftSession())).toMatchObject([
      { status: 'confirmed', threadId: postedThreadId() },
    ]),
  );
  expect(screen.getByTestId(`comment-outbox-${operationId}`).textContent).toContain(BODY);
  expect(newCard()).toBeNull();

  settleListRead(1, [createdThread()]);
  await waitFor(() => expect(newCardControls()).toEqual(['Resolve']));
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();
});

test('the panel does not say there are no comments while a first comment is posting or waiting to be listed', async () => {
  const operationId = await postNewThreadWithListReadsSlow();
  expect(screen.queryByText(NO_COMMENTS_YET)).toBeNull();

  fixture.posts[0]?.resolve({ id: postedThreadId() });
  await waitFor(async () =>
    expect(await listCommentOutbox(await draftSession())).toMatchObject([
      { status: 'confirmed', threadId: postedThreadId() },
    ]),
  );
  expect(screen.getByTestId(`comment-outbox-${operationId}`)).toBeTruthy();
  expect(screen.queryByText(NO_COMMENTS_YET)).toBeNull();
});

test('the panel does not say there are no comments beside a comment waiting for its page', async () => {
  renderWithI18n(
    <TooltipProvider>
      <CommentOutboxCoordinator />
      <CommentsTab documentPath="notes" />
    </TooltipProvider>,
  );
  settlePrincipal(known);
  await waitFor(() => expect(fixture.listReads).toHaveLength(1));
  settleListRead(0, []);
  expect(await screen.findByText(NO_COMMENTS_YET)).toBeTruthy();

  const operationId = crypto.randomUUID();
  await queueCommentAwaitingDocument(await draftSession(), {
    documentPath: 'notes',
    draftId: crypto.randomUUID(),
    operationId,
    clientCreatedAt: Date.now(),
    displayDraft: { body: BODY, mentions: [], visibility: 'shared' },
  });

  expect(await screen.findByTestId(`comment-awaiting-${operationId}`)).toBeTruthy();
  expect(screen.queryByText(NO_COMMENTS_YET)).toBeNull();
});

test('a new thread deleted before the list read shows it stays gone, without its posted copy coming back', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const operationId = await postNewThreadWithListReadsSlow();
  fixture.posts[0]?.resolve(createdThread());
  await waitFor(() => expect(fixture.listReads).toHaveLength(2));
  await waitFor(() => expect(newCardControls()).toEqual(['Resolve']));
  await selectNewCard();

  await userEvent.click(
    within(newCard() as HTMLElement).getByRole('button', { name: 'Delete thread' }),
  );
  await waitFor(() => expect(fixture.deletes).toHaveLength(1));
  fixture.deletes[0]?.resolve({ threadId: postedThreadId() });
  await waitFor(() => expect(newCard()).toBeNull());
  await waitFor(() => expect(fixture.listReads).toHaveLength(3));

  settleListRead(2, []);
  await waitFor(() => expect(fixture.threadReads).toHaveLength(1));
  expect(newCard()).toBeNull();
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();

  fixture.threadReads[0]?.resolve(NOT_FOUND);
  await waitFor(async () => expect(await listCommentOutbox(await draftSession())).toEqual([]));
  expect(newCard()).toBeNull();
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();
});

test('a new thread keeps its card and controls when a list read after the post leaves out a thread the server still has', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const operationId = await postNewThreadWithListReadsSlow();
  fixture.posts[0]?.resolve(createdThread());
  await waitFor(() => expect(fixture.listReads).toHaveLength(2));
  await waitFor(() => expect(newCardControls()).toEqual(['Resolve']));
  await selectNewCard();

  settleListRead(1, []);
  await waitFor(() => expect(fixture.threadReads).toHaveLength(1));
  expect(newCardControls()).toEqual(['Resolve', 'Delete thread', 'Edit message']);
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();

  fixture.threadReads[0]?.resolve({
    ok: true,
    value: { id: postedThreadId(), messages: [{ id: 'message-new', body: BODY }] },
  });
  await waitFor(async () =>
    expect(await listCommentOutbox(await draftSession())).toMatchObject([
      { status: 'confirmed', lastStatus: 200 },
    ]),
  );
  expect(newCardControls()).toEqual(['Resolve', 'Delete thread', 'Edit message']);
  expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();
});

test('a new thread leaves once the outbox finds it is no longer on the server', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const operationId = await postNewThreadWithListReadsSlow();
  fixture.posts[0]?.resolve(createdThread());
  await waitFor(() => expect(fixture.listReads).toHaveLength(2));
  await waitFor(() => expect(newCardControls()).toEqual(['Resolve']));

  settleListRead(1, []);
  await waitFor(() => expect(fixture.threadReads).toHaveLength(1));
  fixture.threadReads[0]?.resolve(NOT_FOUND);

  await waitFor(async () => expect(await listCommentOutbox(await draftSession())).toEqual([]));
  await waitFor(() => {
    expect(newCard()).toBeNull();
    expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull();
  });
});

test('a create answered after the brain session changed does not put its thread in the list', async () => {
  const operationId = await postNewThreadWithListReadsSlow();

  fixture.sessionRevision += 1;
  fixture.posts[0]?.resolve(createdThread());
  await waitFor(async () =>
    expect(await listCommentOutbox(await draftSession())).toMatchObject([
      { status: 'confirmed', threadId: postedThreadId() },
    ]),
  );
  await waitFor(() => expect(fixture.listReads).toHaveLength(2));

  expect(newCard()).toBeNull();
  expect(screen.getByTestId(`comment-outbox-${operationId}`).textContent).toContain(BODY);
});
