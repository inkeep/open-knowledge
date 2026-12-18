import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { render } from '@/test-utils/render-with-queries.test-helper';
import type { CommentOutboxEntries, CommentOutboxRecord } from './comment-draft-repository';
import { threadToggle } from './machines/thread-selection-machine';
import type { CommentsSnapshot } from './v1-store';

const outboxEntries = vi.fn(
  async (): Promise<CommentOutboxEntries> => ({ records: [], unreadable: [] }),
);
const storageError = new Error('storage unavailable');
let snapshot: CommentsSnapshot;
const refreshCommentThreads = vi.fn(async (_scope?: unknown) => snapshot);
const useCommentThreads = vi.fn(() => snapshot);
const revealComment = vi.fn();
const emitOpenThread = vi.fn();
const reattachCommentThread = vi.fn(() => ({ ok: true }));
const setCommentThreadStatus = vi.fn();
const deleteAnchoredCommentThread = vi.fn();
const deleteCommentThread = vi.fn();
const readCommentThread = vi.fn();
const saveCommentAnchorCleanup = vi.fn(async () => {});
const clearCommentAnchorCleanup = vi.fn(async () => {});
const commentMarkCleanupNeeded = vi.fn(() => true);
let openThreadId: string | null = null;
let draftScope: { backendId: string; brainKey: string; principalId: string } | null = null;

vi.doMock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => draftScope,
}));

vi.doMock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  openCommentDraftSession: async () => ({}),
  saveCommentAnchorCleanup,
  clearCommentAnchorCleanup,
  listCommentOutboxEntries: outboxEntries,
  commentDraftStorageFailure: (error: unknown) => (error === storageError ? 'unavailable' : null),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));

vi.doMock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  refreshCommentThreads,
  showCommentThreadChange: (scope: unknown) => ({
    answered: () => void refreshCommentThreads(scope),
    failed: () => {},
    listed: () => new Promise<never>(() => {}),
  }),
  useCommentThreads,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
}));

vi.doMock('./reveal-comment', () => ({ revealComment }));

vi.doMock('./v1-client', () => ({
  createCommentThread: vi.fn(),
  deleteCommentThread,
  updateCommentThread: vi.fn(),
  deleteCommentMessage: vi.fn(),
  editCommentMessage: vi.fn(),
  readCommentThread,
  replyToCommentThread: vi.fn(),
}));

vi.doMock('./v1-lifecycle', async (importOriginal) => ({
  deleteAnchoredCommentThread,
  deriveCommentThreadAnchorStates: (_editor: Editor, threads: readonly CommentThread[]) =>
    threads.map((thread) => ({
      thread,
      anchorState: thread.id === 'lost' ? 'context-lost' : 'attached',
      anchorText:
        thread.id === 'lost'
          ? null
          : thread.target.kind === 'text' && thread.target.quote
            ? thread.target.quote
            : `${thread.id} quote`,
    })),
  commentMarkCleanupNeeded,
  locateCommentThreadRanges: () => [],
  isReadOnlyCommentEditor: (await importOriginal<typeof import('./v1-lifecycle')>())
    .isReadOnlyCommentEditor,
  reattachCommentThread,
  setCommentThreadStatus,
}));

vi.doMock('./thread-bus', () => ({
  emitOpenThread,
  toggleThread: (threadId: string, open: () => void) => {
    if (threadToggle(openThreadId, threadId) === 'close') emitOpenThread(null);
    else open();
  },
  forgetThread: () => {},
  getThreadCardFocusRequest: () => null,
  pointAtThread: () => {},
  releaseThread: () => {},
  subscribeOpenThread: () => () => {},
  takeThreadCardFocusRequest: () => false,
  useOpenThread: () => openThreadId,
}));

const { V1CommentsPanel } = await import('./V1CommentsPanel');

