import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import type { CommentsResult } from './v1-client';

const listCommentThreads =
  vi.fn<(request: { documentId?: string }) => Promise<CommentsResult<readonly CommentThread[]>>>();

vi.mock('./v1-client', () => ({ listCommentThreads }));
const workspaceId = vi.fn<() => string | null>(() => null);
vi.mock('@/lib/client-fetch', () => ({ currentBrainScopeId: () => workspaceId() }));

function thread(docId: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: `thread-of-${docId}`,
    documentId: docId,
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
        documentId: docId,
        id: 'message-1',
        threadId: `thread-of-${docId}`,
        createdBy: { id: 'principal-1', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'still accurate?',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

type Store = typeof import('./v1-store');

async function loadStore(): Promise<Store> {
  vi.resetModules();
  return import('./v1-store');
}

beforeEach(() => {
  vi.clearAllMocks();
  workspaceId.mockReturnValue(null);
  listCommentThreads.mockImplementation(async ({ documentId: docId }) => ({
    ok: true,
    value: [thread(docId ?? 'project')],
  }));
});

afterEach(() => cleanup());

function Threads({ store, docId }: { store: Store; docId: string | null }) {
  const snapshot = store.useCommentThreads(docId);
  return (
    <output data-status={snapshot.status}>
      {snapshot.threads.map((each) => each.id).join(',')}
    </output>
  );
}

function Watches({ store, docId }: { store: Store; docId: string }) {
  store.useCommentThreads(docId);
  return null;
}

const listing = { signal: expect.any(AbortSignal), onPage: expect.any(Function) };

describe('the comments hook', () => {
  test('loads the document on mount and renders what the server returned', async () => {
    const store = await loadStore();

    render(<Threads store={store} docId="doc-1" />);

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
    expect(screen.getByRole('status').dataset.status).toBe('ready');
    expect(listCommentThreads).toHaveBeenCalledTimes(1);
  });

  test('switching documents shows the new document, not the old one', async () => {
    const store = await loadStore();
    const view = render(<Threads store={store} docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));

    view.rerender(<Threads store={store} docId="doc-2" />);

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-2'));
  });

  test('switching workspaces reloads the same document in the new scope', async () => {
    const store = await loadStore();
    workspaceId.mockReturnValue('workspace-a');
    const view = render(<Threads store={store} docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));

    workspaceId.mockReturnValue('workspace-b');
    view.rerender(<Threads store={store} docId="doc-1" />);

    await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
    expect(store.getCommentsSnapshot({ workspaceId: 'workspace-a', docId: 'doc-1' }).status).toBe(
      'idle',
    );
    expect(store.getCommentsSnapshot({ workspaceId: 'workspace-b', docId: 'doc-1' }).status).toBe(
      'ready',
    );
  });

  test('a refresh outside React reaches the mounted reader', async () => {
    const store = await loadStore();
    render(<Threads store={store} docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));

    listCommentThreads.mockResolvedValue({
      ok: false,
      reason: 'unavailable',
      status: 503,
      source: 'api',
    });
    await store.refreshCommentThreads(store.currentCommentsScope('doc-1'));

    await waitFor(() => expect(screen.getByRole('status').dataset.status).toBe('error'));
    expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1');
  });

  test('a comment invalidation refreshes loaded document and project views after a rename', async () => {
    const store = await loadStore();
    const view = render(<Threads store={store} docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
    view.rerender(
      <>
        <Watches store={store} docId="doc-1" />
        <Threads store={store} docId={null} />
      </>,
    );
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-project'));
    listCommentThreads.mockClear();

    emitDocumentsChanged(['comments']);

    await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
    expect(listCommentThreads).toHaveBeenCalledWith({ documentId: 'doc-1' }, listing);
    expect(listCommentThreads).toHaveBeenCalledWith({}, listing);
  });

  test('window focus reconciles loaded comments after a dropped event', async () => {
    const store = await loadStore();
    render(<Threads store={store} docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
    listCommentThreads.mockClear();

    window.dispatchEvent(new Event('focus'));

    await waitFor(() =>
      expect(listCommentThreads).toHaveBeenCalledWith({ documentId: 'doc-1' }, listing),
    );
  });
});

describe('comments when the tab is resumed', () => {
  const RESYNC_CHANNELS = [
    'files',
    'backlinks',
    'graph',
    'local-targets',
    'sync-status',
    'comments',
  ] as const;

  function returnToTab(): void {
    window.dispatchEvent(new Event('blur'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    window.dispatchEvent(new Event('focus'));
  }

  async function quiet(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  async function mountWithSystemChannel() {
    const store = await loadStore();
    const liveness = await import('@/lib/system-channel-liveness');
    const socket = { connected: true };
    const channel = liveness.bindSystemChannel(() => socket.connected);
    channel.live();
    render(
      <>
        <Threads store={store} docId="doc-1" />
        <Threads store={store} docId={null} />
      </>,
    );
    await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
    await quiet();
    listCommentThreads.mockClear();
    return { store, socket, channel };
  }

  test('while the system socket stays live, focus and tab switches never refetch comments', async () => {
    const { channel } = await mountWithSystemChannel();

    for (let switches = 0; switches < 5; switches += 1) returnToTab();
    window.dispatchEvent(new Event('focus'));
    await quiet();

    expect(listCommentThreads).not.toHaveBeenCalled();
    channel.release();
  });

  test('a socket that dropped refreshes each comment view exactly once, when it resyncs', async () => {
    const { socket, channel } = await mountWithSystemChannel();

    socket.connected = false;
    returnToTab();
    await quiet();
    socket.connected = true;
    channel.live();
    emitDocumentsChanged([...RESYNC_CHANNELS]);
    await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
    returnToTab();
    await quiet();

    expect(listCommentThreads).toHaveBeenCalledTimes(2);
    expect(listCommentThreads).toHaveBeenCalledWith({ documentId: 'doc-1' }, listing);
    expect(listCommentThreads).toHaveBeenCalledWith({}, listing);
    channel.release();
  });

  test('a comment view that failed to load is retried on the next return even with a live socket', async () => {
    const store = await loadStore();
    const liveness = await import('@/lib/system-channel-liveness');
    const channel = liveness.bindSystemChannel(() => true);
    channel.live();
    listCommentThreads.mockResolvedValueOnce({
      ok: false,
      reason: 'unavailable',
      status: 503,
      source: 'api',
    });
    render(<Threads store={store} docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').dataset.status).toBe('error'));
    listCommentThreads.mockClear();

    returnToTab();

    await waitFor(() => expect(screen.getByRole('status').dataset.status).toBe('ready'));
    expect(listCommentThreads).toHaveBeenCalledTimes(1);
    channel.release();
  });
});

describe('comments when switching back to a document', () => {
  async function quiet(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  async function bindLiveChannel() {
    const liveness = await import('@/lib/system-channel-liveness');
    const socket = { connected: true };
    const channel = liveness.bindSystemChannel(() => socket.connected);
    channel.live();
    return { socket, channel };
  }

  async function openTwoDocuments(store: Store) {
    const view = render(<Threads store={store} docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
    view.rerender(<Threads store={store} docId="doc-2" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-2'));
    await quiet();
    return view;
  }

  function docReads(docId: string): number {
    return listCommentThreads.mock.calls.filter(([request]) => request.documentId === docId).length;
  }

  test('with a live system socket, switching back to an editor tab reuses its loaded comments', async () => {
    const store = await loadStore();
    const { channel } = await bindLiveChannel();
    const view = await openTwoDocuments(store);

    for (let switches = 0; switches < 5; switches += 1) {
      view.rerender(<Threads store={store} docId="doc-1" />);
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
      view.rerender(<Threads store={store} docId="doc-2" />);
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-2'));
    }
    await quiet();

    expect(docReads('doc-1')).toBe(1);
    expect(docReads('doc-2')).toBe(1);
    channel.release();
  });

  test('a comment change while a document was in the background refetches it when the user switches back', async () => {
    const store = await loadStore();
    const { channel } = await bindLiveChannel();
    const view = await openTwoDocuments(store);

    emitDocumentsChanged(['comments']);
    await waitFor(() => expect(docReads('doc-2')).toBe(2));
    expect(docReads('doc-1')).toBe(1);
    view.rerender(<Threads store={store} docId="doc-1" />);

    await waitFor(() => expect(docReads('doc-1')).toBe(2));
    channel.release();
  });

  test('while the socket is down, switching back waits for the resync instead of refetching', async () => {
    const store = await loadStore();
    const { socket, channel } = await bindLiveChannel();
    const view = await openTwoDocuments(store);

    socket.connected = false;
    view.rerender(<Threads store={store} docId="doc-1" />);
    await quiet();
    expect(docReads('doc-1')).toBe(1);

    socket.connected = true;
    channel.live();
    emitDocumentsChanged(['files', 'comments']);
    await waitFor(() => expect(docReads('doc-1')).toBe(2));
    view.rerender(<Threads store={store} docId="doc-2" />);
    await waitFor(() => expect(docReads('doc-2')).toBe(2));
    channel.release();
  });

  test('without a system socket, switching back refetches the document, as before', async () => {
    const store = await loadStore();
    const view = await openTwoDocuments(store);

    view.rerender(<Threads store={store} docId="doc-1" />);

    await waitFor(() => expect(docReads('doc-1')).toBe(2));
  });
});
