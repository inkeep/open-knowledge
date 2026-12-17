import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { BrainScopeBoundary } from '@/cloud-web/BrainScopeBoundary';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import type { CommentsResult } from './v1-client';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads:
    vi.fn<
      (
        request: { documentId?: string },
        options?: { readonly signal?: AbortSignal },
      ) => Promise<CommentsResult<readonly CommentThread[]>>
    >(),
}));

vi.mock('./v1-client', () => ({ listCommentThreads }));

import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { bindSystemChannel } from '@/lib/system-channel-liveness';
import {
  currentCommentsScope,
  getCommentsSnapshot,
  refreshCommentThreads,
  showCommentThreadChange,
  useCommentThreads,
  useDeletedCommentThreadIds,
} from './v1-store';

beforeEach(() => {
  setBrowserBrainId('project-1');
  listCommentThreads.mockImplementation(async ({ documentId: docId }) => ({
    ok: true,
    value: [thread(docId ?? 'project')],
  }));
});

let sequence = 0;

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  listCommentThreads.mockReset();
  setBrowserBrainId(null);
  vi.restoreAllMocks();
});

function documentIds(): readonly [string, string] {
  sequence += 1;
  return [`pane-a-${sequence}`, `pane-b-${sequence}`];
}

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

function Pane({ docId }: { docId: string }) {
  const snapshot = useCommentThreads(docId);
  return (
    <output aria-label={docId} data-status={snapshot.status}>
      {snapshot.threads.map((each) => each.id).join(',')}
    </output>
  );
}

function Panes({ docIds }: { docIds: readonly string[] }) {
  return docIds.map((docId) => <Pane key={docId} docId={docId} />);
}

function pane(docId: string): HTMLElement {
  return screen.getByRole('status', { name: docId });
}

test('a pane whose first read was still in flight when a second pane opened shows its comments', async () => {
  const [first, second] = documentIds();
  const firstRead = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValueOnce(firstRead.promise);
  const view = render(<Panes docIds={[first]} />);
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(1));
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread(second)] });

  view.rerender(<Panes docIds={[first, second]} />);
  await waitFor(() => expect(pane(second).dataset.status).toBe('ready'));
  await act(async () => firstRead.resolve({ ok: true, value: [thread(first)] }));

  await waitFor(() => expect(pane(first).dataset.status).toBe('ready'));
  expect(pane(first).textContent).toBe(`thread-of-${first}`);
  expect(pane(second).textContent).toBe(`thread-of-${second}`);
});

test('a background refresh of another document leaves the open document following comment changes', async () => {
  const [open, background] = documentIds();
  listCommentThreads.mockResolvedValue({ ok: true, value: [] });
  render(<Panes docIds={[open]} />);
  await waitFor(() => expect(pane(open).dataset.status).toBe('ready'));
  await act(async () => {
    await refreshCommentThreads({ workspaceId: 'project-1', docId: background });
  });
  listCommentThreads.mockClear();
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread(open)] });

  act(() => emitDocumentsChanged(['comments']));

  await waitFor(() => expect(pane(open).textContent).toBe(`thread-of-${open}`));
  expect(listCommentThreads.mock.calls.map(([request]) => request)).toEqual([{ documentId: open }]);
});

test('a change on another channel reads no comments, while a comments change rereads the open document', async () => {
  const [open] = documentIds();
  listCommentThreads.mockResolvedValue({ ok: true, value: [] });
  render(<Panes docIds={[open]} />);
  await waitFor(() => expect(pane(open).dataset.status).toBe('ready'));
  listCommentThreads.mockClear();

  act(() => emitDocumentsChanged(['files', 'backlinks', 'graph']));
  await act(async () => {});
  expect(listCommentThreads).not.toHaveBeenCalled();

  act(() => emitDocumentsChanged(['comments']));
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(1));
  expect(listCommentThreads.mock.calls[0]?.[0]).toEqual({ documentId: open });
});

function DeletedThreads() {
  return <output aria-label="deleted threads">{useDeletedCommentThreadIds().join(',')}</output>;
}

function deletedThreads(): string {
  return screen.getByRole('status', { name: 'deleted threads' }).textContent ?? '';
}

function named(docId: string): boolean {
  return deletedThreads().split(',').includes(`thread-of-${docId}`);
}

async function openDocument(docId: string): Promise<void> {
  render(
    <>
      <Pane docId={docId} />
      <DeletedThreads />
    </>,
  );
  await waitFor(() => expect(pane(docId).dataset.status).toBe('ready'));
}

const listedThreads = (threads: readonly CommentThread[]) => ({
  ok: true as const,
  value: threads,
});

