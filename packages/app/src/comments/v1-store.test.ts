import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import type { CommentsFailure, CommentsResult } from './v1-client';

const listCommentThreads =
  vi.fn<
    (
      request: { documentId?: string },
      options?: {
        readonly signal?: AbortSignal;
        readonly onPage?: (threads: readonly CommentThread[]) => void;
      },
    ) => Promise<CommentsResult<readonly CommentThread[]>>
  >();

vi.mock('./v1-client', () => ({ listCommentThreads }));

const deviceList = vi.hoisted(() => ({
  scope: null as import('./comment-thread-list-cache').CommentThreadListCacheScope | null,
  read: null as Promise<readonly CommentThread[] | null> | null,
}));

vi.mock('./comment-thread-list-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-thread-list-cache')>()),
  commentThreadListCacheScope: () => deviceList.scope,
  readCachedCommentThreadList: () => deviceList.read ?? Promise.resolve(null),
  writeCachedCommentThreadList: async () => {},
}));

const workspaceId = vi.fn<() => string | null>(() => null);

vi.mock('@/lib/client-fetch', () => ({ currentBrainScopeId: () => workspaceId() }));
vi.mock('@/lib/documents-events', () => ({
  emitDocumentsChanged: vi.fn(),
  subscribeToDocumentsChanged: vi.fn(() => () => {}),
}));

function thread(overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-1', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        id: 'message-1',
        threadId: 'thread-1',
        createdBy: { id: 'principal-1', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'still accurate?',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
    ...overrides,
  };
}

const unavailable: CommentsFailure = {
  ok: false,
  reason: 'unavailable',
  status: 503,
  source: 'api',
};

type Store = typeof import('./v1-store');

async function loadStore(): Promise<Store> {
  vi.resetModules();
  return import('./v1-store');
}

beforeEach(() => {
  vi.clearAllMocks();
  listCommentThreads.mockReset();
  workspaceId.mockReturnValue(null);
  deviceList.scope = null;
  deviceList.read = null;
});

describe('load lifecycle', () => {
  test('a document nobody asked about yet is idle', async () => {
    const store = await loadStore();

    expect(
      store.getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' }),
    ).toEqual({
      status: 'idle',
      threads: [],
      refreshing: false,
      failure: null,
    });
  });

  test('an initial load reads as loading, not as an empty document', async () => {
    const store = await loadStore();
    const pending = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValue(pending.promise);

    const settled = store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    const snapshot = store.getCommentsSnapshot({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(snapshot.status).toBe('loading');
    expect(snapshot.refreshing).toBe(false);

    pending.resolve({ ok: true, value: [] });
    await settled;
  });

  test('a brain list shows the threads of its first page while later pages are read, then the whole list', async () => {
    const store = await loadStore();
    const newest = thread({ id: 'thread-newest' });
    const oldest = thread({ id: 'thread-oldest' });
    const pending = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    let reportPage: ((threads: readonly CommentThread[]) => void) | undefined;
    listCommentThreads.mockImplementation((_request, options) => {
      reportPage = options?.onPage;
      return pending.promise;
    });
    const scope = { workspaceId: null, docId: null };

    const settled = store.refreshCommentThreads(scope);
    reportPage?.([newest]);

    expect(store.getCommentsSnapshot(scope)).toEqual({
      status: 'cached',
      threads: [newest],
      refreshing: true,
      failure: null,
    });

    pending.resolve({ ok: true, value: [newest, oldest] });
    await settled;

    expect(store.getCommentsSnapshot(scope)).toEqual({
      status: 'ready',
      threads: [newest, oldest],
      refreshing: false,
      failure: null,
    });
  });

  test('a list saved on this device that arrives after the first page shows beside it, and the read forgets a shown thread it omits', async () => {
    const store = await loadStore();
    const bus = await import('./thread-bus');
    const paged = thread({ id: 'thread-paged', createdAt: new Date(3000).toISOString() });
    const saved = thread({ id: 'thread-saved' });
    const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    let reportPage: ((threads: readonly CommentThread[]) => void) | undefined;
    listCommentThreads.mockImplementation((_request, options) => {
      reportPage = options?.onPage;
      return read.promise;
    });
    const restored = Promise.withResolvers<readonly CommentThread[] | null>();
    deviceList.scope = {
      backendId: 'server',
      principalId: 'principal-1',
      brainKey: 'brain',
      generation: 0,
    };
    deviceList.read = restored.promise;
    const scope = { workspaceId: null, docId: null };
    const shown = () => store.getCommentsSnapshot(scope).threads.map((each) => each.id);

    const release = store.retainCommentThreads(scope);
    reportPage?.([paged]);
    bus.emitOpenThread(paged.id);
    expect(shown()).toEqual([paged.id]);
    restored.resolve([saved]);
    await vi.waitFor(() => expect(shown()).toContain(saved.id));

    expect(shown()).toEqual([paged.id, saved.id]);
    expect(store.getCommentsSnapshot(scope).status).toBe('cached');

    read.resolve({ ok: true, value: [saved] });
    await vi.waitFor(() => expect(store.getCommentsSnapshot(scope).status).toBe('ready'));

    expect(shown()).toEqual([saved.id]);
    expect(bus.getOpenThread()).toBeNull();
    release();
  });

  test('an authorized document with no threads reads as ready and empty', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });

    const snapshot = await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(snapshot).toEqual({ status: 'ready', threads: [], refreshing: false, failure: null });
  });

  test('a ready document keeps the server order, authors, visibility, and times', async () => {
    const store = await loadStore();
    const first = thread();
    const second = thread({
      id: 'thread-2',
      visibility: 'private',
      status: 'resolved',
      createdAt: 2000,
      messages: [
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          id: 'message-2',
          threadId: 'thread-2',
          createdBy: { id: 'principal-2', name: '', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: 'noted',
          createdAt: new Date(2000).toISOString(),
          updatedAt: null,
        },
      ],
    });
    listCommentThreads.mockResolvedValue({ ok: true, value: [second, first] });

    const snapshot = await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(snapshot.threads.map((each) => each.id)).toEqual(['thread-2', 'thread-1']);
    expect(snapshot.threads[0].visibility).toBe('private');
    expect(snapshot.threads[0].status).toBe('resolved');
    expect(snapshot.threads[1].messages[0].createdBy?.id).toBe('principal-1');
    expect(snapshot.threads[1].messages[0].createdAt).toBe(new Date(1000).toISOString());
  });

  test('an explicit refresh over ready data is distinguishable from an initial load', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    const pending = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValue(pending.promise);
    const settled = store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    const during = store.getCommentsSnapshot({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(during.status).toBe('ready');
    expect(during.refreshing).toBe(true);
    expect(during.threads).toHaveLength(1);

    pending.resolve({ ok: true, value: [thread()] });
    await settled;
  });

  test('the first read loads once and repeat reads do not refetch', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });

    store.retainCommentThreads({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });
    store.retainCommentThreads({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });
    await vi.waitFor(() =>
      expect(
        store.getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
          .status,
      ).toBe('ready'),
    );
    store.retainCommentThreads({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

    expect(listCommentThreads).toHaveBeenCalledTimes(1);
  });
});