function thread(threadId: string, status: 'open' | 'resolved'): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: 'doc-1',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status,
    createdAt: status === 'open' ? 1000 : 2000,
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc-1',
        id: `message-${threadId}`,
        threadId,
        createdBy: { id: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${threadId} body`,
        createdAt: status === 'open' ? 1000 : 2000,
        updatedAt: null,
      },
    ],
  };
}

function renderPanel(overrides: Partial<Parameters<typeof V1CommentsPanel>[0]> = {}) {
  return render(
    <TooltipProvider>
      <V1CommentsPanel
        docId="doc-1"
        documentPath="config.json"
        editor={{ on: () => {}, off: () => {}, isEditable: true } as unknown as Editor}
        principalId="principal-me"
        {...overrides}
      />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  openThreadId = null;
  draftScope = null;
  snapshot = {
    status: 'ready',
    threads: [thread('attached', 'open'), thread('lost', 'open'), thread('resolved', 'resolved')],
    refreshing: false,
    failure: null,
  };
  vi.clearAllMocks();
  outboxEntries.mockReset().mockResolvedValue({ records: [], unreadable: [] });
  readCommentThread.mockImplementation(async (threadId: string) => ({
    ok: true,
    value: {
      ...thread(threadId, 'open'),
      passage:
        threadId === 'lost'
          ? { kind: 'lost' as const, reason: null }
          : { kind: 'current' as const, text: `${threadId} restored passage` },
    },
  }));
  deleteCommentThread.mockResolvedValue({ ok: true, value: 'attached' });
});

afterEach(() => cleanup());

describe('SQLite comments panel', () => {
  test('allows selecting replacement text after the first click', async () => {
    reattachCommentThread.mockImplementationOnce(() => ({
      ok: false,
      reason: 'invalid-selection',
    }));
    renderPanel();

    const button = screen.getByRole('button', { name: 'Re-place on selected text' });
    fireEvent.click(button);
    await waitFor(() => expect(reattachCommentThread).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(button);
    await waitFor(() => expect(reattachCommentThread).toHaveBeenCalledTimes(2));
    expect(emitOpenThread).toHaveBeenCalledWith('lost');
  });

  test('separates context-lost threads and hides resolved threads and legacy queue controls', () => {
    renderPanel();

    expect(screen.getByText('attached body')).toBeTruthy();
    expect(screen.getByText('lost body')).toBeTruthy();
    expect(screen.getAllByText('Context lost')).toHaveLength(1);
    expect(screen.queryByText('resolved body')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText(/send to ai/i)).toBeNull();
  });

  test('shows document-level comments in the normal list without a lost-context warning', () => {
    snapshot = {
      status: 'ready',
      threads: [{ ...thread('document', 'open'), target: { kind: 'document' } }],
      refreshing: false,
      failure: null,
    };
    renderPanel({ editor: null });

    expect(screen.getByText('document body')).toBeTruthy();
    expect(screen.queryByText('Context lost')).toBeNull();
    expect(screen.queryByText('The original text is no longer available.')).toBeNull();
  });

  test('lets the owner delete a restored text thread without a rich-text editor', async () => {
    openThreadId = 'attached';
    snapshot = {
      status: 'ready',
      threads: [thread('attached', 'open')],
      refreshing: false,
      failure: null,
    };
    renderPanel({ editor: null });
    await screen.findByText('“attached restored passage”');

    fireEvent.click(await screen.findByRole('button', { name: 'Delete thread' }));

    await waitFor(() => expect(deleteCommentThread).toHaveBeenCalledWith('attached'));
    expect(deleteAnchoredCommentThread).not.toHaveBeenCalled();
    expect(refreshCommentThreads).toHaveBeenCalledWith({
      workspaceId: 'workspace-1',
      docId: 'doc-1',
    });
  });

  test('makes resolved threads available through the explicit filter', () => {
    renderPanel();

    fireEvent.click(screen.getByRole('button', { name: 'Show resolved' }));

    expect(screen.getByText('resolved body')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show resolved' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  test('shows forbidden and retry states without presenting an empty document', () => {
    snapshot = {
      status: 'error',
      threads: [],
      refreshing: false,
      failure: { ok: false, reason: 'forbidden', status: 403, source: 'api' },
    };
    renderPanel();

    expect(screen.getByRole('alert').textContent).toContain(
      'You do not have access to these comments.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refreshCommentThreads).toHaveBeenCalledWith({
      workspaceId: 'workspace-1',
      docId: 'doc-1',
    });
  });

  test('names a gateway answer instead of an access problem', () => {
    snapshot = {
      status: 'error',
      threads: [],
      refreshing: false,
      failure: { ok: false, reason: 'gateway', status: 403, source: 'gateway' },
    };
    renderPanel();

    expect(screen.getByRole('alert').textContent).toBe(
      'Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
    );
  });

  test.each([
    ['client-outdated', 'Reload the page to keep working with this brain.'],
    ['unauthenticated', 'You do not have access to these comments.'],
    ['unavailable', 'Comments are temporarily unavailable.'],
    ['unreachable', 'Comments are temporarily unavailable.'],
    ['not-found', 'Comments could not be loaded.'],
    ['invalid-request', 'Comments could not be loaded.'],
    ['state-invalid', 'Comments could not be loaded.'],
    ['request-failed', 'Comments could not be loaded.'],
  ] as const)('a load that fails with %s says so in its own words', (reason, text) => {
    snapshot = {
      status: 'error',
      threads: [],
      refreshing: false,
      failure: { ok: false, reason, status: null, source: 'api' },
    };
    renderPanel();

    expect(screen.getByRole('alert').textContent).toBe(text);
  });

  test.each([
    [
      'a hosted page',
      undefined,
      "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
    ],
    [
      'the desktop app',
      {},
      "This version of OpenKnowledge cannot read the server's answer. Update the OpenKnowledge desktop app, then try again.",
    ],
  ])(
    'in %s, a load answered in a shape this build cannot read names the fix that host offers',
    (_name, bridge, text) => {
      const host = window as { okDesktop?: unknown };
      if (bridge === undefined) delete host.okDesktop;
      else host.okDesktop = bridge;
      try {
        snapshot = {
          status: 'error',
          threads: [],
          refreshing: false,
          failure: {
            ok: false,
            reason: 'unreadable',
            status: null,
            source: 'response',
          },
        };
        renderPanel();

        expect(screen.getByRole('alert').textContent).toBe(text);
      } finally {
        delete host.okDesktop;
      }
    },
  );

  test.each([
    [
      'the Worker timing out with GATEWAY_TIMEOUT',
      'unreachable',
      504,
      'api',
      'Comments are temporarily unavailable.',
    ],
  ] as const)(
    'a load failed by %s says so and offers a retry',
    (_name, reason, status, source, text) => {
      snapshot = {
        status: 'error',
        threads: [],
        refreshing: false,
        failure: { ok: false, reason, status, source },
      };
      renderPanel();

      expect(screen.getByRole('alert').textContent).toBe(text);
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    },
  );

  test('a thread deletion that may have been applied refreshes and says it could not be confirmed', async () => {
    openThreadId = 'attached';
    draftScope = { backendId: 'backend', brainKey: 'workspace-1', principalId: 'principal-me' };
    snapshot = {
      status: 'ready',
      threads: [thread('attached', 'open')],
      refreshing: false,
      failure: null,
    };
    deleteAnchoredCommentThread.mockResolvedValue({
      ok: false,
      stage: 'thread-delete',
      failure: { ok: false, reason: 'unconfirmed', status: 504, source: 'api' },
    });
    renderPanel();

    fireEvent.click(screen.getByRole('button', { name: 'Delete thread' }));

    await waitFor(() =>
      expect(refreshCommentThreads).toHaveBeenCalledWith({
        workspaceId: 'workspace-1',
        docId: 'doc-1',
      }),
    );
    expect(screen.getByRole('alert').textContent).toBe(
      'Could not confirm the change. Check the latest comments before trying again.',
    );
    expect(saveCommentAnchorCleanup).toHaveBeenCalledWith({}, 'doc-1', 'attached');
  });

  test('a read-only editor offers no re-placing and saves highlight cleanup for an editable session when it deletes a thread', async () => {
    openThreadId = 'attached';
    draftScope = { backendId: 'backend', brainKey: 'workspace-1', principalId: 'principal-me' };
    snapshot = {
      status: 'ready',
      threads: [thread('attached', 'open'), thread('lost', 'open')],
      refreshing: false,
      failure: null,
    };
    deleteAnchoredCommentThread.mockResolvedValue({ ok: true, threadId: 'attached' });
    renderPanel({
      editor: { on: () => {}, off: () => {}, isEditable: false } as unknown as Editor,
    });

    expect(screen.getByText('lost body')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Re-place on selected text' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete thread' }));

    await waitFor(() => expect(deleteAnchoredCommentThread).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(refreshCommentThreads).toHaveBeenCalled());
    expect(saveCommentAnchorCleanup).toHaveBeenCalledWith({}, 'doc-1', 'attached');
    expect(clearCommentAnchorCleanup).not.toHaveBeenCalled();
  });

  test('a read-only editor deletes a thread without a highlight mark and saves no cleanup', async () => {
    openThreadId = 'attached';
    draftScope = { backendId: 'backend', brainKey: 'workspace-1', principalId: 'principal-me' };
    snapshot = {
      status: 'ready',
      threads: [thread('attached', 'open')],
      refreshing: false,
      failure: null,
    };
    commentMarkCleanupNeeded.mockReturnValueOnce(false);
    deleteAnchoredCommentThread.mockResolvedValue({ ok: true, threadId: 'attached' });
    renderPanel({
      editor: { on: () => {}, off: () => {}, isEditable: false } as unknown as Editor,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete thread' }));

    await waitFor(() => expect(deleteAnchoredCommentThread).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(refreshCommentThreads).toHaveBeenCalled());
    expect(commentMarkCleanupNeeded).toHaveBeenCalledWith(expect.anything(), 'attached');
    expect(saveCommentAnchorCleanup).not.toHaveBeenCalled();
  });

  test('a thread deletion the API refused keeps the thread and asks for a retry without refreshing', async () => {
    openThreadId = 'attached';
    draftScope = { backendId: 'backend', brainKey: 'workspace-1', principalId: 'principal-me' };
    snapshot = {
      status: 'ready',
      threads: [thread('attached', 'open')],
      refreshing: false,
      failure: null,
    };
    deleteAnchoredCommentThread.mockResolvedValue({
      ok: false,
      stage: 'thread-delete',
      failure: { ok: false, reason: 'forbidden', status: 403, source: 'api' },
    });
    renderPanel();

    fireEvent.click(screen.getByRole('button', { name: 'Delete thread' }));

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'The thread could not be deleted. Try again.',
      ),
    );
    expect(refreshCommentThreads).not.toHaveBeenCalled();
  });

  test('a client-outdated action asks for an update without revision recovery', async () => {
    setCommentThreadStatus.mockResolvedValue({
      ok: false,
      reason: 'client-outdated',
      status: 409,
      source: 'api',
    });
    renderPanel();

    fireEvent.click(screen.getAllByRole('button', { name: 'Resolve' })[0] as HTMLElement);

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'Reload the page to keep working with this brain.',
      ),
    );
    expect(refreshCommentThreads).not.toHaveBeenCalled();
  });

  test('refreshes instead of asking for a retry when a change may already have been applied', async () => {
    setCommentThreadStatus.mockResolvedValue({
      ok: false,
      reason: 'unconfirmed',
      status: null,
      source: 'response',
    });
    renderPanel();

    fireEvent.click(screen.getAllByRole('button', { name: 'Resolve' })[0] as HTMLElement);

    await waitFor(() =>
      expect(refreshCommentThreads).toHaveBeenCalledWith({
        workspaceId: 'workspace-1',
        docId: 'doc-1',
      }),
    );
    expect(screen.getByRole('alert').textContent).toBe(
      'Could not confirm the change. Check the latest comments before trying again.',
    );
  });

  test('shows a loading status before the first list result', () => {
    snapshot = { status: 'loading', threads: [], refreshing: false, failure: null };
    renderPanel();

    expect(screen.getByRole('status', { name: 'Comments' })).toBeTruthy();
    expect(screen.queryByText(/no comments yet/i)).toBeNull();
  });

  test('groups the project scope by document and opens a thread from another document', async () => {
    openThreadId = 'current';
    snapshot = {
      status: 'ready',
      threads: [thread('current', 'open'), thread('other', 'open')].map((item, index) => ({
        ...item,
        documentId: index === 0 ? 'doc-1' : 'doc-2',
        path: index === 0 ? 'notes/current.md' : 'guides/other.md',
      })),
      refreshing: false,
      failure: null,
    };

    renderPanel({ view: 'project', scopeSwitch: <div>Project scope switch</div> });

    expect(useCommentThreads).toHaveBeenCalledWith(null);
    expect(screen.getByText('Project scope switch')).toBeTruthy();
    expect(screen.getByText('notes/current.md')).toBeTruthy();
    expect(screen.getByText('guides/other.md')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Delete thread' })).toHaveLength(1);
    await screen.findByText('“other restored passage”');

    fireEvent.click(screen.getByTestId('comment-thread-other'));
    expect(revealComment).toHaveBeenCalledWith({
      documentPath: 'guides/other.md',
      path: 'guides/other.md',
      quote: 'other restored passage',
      threadId: 'other',
      onDestinationComplete: undefined,
    });
  });

  test('opens a quoted thread from another document at its passage', async () => {
    snapshot = {
      status: 'ready',
      threads: [
        {
          ...thread('other', 'open'),
          documentId: 'doc-2',
          path: 'guides/other.md',
          target: { kind: 'text', quote: 'mispelled', prefix: 'The ', suffix: ' word' },
        },
      ],
      refreshing: false,
      failure: null,
    };

    renderPanel({ view: 'project' });
    await screen.findByText('“other restored passage”');

    fireEvent.click(screen.getByTestId('comment-thread-other'));
    expect(revealComment).toHaveBeenCalledWith({
      documentPath: 'guides/other.md',
      path: 'guides/other.md',
      quote: 'other restored passage',
      threadId: 'other',
      context: { kind: 'text', quote: 'mispelled', prefix: 'The ', suffix: ' word' },
      onDestinationComplete: undefined,
    });
  });

  test('folds one project document without hiding the others', () => {
    snapshot = {
      status: 'ready',
      threads: [thread('current', 'open'), thread('other', 'open')].map((item, index) => ({
        ...item,
        documentId: index === 0 ? 'doc-1' : 'doc-2',
        path: index === 0 ? 'notes/current.md' : 'guides/other.md',
      })),
      refreshing: false,
      failure: null,
    };
    renderPanel({ view: 'project' });

    const current = screen.getByRole('button', { name: 'notes/current.md' });
    expect(current.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(current);

    expect(current.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('current body')).toBeNull();
    expect(screen.getByText('other body')).toBeTruthy();

    fireEvent.click(current);
    expect(screen.getByText('current body')).toBeTruthy();
  });

  test('offers thread deletion to the creator after replies exist', () => {
    openThreadId = 'attached';
    snapshot = {
      status: 'ready',
      threads: [thread('attached', 'open')],
      refreshing: false,
      failure: null,
    };
    const view = renderPanel();
    expect(screen.getByRole('button', { name: 'Delete thread' })).toBeTruthy();

    view.rerender(
      <TooltipProvider>
        <V1CommentsPanel
          docId="doc-1"
          editor={{ on: () => {}, off: () => {}, isEditable: true } as unknown as Editor}
          principalId="principal-other"
        />
      </TooltipProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Delete thread' })).toBeNull();

    snapshot = {
      ...snapshot,
      threads: [
        {
          ...thread('attached', 'open'),
          messages: [
            ...thread('attached', 'open').messages,
            {
              brainId: FIXTURE_BRAIN_ID,
              documentId: 'doc-1',
              id: 'reply',
              threadId: 'attached',
              createdBy: { id: 'principal-other', name: '', image: null, email: '' },
              actor: null,
              resolvedDocuments: [],
              resolvedMentions: [],
              body: 'reply',
              createdAt: new Date(2).toISOString(),
              updatedAt: null,
            },
          ],
        },
      ],
    };
    view.rerender(
      <TooltipProvider>
        <V1CommentsPanel
          docId="doc-1"
          editor={{ on: () => {}, off: () => {}, isEditable: true } as unknown as Editor}
          principalId="principal-me"
        />
      </TooltipProvider>,
    );
    expect(screen.getByRole('button', { name: 'Delete thread' })).toBeTruthy();
  });

  test('orders threads by creation time even when an older thread has a newer reply', () => {
    const message = (threadId: string, suffix: string, createdAt: number) => ({
      brainId: FIXTURE_BRAIN_ID,
      documentId: 'doc-1',
      id: `message-${threadId}-${suffix}`,
      threadId,
      createdBy: { id: 'principal-me', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: `${threadId} ${suffix}`,
      createdAt: new Date(createdAt).toISOString(),
      updatedAt: null,
    });
    const replied: CommentThread = {
      ...thread('replied', 'open'),
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
      path: null,
      passage: null,
      messages: [message('replied', 'root', 1000), message('replied', 'reply', 5000)],
    };
    const startedLater: CommentThread = {
      ...thread('started-later', 'open'),
      createdAt: new Date(3000).toISOString(),
      updatedAt: null,
      path: null,
      passage: null,
      messages: [message('started-later', 'root', 3000)],
    };
    snapshot = {
      status: 'ready',
      threads: [replied, startedLater],
      refreshing: false,
      failure: null,
    };

    renderPanel();

    expect(
      screen.getAllByTestId(/^comment-thread-/).map((card) => card.getAttribute('data-testid')),
    ).toEqual(['comment-thread-started-later', 'comment-thread-replied']);
  });

  test('clicking the selected card closes it', () => {
    openThreadId = 'attached';
    renderPanel();

    fireEvent.click(screen.getByTestId('comment-thread-attached'));

    expect(emitOpenThread).toHaveBeenCalledWith(null);
  });

  test('clicking empty panel space closes the selected card', () => {
    openThreadId = 'attached';
    const { container } = renderPanel();
    const body = container.querySelector('[data-slot="panel-body"]');
    expect(body).not.toBeNull();

    if (body) fireEvent.click(body);

    expect(emitOpenThread).toHaveBeenCalledWith(null);
  });
});

describe.each(['doc', 'project'] as const)('comments %s offline loading', (view) => {
  afterEach(() => window.history.replaceState(null, '', '/'));
  test('cloud unreachable comments use plain copy and reload on reconnect', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    snapshot = {
      status: 'error',
      threads: [],
      refreshing: false,
      failure: { ok: false, reason: 'unreachable', status: null },
    };
    const mounted = renderPanel({ view });
    expect(screen.getByRole('alert').textContent).toBe(
      'Not available offline. This will load when you reconnect.',
    );
    refreshCommentThreads.mockImplementationOnce(async () => {
      snapshot = { status: 'ready', threads: [], refreshing: false, failure: null };
      return snapshot;
    });
    await act(async () => notifyConnectionRecovered());
    expect(refreshCommentThreads).toHaveBeenCalledOnce();
    mounted.rerender(
      <TooltipProvider>
        <V1CommentsPanel docId="doc-1" editor={null} principalId="principal-me" view={view} />
      </TooltipProvider>,
    );
    expect(
      screen.queryByText('Not available offline. This will load when you reconnect.'),
    ).toBeNull();
  });
  test.each(['unreachable'] as const)('local or non-network %s retains existing copy', (reason) => {
    snapshot = {
      status: 'error',
      threads: [],
      refreshing: false,
      failure: { ok: false, reason, status: null },
    };
    renderPanel({ view });
    expect(screen.getByRole('alert').textContent).toBe('Comments are temporarily unavailable.');
  });
});

test.each(['failed', 'confirmed'] as const)(
  'collapsed project groups keep %s replies available in the panel',
  async (status) => {
    draftScope = { backendId: 'backend', brainKey: 'workspace', principalId: 'principal-me' };
    const record: CommentOutboxRecord = {
      schemaVersion: 1,
      account: 'account',
      scope: 'scope',
      draftId: 'reply',
      docId: 'doc-1',
      status,
      attempts: 1,
      nextAttemptAt: 0,
      lastStatus: 403,
      threadId: status === 'confirmed' ? 'attached' : null,
      displayDraft: { body: 'Recover this reply', mentions: [] },
      operation: {
        kind: 'reply',
        operationId: '0198a3c2-7b4e-7c1d-9a2b-3c4d5e6f7a8c',
        clientCreatedAt: 1,
        threadId: 'attached',
        payload: { body: 'Recover this reply' },
      },
    };
    outboxEntries.mockResolvedValue({ records: [record], unreadable: [] });
    renderPanel({ view: 'project' });
    const optimistic = await screen.findByTestId(
      'comment-outbox-0198a3c2-7b4e-7c1d-9a2b-3c4d5e6f7a8c',
    );
    expect(screen.getByTestId('comment-thread-attached').contains(optimistic)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'doc-1', exact: true }));
    await waitFor(() => expect(screen.queryByTestId('comment-thread-attached')).toBeNull());
    const collapsedReply = await screen.findByTestId(
      'comment-outbox-0198a3c2-7b4e-7c1d-9a2b-3c4d5e6f7a8c',
    );
    expect(within(collapsedReply).getByText('Reply')).toBeTruthy();
    expect(within(collapsedReply).getByText('doc-1')).toBeTruthy();
    expect(within(collapsedReply).getByText('“attached body”')).toBeTruthy();
    expect(screen.getByRole('article', { name: /Reply doc-1 “attached body”/ })).toBe(
      collapsedReply,
    );
    if (status === 'failed') expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  },
);

test('thread cards share one outbox read and one storage-read alert', async () => {
  draftScope = { backendId: 'backend', brainKey: 'workspace', principalId: 'principal-me' };
  outboxEntries.mockRejectedValue(storageError);
  renderPanel();
  await waitFor(() =>
    expect(screen.getAllByText('Queued comments could not be read on this device.')).toHaveLength(
      1,
    ),
  );
  expect(outboxEntries).toHaveBeenCalledTimes(1);
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(outboxEntries).toHaveBeenCalledTimes(2));
});