test('a deleted thread is named for the outbox as soon as the delete shows, and no longer once the server refuses it', async () => {
  const [docId] = documentIds();
  listCommentThreads.mockResolvedValue(listedThreads([thread(docId)]));
  await openDocument(docId);

  let change: ReturnType<typeof showCommentThreadChange> | undefined;
  act(() => {
    change = showCommentThreadChange({ workspaceId: 'project-1', docId }, thread(docId), {
      kind: 'delete-thread',
    });
  });
  expect(named(docId)).toBe(true);

  act(() => change?.failed());

  expect(named(docId)).toBe(false);
});

test('an unconfirmed delete stays named only when the list read after it confirms the thread is gone', async () => {
  const [docId] = documentIds();
  const scope = { workspaceId: 'project-1', docId };
  listCommentThreads.mockResolvedValue(listedThreads([thread(docId)]));
  await openDocument(docId);

  act(() =>
    showCommentThreadChange(scope, thread(docId), { kind: 'delete-thread' }).answered(
      'unconfirmed',
    ),
  );
  await waitFor(() => expect(named(docId)).toBe(false));
  expect(pane(docId).textContent).toBe(`thread-of-${docId}`);

  listCommentThreads.mockResolvedValue(listedThreads([]));
  act(() =>
    showCommentThreadChange(scope, thread(docId), { kind: 'delete-thread' }).answered(
      'unconfirmed',
    ),
  );
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(pane(docId).dataset.status).toBe('ready'));

  expect(named(docId)).toBe(true);
});

test('an applied delete stays named after the list settles it, until the workspace changes', async () => {
  const [docId] = documentIds();
  listCommentThreads.mockResolvedValue(listedThreads([thread(docId)]));
  await openDocument(docId);
  listCommentThreads.mockResolvedValue(listedThreads([]));

  act(() =>
    showCommentThreadChange({ workspaceId: 'project-1', docId }, thread(docId), {
      kind: 'delete-thread',
    }).answered('applied'),
  );
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(pane(docId).dataset.status).toBe('ready'));
  expect(named(docId)).toBe(true);

  act(() => switchBrainScope(getBrainScope()));

  expect(deletedThreads()).toBe('');
});

function Threads({ docId }: { docId: string | null }) {
  const snapshot = useCommentThreads(docId);
  return (
    <output data-status={snapshot.status}>
      {snapshot.threads.map((each) => each.id).join(',')}
    </output>
  );
}

function Watches({ docId }: { docId: string }) {
  useCommentThreads(docId);
  return null;
}

const listing = { signal: expect.any(AbortSignal), onPage: expect.any(Function) };

describe('the comments hook', () => {
  test('loads the document on mount and renders what the server returned', async () => {
    render(<Threads docId="doc-1" />);

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
    expect(screen.getByRole('status').dataset.status).toBe('ready');
    expect(listCommentThreads).toHaveBeenCalledTimes(1);
  });

  test('switching documents shows the new document, not the old one', async () => {
    const view = render(<Threads docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));

    view.rerender(<Threads docId="doc-2" />);

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-2'));
  });

  test('switching workspaces reloads the same document in the new scope', async () => {
    const documentInWorkspace = (brainPath: string) => (
      <BrainScopeBoundary brainPath={brainPath} fallback={null}>
        <Threads docId="doc-1" />
      </BrainScopeBoundary>
    );
    const view = render(documentInWorkspace('workspace-a'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));

    view.rerender(documentInWorkspace('workspace-b'));

    await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
    expect(getCommentsSnapshot({ workspaceId: 'workspace-a', docId: 'doc-1' }).status).toBe('idle');
    expect(getCommentsSnapshot({ workspaceId: 'workspace-b', docId: 'doc-1' }).status).toBe(
      'ready',
    );
  });

  test('a refresh outside React reaches the mounted reader', async () => {
    render(<Threads docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));

    listCommentThreads.mockResolvedValue({
      ok: false,
      reason: 'unavailable',
      status: 503,
      source: 'api',
    });
    await refreshCommentThreads(currentCommentsScope('doc-1'));

    await waitFor(() => expect(screen.getByRole('status').dataset.status).toBe('error'));
    expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1');
  });

  test('a comment invalidation refreshes loaded document and project views after a rename', async () => {
    const view = render(<Threads docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
    view.rerender(
      <>
        <Watches docId="doc-1" />
        <Threads docId={null} />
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
    render(<Threads docId="doc-1" />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
    listCommentThreads.mockClear();

    window.dispatchEvent(new Event('focus'));

    await waitFor(() =>
      expect(listCommentThreads).toHaveBeenCalledWith({ documentId: 'doc-1' }, listing),
    );
  });
});

function bindLiveChannel() {
  const socket = { connected: true };
  const channel = bindSystemChannel(() => socket.connected);
  onTestFinished(channel.release);
  channel.live();
  return { socket, channel };
}

async function flushRefreshWindow(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
}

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
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    visibility.mockRestore();
    window.dispatchEvent(new Event('focus'));
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function mountWithSystemChannel() {
    const { socket, channel } = bindLiveChannel();
    render(
      <>
        <Threads docId="doc-1" />
        <Threads docId={null} />
      </>,
    );
    await vi.waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
    await flushRefreshWindow();
    listCommentThreads.mockClear();
    return { socket, channel };
  }

  test('while the system socket stays live, focus and tab switches never refetch comments', async () => {
    await mountWithSystemChannel();

    for (let switches = 0; switches < 5; switches += 1) returnToTab();
    window.dispatchEvent(new Event('focus'));
    await flushRefreshWindow();

    expect(listCommentThreads).not.toHaveBeenCalled();
  });

  test('a socket that dropped refreshes each comment view exactly once, when it resyncs', async () => {
    const { socket, channel } = await mountWithSystemChannel();

    socket.connected = false;
    returnToTab();
    await flushRefreshWindow();
    socket.connected = true;
    channel.live();
    emitDocumentsChanged([...RESYNC_CHANNELS]);
    await vi.waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
    returnToTab();
    await flushRefreshWindow();

    expect(listCommentThreads).toHaveBeenCalledTimes(2);
    expect(listCommentThreads).toHaveBeenCalledWith({ documentId: 'doc-1' }, listing);
    expect(listCommentThreads).toHaveBeenCalledWith({}, listing);
  });

  test('a comment view that failed to load is retried on the next return even with a live socket', async () => {
    const channel = bindSystemChannel(() => true);
    onTestFinished(channel.release);
    channel.live();
    listCommentThreads.mockResolvedValueOnce({
      ok: false,
      reason: 'unavailable',
      status: 503,
      source: 'api',
    });
    render(<Threads docId="doc-1" />);
    await vi.waitFor(() => expect(screen.getByRole('status').dataset.status).toBe('error'));
    listCommentThreads.mockClear();

    returnToTab();

    await vi.waitFor(() => expect(screen.getByRole('status').dataset.status).toBe('ready'));
    expect(listCommentThreads).toHaveBeenCalledTimes(1);
  });
});