describe('a failing authority', () => {
  test('an unavailable initial load is an error, not an empty document', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue(unavailable);

    const snapshot = await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(snapshot.status).toBe('error');
    expect(snapshot.failure?.reason).toBe('unavailable');
    expect(snapshot.threads).toEqual([]);
  });

  test('an unavailable refresh retains the threads the reader already had', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    listCommentThreads.mockResolvedValue(unavailable);
    const snapshot = await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(snapshot.status).toBe('error');
    expect(snapshot.failure?.reason).toBe('unavailable');
    expect(snapshot.threads.map((each) => each.id)).toEqual(['thread-1']);
  });

  test('a successful retry clears the failure', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue(unavailable);
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    const snapshot = await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(snapshot).toEqual({ status: 'ready', threads: [], refreshing: false, failure: null });
  });
});

describe('scope changes', () => {
  test.each(['ready', 'error'] as const)(
    'revisiting a settled %s document refreshes once and retains its threads while loading',
    async (status) => {
      const store = await loadStore();
      const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
      listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
      await store.refreshCommentThreads(scope);
      if (status === 'error') {
        listCommentThreads.mockResolvedValue(unavailable);
        await store.refreshCommentThreads(scope);
      }
      store.retainCommentThreads(scope)();
      listCommentThreads.mockResolvedValue({ ok: true, value: [] });
      await store.refreshCommentThreads({ workspaceId: null, docId: 'doc-2' });
      const before = listCommentThreads.mock.calls.length;
      const fresh = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
      listCommentThreads.mockReturnValue(fresh.promise);
      store.retainCommentThreads(scope);
      store.retainCommentThreads(scope);
      expect(listCommentThreads).toHaveBeenCalledTimes(before + 1);
      expect(store.getCommentsSnapshot(scope)).toMatchObject({
        status,
        refreshing: true,
        threads: [thread()],
      });
      fresh.resolve({ ok: true, value: [thread({ id: 'newest' })] });
      await vi.waitFor(() =>
        expect(store.getCommentsSnapshot(scope).threads[0]?.id).toBe('newest'),
      );
    },
  );

  test.each(['ready', 'error'] as const)(
    'leaving and rejoining a pending %s refresh keeps its busy state and coalesces the revisit',
    async (status) => {
      const store = await loadStore();
      const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
      listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
      await store.refreshCommentThreads(scope);
      if (status === 'error') {
        listCommentThreads.mockResolvedValue(unavailable);
        await store.refreshCommentThreads(scope);
      }
      const leave = store.retainCommentThreads(scope);
      const slow = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
      listCommentThreads.mockReturnValueOnce(slow.promise);
      const refresh = store.refreshCommentThreads(scope);
      leave();
      listCommentThreads.mockResolvedValue({ ok: true, value: [] });
      store.retainCommentThreads({ workspaceId: null, docId: 'doc-2' });
      expect(store.getCommentsSnapshot(scope)).toMatchObject({ status, refreshing: true });
      await vi.waitFor(() =>
        expect(store.getCommentsSnapshot({ workspaceId: null, docId: 'doc-2' }).status).toBe(
          'ready',
        ),
      );
      const before = listCommentThreads.mock.calls.length;
      store.retainCommentThreads(scope);
      store.retainCommentThreads(scope);
      expect(listCommentThreads).toHaveBeenCalledTimes(before);
      expect(store.getCommentsSnapshot(scope)).toMatchObject({ status, refreshing: true });
      slow.resolve({ ok: true, value: [thread({ id: 'newest' })] });
      await refresh;
      expect(listCommentThreads).toHaveBeenCalledTimes(before);
      expect(store.getCommentsSnapshot(scope).threads[0]?.id).toBe('newest');
      expect(store.getCommentsSnapshot(scope).refreshing).toBe(false);
    },
  );

  test('a refresh during a read aborts that read and reads again at once', async () => {
    const store = await loadStore();
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    const stalled = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    const fresh = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(stalled.promise).mockReturnValueOnce(fresh.promise);
    const first = store.refreshCommentThreads(scope);
    const seen: string[] = [];
    const unsubscribe = store.subscribeToComments(() => {
      seen.push(...store.getCommentsSnapshot(scope).threads.map((each) => each.id));
    });

    const second = store.refreshCommentThreads(scope);

    expect(listCommentThreads).toHaveBeenCalledTimes(2);
    expect(listCommentThreads.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(listCommentThreads.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    fresh.resolve({ ok: true, value: [thread({ id: 'newest' })] });
    expect((await Promise.all([first, second])).map((snapshot) => snapshot.threads[0]?.id)).toEqual(
      ['newest', 'newest'],
    );
    stalled.resolve({ ok: true, value: [thread({ id: 'oldest' })] });
    await Promise.resolve();
    unsubscribe();
    expect(seen).toEqual(['newest']);
    expect(store.getCommentsSnapshot(scope).threads[0]?.id).toBe('newest');
  });

  test('a refresh that trails a restarted read waits for the read owed to it, not the one it trailed', async () => {
    const store = await loadStore();
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    const reads: PromiseWithResolvers<CommentsResult<readonly CommentThread[]>>[] = [];
    listCommentThreads.mockImplementation(() => {
      const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
      reads.push(read);
      return read.promise;
    });
    const first = store.refreshCommentThreads(scope);
    const second = store.refreshCommentThreads(scope);
    let third: string | undefined;
    const trailing = store.refreshCommentThreads(scope).then((snapshot) => {
      third = snapshot.threads[0]?.id;
    });
    expect(reads).toHaveLength(2);

    reads[1]?.resolve({ ok: true, value: [thread({ id: 'restarted' })] });
    expect((await Promise.all([first, second])).map((snapshot) => snapshot.threads[0]?.id)).toEqual(
      ['restarted', 'restarted'],
    );
    expect(store.getCommentsSnapshot(scope).threads[0]?.id).toBe('restarted');
    await Promise.resolve();
    expect(third).toBeUndefined();
    expect(reads).toHaveLength(3);

    reads[2]?.resolve({ ok: true, value: [thread({ id: 'owed' })] });
    await trailing;
    expect(third).toBe('owed');
  });

  test('a document refreshed only in the background takes a fresh read when a reader first opens it unconfirmed', async () => {
    const store = await loadStore();
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread({ id: 'background' })] });
    await store.refreshCommentThreads(scope);
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread({ id: 'opened' })] });

    store.retainCommentThreads(scope);

    expect(listCommentThreads).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(store.getCommentsSnapshot(scope).threads[0]?.id).toBe('opened'));
  });

  test('returning to a document whose first read is still in flight lets that read settle', async () => {
    const store = await loadStore();
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    const slow = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(slow.promise);
    store.retainCommentThreads(scope)();
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    store.retainCommentThreads({ workspaceId: null, docId: 'doc-2' });
    store.retainCommentThreads(scope);
    expect(listCommentThreads).toHaveBeenCalledTimes(2);
    expect(store.getCommentsSnapshot(scope).status).toBe('loading');
    slow.resolve({ ok: true, value: [thread({ id: 'first-read' })] });
    await vi.waitFor(() => expect(store.getCommentsSnapshot(scope).status).toBe('ready'));
    expect(listCommentThreads).toHaveBeenCalledTimes(2);
    expect(store.getCommentsSnapshot(scope).threads[0]?.id).toBe('first-read');
  });

  test('a document still loading when another document becomes watched settles too', async () => {
    const store = await loadStore();
    const first = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(first.promise);
    store.retainCommentThreads({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    store.retainCommentThreads({ workspaceId: null, docId: 'doc-2' });

    first.resolve({ ok: true, value: [thread()] });

    await vi.waitFor(() =>
      expect(
        store.getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
          .status,
      ).toBe('ready'),
    );
    expect(
      store.getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
        .threads,
    ).toEqual([thread()]);
  });

  test('a background refresh of another document leaves the watched document to settle', async () => {
    const store = await loadStore();
    const watched = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(watched.promise);
    store.retainCommentThreads({ workspaceId: null, docId: 'doc-b' });
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });

    await store.refreshCommentThreads({ workspaceId: null, docId: 'doc-a' });
    watched.resolve({ ok: true, value: [thread({ documentId: 'doc-b' })] });

    await vi.waitFor(() =>
      expect(store.getCommentsSnapshot({ workspaceId: null, docId: 'doc-b' }).status).toBe('ready'),
    );
    expect(store.getLoadedCommentsScopes(null)).toEqual([{ workspaceId: null, docId: 'doc-b' }]);
  });

  test('the loaded scopes are the ones a reader is watching', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    const leave = store.retainCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    store.retainCommentThreads({ workspaceId: null, docId: null });
    await store.refreshCommentThreads({ workspaceId: null, docId: 'doc-2' });

    expect(store.getLoadedCommentsScopes(null)).toEqual([
      { workspaceId: null, docId: null },
      { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' },
    ]);
    leave();
    expect(store.getLoadedCommentsScopes(null)).toEqual([{ workspaceId: null, docId: null }]);
  });

  test('a document switch partitions state instead of blending it', async () => {
    const store = await loadStore();
    listCommentThreads.mockImplementation(async ({ documentId: docId }) => ({
      ok: true,
      value: [thread({ id: `thread-of-${docId}`, documentId: docId })],
    }));

    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    await store.refreshCommentThreads({ workspaceId: null, docId: 'doc-2' });

    expect(
      store
        .getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
        .threads.map((each) => each.id),
    ).toEqual(['thread-of-doc_01m7p56r9wf3jtg6dpvx1et023']);
    expect(
      store
        .getCommentsSnapshot({ workspaceId: null, docId: 'doc-2' })
        .threads.map((each) => each.id),
    ).toEqual(['thread-of-doc-2']);
  });

  test('the project scope loads alongside the active document scope', async () => {
    const store = await loadStore();
    listCommentThreads.mockImplementation(async ({ documentId: docId }) => ({
      ok: true,
      value:
        docId === undefined
          ? [thread({ id: 'project-thread', documentId: 'doc-2' })]
          : [thread({ id: `thread-of-${docId}`, documentId: docId })],
    }));

    await Promise.all([
      store.refreshCommentThreads({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' }),
      store.refreshCommentThreads({ workspaceId: null, docId: null }),
    ]);

    expect(
      store.getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
        .threads[0]?.id,
    ).toBe('thread-of-doc_01m7p56r9wf3jtg6dpvx1et023');
    expect(store.getCommentsSnapshot({ workspaceId: null, docId: null }).threads[0]?.id).toBe(
      'project-thread',
    );
  });

  test('a late response for one document lands in that document only', async () => {
    const store = await loadStore();
    const slow = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(slow.promise);
    const stale = store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    await store.refreshCommentThreads({ workspaceId: null, docId: 'doc-2' });

    slow.resolve({ ok: true, value: [thread({ id: 'thread-of-doc_01m7p56r9wf3jtg6dpvx1et023' })] });
    await stale;

    expect(store.getCommentsSnapshot({ workspaceId: null, docId: 'doc-2' }).threads).toEqual([]);
    expect(
      store
        .getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
        .threads.map((each) => each.id),
    ).toEqual(['thread-of-doc_01m7p56r9wf3jtg6dpvx1et023']);
  });

  test('a workspace switch clears what the previous workspace had cached', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    await store.refreshCommentThreads({
      workspaceId: 'workspace-a',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    await store.refreshCommentThreads({
      workspaceId: 'workspace-b',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(
      store.getCommentsSnapshot({
        workspaceId: 'workspace-a',
        docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      }),
    ).toEqual({
      status: 'idle',
      threads: [],
      refreshing: false,
      failure: null,
    });
  });

  test('a late response from the previous workspace is rejected', async () => {
    const store = await loadStore();
    const slow = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(slow.promise);
    const stale = store.refreshCommentThreads({
      workspaceId: 'workspace-a',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    await store.refreshCommentThreads({
      workspaceId: 'workspace-b',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    slow.resolve({
      ok: true,
      value: [
        thread({
          createdBy: { id: 'principal-of-workspace-a', name: '', image: null, email: '' },
        }),
      ],
    });
    await stale;

    expect(
      store.getCommentsSnapshot({
        workspaceId: 'workspace-b',
        docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      }).threads,
    ).toEqual([]);
  });

  test('a superseded refresh of the same scope loses to the newer one', async () => {
    const store = await loadStore();
    const slow = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(slow.promise);
    const stale = store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    listCommentThreads.mockResolvedValue({ ok: true, value: [thread({ id: 'newest' })] });
    const fresh = store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    expect(listCommentThreads).toHaveBeenCalledTimes(2);

    slow.resolve({ ok: true, value: [thread({ id: 'oldest' })] });
    await Promise.all([stale, fresh]);

    expect(
      store
        .getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
        .threads.map((each) => each.id),
    ).toEqual(['newest']);
  });

  test('the active scope takes its workspace from the shared fetch wrapper', async () => {
    const store = await loadStore();
    workspaceId.mockReturnValue('workspace-a');

    expect(store.currentCommentsScope('doc_01m7p56r9wf3jtg6dpvx1et023')).toEqual({
      workspaceId: 'workspace-a',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
  });
});

describe('a thread this tab just posted', () => {
  const posted = thread({ id: 'thread-posted', createdAt: 3000 });
  const listed = thread();

  test('shows in its document and the brain list, not in another document, before any list carries it', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [listed] });
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    await store.refreshCommentThreads({ workspaceId: null, docId: 'doc-2' });
    await store.refreshCommentThreads({ workspaceId: null, docId: null });

    store.showPostedCommentThread(posted);

    const threadIds = (docId: string | null) =>
      store
        .getCommentsSnapshot({ workspaceId: null, docId })
        .threads.map((candidate) => candidate.id);
    expect(threadIds('doc_01m7p56r9wf3jtg6dpvx1et023')).toEqual(['thread-1', 'thread-posted']);
    expect(threadIds(null)).toEqual(['thread-1', 'thread-posted']);
    expect(threadIds('doc-2')).toEqual(['thread-1']);
  });

  test('stays through a read that leaves it out until it is forgotten, while the refresh answers with what the read listed', async () => {
    const store = await loadStore();
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    listCommentThreads.mockResolvedValue({ ok: true, value: [listed] });
    await store.refreshCommentThreads(scope);
    store.showPostedCommentThread(posted);

    const answered = await store.refreshCommentThreads(scope);

    expect(answered.threads).toEqual([listed]);
    expect(store.getCommentsSnapshot(scope).threads).toEqual([listed, posted]);

    store.forgetPostedCommentThread(posted.id);

    expect(store.getCommentsSnapshot(scope).threads).toEqual([listed]);
  });

  test('gives way to the listed copy once a read lists it', async () => {
    const store = await loadStore();
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    listCommentThreads.mockResolvedValueOnce({ ok: true, value: [] });
    await store.refreshCommentThreads(scope);
    store.showPostedCommentThread(posted);
    const listedCopy = { ...posted, status: 'resolved' as const };

    listCommentThreads.mockResolvedValueOnce({ ok: true, value: [listedCopy] });
    const snapshot = await store.refreshCommentThreads(scope);

    expect(snapshot.threads).toEqual([listedCopy]);
  });

  test('stays through a failed read', async () => {
    const store = await loadStore();
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    listCommentThreads.mockResolvedValueOnce({ ok: true, value: [] });
    await store.refreshCommentThreads(scope);
    store.showPostedCommentThread(posted);

    listCommentThreads.mockResolvedValueOnce(unavailable);
    await store.refreshCommentThreads(scope);

    expect(store.getCommentsSnapshot(scope)).toMatchObject({ status: 'error', threads: [posted] });
  });
});

describe('subscribers', () => {
  test('a snapshot keeps its identity until something changes', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    const first = store.getCommentsSnapshot({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    const second = store.getCommentsSnapshot({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(second).toBe(first);
  });

  test('a snapshot keeps its threads while a posted thread waits and refreshes restart without new data', async () => {
    const store = await loadStore();
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    listCommentThreads.mockResolvedValueOnce({ ok: true, value: [thread()] });
    await store.refreshCommentThreads(scope);
    store.showPostedCommentThread(thread({ id: 'thread-posted' }));
    const shown = store.getCommentsSnapshot(scope);
    listCommentThreads.mockReturnValue(
      Promise.withResolvers<CommentsResult<readonly CommentThread[]>>().promise,
    );

    void store.refreshCommentThreads(scope);
    const refreshing = store.getCommentsSnapshot(scope);
    const heard = vi.fn();
    const unsubscribe = store.subscribeToComments(heard);
    void store.refreshCommentThreads(scope);
    void store.refreshCommentThreads(scope);
    unsubscribe();

    expect(refreshing.threads).toBe(shown.threads);
    expect(store.getCommentsSnapshot(scope)).toBe(refreshing);
    expect(heard).not.toHaveBeenCalled();
  });

  test('a listener hears the request start and its result', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    const heard: string[] = [];
    const unsubscribe = store.subscribeToComments(() => {
      heard.push(
        store.getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
          .status,
      );
    });

    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    unsubscribe();

    expect(heard).toEqual(['loading', 'ready']);
  });

  test('an unsubscribed listener stops hearing changes', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    const listener = vi.fn();
    store.subscribeToComments(listener)();

    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('while the Brain is being set up', () => {
  test('no thread read starts until setup finishes, then the awaited document loads once', async () => {
    const store = await loadStore();
    const { presentPendingBrain } = await import('@/lib/pending-brain-presentation');
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    presentPendingBrain('brain-1');

    store.retainCommentThreads(scope);
    await store.refreshCommentThreads(scope);
    expect(listCommentThreads).not.toHaveBeenCalled();

    presentPendingBrain(null);
    await vi.waitFor(() => expect(store.getCommentsSnapshot(scope).status).toBe('ready'));
    expect(listCommentThreads).toHaveBeenCalledTimes(1);
    expect(store.getCommentsSnapshot(scope).threads).toEqual([thread()]);
  });

  test('a load awaiting setup is dropped when the brain is reset in place, and a later wait still loads', async () => {
    const store = await loadStore();
    const { presentPendingBrain } = await import('@/lib/pending-brain-presentation');
    const { getBrainScope, switchBrainScope } = await import('@/lib/brain-scope');
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    presentPendingBrain('brain-1');
    store.retainCommentThreads(scope);

    switchBrainScope(getBrainScope());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listCommentThreads).not.toHaveBeenCalled();

    presentPendingBrain('brain-1');
    store.retainCommentThreads(scope);
    presentPendingBrain(null);
    await vi.waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(1));
  });

  test('every document and the brain list waiting on setup load once it finishes', async () => {
    const store = await loadStore();
    const { presentPendingBrain } = await import('@/lib/pending-brain-presentation');
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    presentPendingBrain('brain-1');

    store.retainCommentThreads({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });
    void store.refreshCommentThreads({ workspaceId: null, docId: null });
    presentPendingBrain(null);

    await vi.waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
    expect(listCommentThreads.mock.calls.map(([request]) => request)).toEqual(
      expect.arrayContaining([{ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' }, {}]),
    );
  });
});

describe('a brain switch', () => {
  test('drops every comment list and stops the reads it had in flight', async () => {
    const store = await loadStore();
    const { getBrainScope, switchBrainScope } = await import('@/lib/brain-scope');
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    const pending = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(pending.promise);
    void store.refreshCommentThreads({ workspaceId: null, docId: 'doc-2' });

    switchBrainScope(getBrainScope());

    expect(
      store.getCommentsSnapshot({ workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
        .status,
    ).toBe('idle');
    expect(listCommentThreads.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
  });
});

describe('a change shown before the server answers', () => {
  const doc = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
  const brain = { workspaceId: null, docId: null };
  const listed = (threads: readonly CommentThread[]) => ({ ok: true as const, value: threads });

  async function ready(store: Store, ...scopes: (typeof doc | typeof brain)[]): Promise<void> {
    for (const scope of scopes) store.retainCommentThreads(scope);
    await vi.waitFor(() => {
      for (const scope of scopes) expect(store.getCommentsSnapshot(scope).status).toBe('ready');
    });
  }

  const statusIn = (store: Store, scope: typeof doc | typeof brain) =>
    store.getCommentsSnapshot(scope).threads.map((listedThread) => listedThread.status);

  test('a scope whose own read after the answer succeeded shows that read, and leaving a scope whose read failed ends the change', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue(listed([thread()]));
    store.retainCommentThreads(brain);
    const leaveDocument = store.retainCommentThreads(doc);
    await ready(store);
    await vi.waitFor(() => expect(statusIn(store, doc)).toEqual(['open']));
    await vi.waitFor(() => expect(statusIn(store, brain)).toEqual(['open']));
    const change = store.showCommentThreadChange(brain, thread(), { kind: 'resolve' });
    expect([statusIn(store, brain), statusIn(store, doc)]).toEqual([['resolved'], ['resolved']]);
    listCommentThreads.mockImplementation(async (request) =>
      request.documentId === undefined ? listed([thread()]) : unavailable,
    );

    change.answered('applied');

    await vi.waitFor(() =>
      expect(store.getCommentsSnapshot(doc).failure?.reason).toBe('unavailable'),
    );
    await vi.waitFor(() => expect(store.getCommentsSnapshot(brain).refreshing).toBe(false));
    expect([statusIn(store, brain), statusIn(store, doc)]).toEqual([['open'], ['resolved']]);

    leaveDocument();

    store.retainCommentThreads(doc);
    expect(statusIn(store, doc)).toEqual(['open']);
  });

  test('an unconfirmed change whose reads keep failing stops showing, while the card still waits for a read that succeeds', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue(listed([thread()]));
    await ready(store, doc);
    const change = store.showCommentThreadChange(doc, thread(), { kind: 'resolve' });
    listCommentThreads.mockResolvedValue(unavailable);
    const outcomes: string[] = [];

    change.answered('unconfirmed');
    const wait = change.listed(new AbortController().signal);
    void wait.then((outcome) => outcomes.push(outcome));

    await vi.waitFor(() =>
      expect(store.getCommentsSnapshot(doc).failure?.reason).toBe('unavailable'),
    );
    expect(statusIn(store, doc)).toEqual(['open']);
    await store.refreshCommentThreads(doc);
    expect(statusIn(store, doc)).toEqual(['open']);
    expect(outcomes).toEqual([]);

    listCommentThreads.mockResolvedValue(listed([thread({ status: 'resolved' })]));
    await store.refreshCommentThreads(doc);

    await expect(wait).resolves.toBe('listed');
    expect(statusIn(store, doc)).toEqual(['resolved']);
  });

  test('an answered change asks for its own read rather than trusting the list it already has', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue(listed([thread()]));
    await ready(store, doc);
    const reads = listCommentThreads.mock.calls.length;
    const change = store.showCommentThreadChange(doc, thread(), { kind: 'resolve' });

    change.answered('unconfirmed');

    await expect(change.listed(new AbortController().signal)).resolves.toBe('listed');
    expect(listCommentThreads).toHaveBeenCalledTimes(reads + 1);
  });

  test('the card that waits going away resolves its wait as abandoned', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue(listed([thread()]));
    await ready(store, doc);
    const pending = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(pending.promise);
    const change = store.showCommentThreadChange(doc, thread(), { kind: 'resolve' });
    change.answered('unconfirmed');
    const owner = new AbortController();

    const wait = change.listed(owner.signal);
    owner.abort();
    pending.resolve(listed([thread()]));

    await expect(wait).resolves.toBe('abandoned');
  });

  test('a workspace switch with a change pending leaves the new workspace untouched by its late answer', async () => {
    const store = await loadStore();
    const { getBrainScope, switchBrainScope } = await import('@/lib/brain-scope');
    const first = { workspaceId: 'workspace-a', docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    const second = { workspaceId: 'workspace-b', docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    listCommentThreads.mockResolvedValue(listed([thread()]));
    store.retainCommentThreads(first);
    await vi.waitFor(() => expect(store.getCommentsSnapshot(first).status).toBe('ready'));
    const change = store.showCommentThreadChange(first, thread(), { kind: 'delete-thread' });

    switchBrainScope(getBrainScope());
    store.retainCommentThreads(second);
    await vi.waitFor(() => expect(store.getCommentsSnapshot(second).status).toBe('ready'));
    const reads = listCommentThreads.mock.calls.length;
    const before = store.getCommentsSnapshot(second);
    change.answered('applied');

    expect(store.getCommentsSnapshot(second)).toBe(before);
    expect(before.threads.map(({ id }) => id)).toEqual(['thread-1']);
    expect(listCommentThreads).toHaveBeenCalledTimes(reads);
    await expect(change.listed(new AbortController().signal)).resolves.toBe('abandoned');
  });

  test('overlapping changes settle on their own, and a refusal restores only its own', async () => {
    const store = await loadStore();
    const uuid = '0198a3c2-7b4e-7c1d-9a2b-3c4d5e6f7a8b';
    const message = (messageId: string) => ({
      brainId: FIXTURE_BRAIN_ID,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      id: messageId,
      threadId: 'thread-1',
      createdBy: { id: 'principal-1', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: messageId,
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
    });
    const both = thread({ messages: [message('message-1'), message(uuid), message('message-3')] });
    listCommentThreads.mockResolvedValue(listed([both]));
    await ready(store, doc);
    const bodies = () =>
      store.getCommentsSnapshot(doc).threads[0]?.messages.map(({ body }) => body);
    const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(read.promise);

    const first = store.showCommentThreadChange(doc, both, {
      kind: 'delete-message',
      messageId: uuid,
    });
    first.answered('applied');
    const second = store.showCommentThreadChange(doc, both, {
      kind: 'delete-message',
      messageId: 'message-3',
    });
    expect(bodies()).toEqual(['message-1']);

    second.failed();
    expect(bodies()).toEqual(['message-1', 'message-3']);

    read.resolve(listed([thread({ messages: [message('message-1'), message('message-3')] })]));
    await vi.waitFor(() => expect(store.getCommentsSnapshot(doc).refreshing).toBe(false));
    expect(bodies()).toEqual(['message-1', 'message-3']);
  });

  test('an applied change settles on its own read while an overlapping one is still unanswered', async () => {
    const store = await loadStore();
    const uuid = '0198a3c2-7b4e-7c1d-9a2b-3c4d5e6f7a8b';
    const message = (messageId: string) => ({
      brainId: FIXTURE_BRAIN_ID,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      id: messageId,
      threadId: 'thread-1',
      createdBy: { id: 'principal-1', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: messageId,
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
    });
    const all = thread({ messages: [message('message-1'), message(uuid), message('message-3')] });
    listCommentThreads.mockResolvedValue(listed([all]));
    await ready(store, doc);
    const bodies = () =>
      store.getCommentsSnapshot(doc).threads[0]?.messages.map(({ body }) => body);
    const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    listCommentThreads.mockReturnValueOnce(read.promise);
    const first = store.showCommentThreadChange(doc, all, {
      kind: 'delete-message',
      messageId: uuid,
    });
    first.answered('applied');
    const second = store.showCommentThreadChange(doc, all, {
      kind: 'delete-message',
      messageId: 'message-3',
    });
    expect(bodies()).toEqual(['message-1']);

    read.resolve(listed([all]));
    await vi.waitFor(() => expect(bodies()).toEqual(['message-1', uuid]));

    second.failed();
    expect(bodies()).toEqual(['message-1', uuid, 'message-3']);
  });

  test('a delete the list confirms after an unconfirmed answer releases the posted copy of a new thread', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue(listed([]));
    await ready(store, doc);
    store.showPostedCommentThread(thread());
    expect(store.getCommentsSnapshot(doc).threads).toHaveLength(1);
    const change = store.showCommentThreadChange(doc, thread(), { kind: 'delete-thread' });
    expect(store.getCommentsSnapshot(doc).threads).toHaveLength(0);

    change.answered('unconfirmed');

    await expect(change.listed(new AbortController().signal)).resolves.toBe('listed');
    expect(store.getCommentsSnapshot(doc).threads).toHaveLength(0);
  });

  test('the shown list keeps its identity while neither the list nor the changes move', async () => {
    const store = await loadStore();
    listCommentThreads.mockResolvedValue(listed([thread()]));
    await ready(store, doc);
    store.showCommentThreadChange(doc, thread(), { kind: 'resolve' });
    const shown = store.getCommentsSnapshot(doc).threads;
    listCommentThreads.mockReturnValueOnce(new Promise(() => {}));

    void store.refreshCommentThreads(doc);

    expect(store.getCommentsSnapshot(doc).refreshing).toBe(true);
    expect(store.getCommentsSnapshot(doc).threads).toBe(shown);
  });
});

describe('a thread that leaves the list', () => {
  test('a successful read without the open thread closes it; a read of another document does not', async () => {
    const store = await loadStore();
    const bus = await import('./thread-bus');
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    bus.emitOpenThread('thread-1');

    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    await store.refreshCommentThreads({ workspaceId: null, docId: 'doc-2' });
    expect(bus.getOpenThread()).toBe('thread-1');
    listCommentThreads.mockResolvedValue(unavailable);
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    expect(bus.getOpenThread()).toBe('thread-1');

    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });
    expect(bus.getOpenThread()).toBeNull();
  });

  test('a posted thread the list does not have yet stays open across a read without it', async () => {
    const store = await loadStore();
    const bus = await import('./thread-bus');
    const scope = { workspaceId: null, docId: 'doc_01m7p56r9wf3jtg6dpvx1et023' };
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });
    await store.refreshCommentThreads(scope);
    store.showPostedCommentThread(thread({ id: 'thread-posted', createdAt: 3000 }));
    bus.emitOpenThread('thread-posted');

    await store.refreshCommentThreads(scope);

    expect(store.getCommentsSnapshot(scope).threads.map((each) => each.id)).toContain(
      'thread-posted',
    );
    expect(bus.getOpenThread()).toBe('thread-posted');
    bus.emitOpenThread(null);
  });

  test('a thread opened before its document first loads stays open after that load', async () => {
    const store = await loadStore();
    const bus = await import('./thread-bus');
    bus.emitOpenThread('thread-linked');
    listCommentThreads.mockResolvedValue({ ok: true, value: [thread()] });

    await store.refreshCommentThreads({
      workspaceId: null,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    });

    expect(bus.getOpenThread()).toBe('thread-linked');
    bus.emitOpenThread(null);
  });
});