describe('comments when switching back to a document', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function openTwoDocuments() {
    const view = render(<Threads docId="doc-1" />);
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'));
    view.rerender(<Threads docId="doc-2" />);
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe('thread-of-doc-2'));
    await flushRefreshWindow();
    return view;
  }

  function docReads(docId: string): number {
    return listCommentThreads.mock.calls.filter(([request]) => request.documentId === docId).length;
  }

  test('with a live system socket, switching back to an editor tab reuses its loaded comments', async () => {
    bindLiveChannel();
    const view = await openTwoDocuments();

    for (let switches = 0; switches < 5; switches += 1) {
      view.rerender(<Threads docId="doc-1" />);
      await vi.waitFor(() =>
        expect(screen.getByRole('status').textContent).toBe('thread-of-doc-1'),
      );
      view.rerender(<Threads docId="doc-2" />);
      await vi.waitFor(() =>
        expect(screen.getByRole('status').textContent).toBe('thread-of-doc-2'),
      );
    }
    await flushRefreshWindow();

    expect(docReads('doc-1')).toBe(1);
    expect(docReads('doc-2')).toBe(1);
  });

  test('a comment change while a document was in the background refetches it when the user switches back', async () => {
    bindLiveChannel();
    const view = await openTwoDocuments();

    emitDocumentsChanged(['comments']);
    await vi.waitFor(() => expect(docReads('doc-2')).toBe(2));
    expect(docReads('doc-1')).toBe(1);
    view.rerender(<Threads docId="doc-1" />);

    await vi.waitFor(() => expect(docReads('doc-1')).toBe(2));
  });

  test('while the socket is down, switching back waits for the resync instead of refetching', async () => {
    const { socket, channel } = bindLiveChannel();
    const view = await openTwoDocuments();

    socket.connected = false;
    view.rerender(<Threads docId="doc-1" />);
    await flushRefreshWindow();
    expect(docReads('doc-1')).toBe(1);

    socket.connected = true;
    channel.live();
    emitDocumentsChanged(['files', 'comments']);
    await vi.waitFor(() => expect(docReads('doc-1')).toBe(2));
    view.rerender(<Threads docId="doc-2" />);
    await vi.waitFor(() => expect(docReads('doc-2')).toBe(2));
  });

  test('without a system socket, switching back refetches the document, as before', async () => {
    const view = await openTwoDocuments();

    view.rerender(<Threads docId="doc-1" />);

    await vi.waitFor(() => expect(docReads('doc-1')).toBe(2));
  });
});
