import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  snapshot: null as unknown as CommentsSnapshot,
  refresh: vi.fn(),
  waitListed: vi.fn(),
  setStatus: vi.fn(),
  reattach: vi.fn(),
  anchorState: 'attached' as 'attached' | 'context-lost',
  listeners: new Set<() => void>(),
}));

vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => ({
    backendId: 'backend',
    brainKey: 'workspace-1',
    principalId: 'principal-me',
  }),
}));
vi.mock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  openCommentDraftSession: async () => ({}),
  saveCommentAnchorCleanup: async () => {},
  clearCommentAnchorCleanup: async () => {},
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  refreshCommentThreads: fixture.refresh,
  showCommentThreadChange: (scope: unknown) => ({
    answered: () => {},
    failed: () => {},
    listed: (signal: AbortSignal) => fixture.waitListed(scope, signal),
  }),
  useCommentThreads: () => fixture.snapshot,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
  getCommentsSnapshot: () => fixture.snapshot,
  subscribeToComments: (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => {
      fixture.listeners.delete(listener);
    };
  },
}));
vi.mock('./v1-client', () => ({
  deleteCommentThread: vi.fn(),
  deleteCommentMessage: vi.fn(),
  readCommentThread: vi.fn(),
}));
vi.mock('./v1-lifecycle', async (importOriginal) => ({
  deleteAnchoredCommentThread: vi.fn(),
  deriveCommentThreadAnchorStates: (_editor: Editor, threads: readonly CommentThread[]) =>
    threads.map((thread) => ({ thread, anchorState: fixture.anchorState, anchorText: 'quote' })),
  commentMarkCleanupNeeded: () => false,
  locateCommentThreadRanges: () => [],
  isReadOnlyCommentEditor: (await importOriginal<typeof import('./v1-lifecycle')>())
    .isReadOnlyCommentEditor,
  reattachCommentThread: fixture.reattach,
  setCommentThreadStatus: fixture.setStatus,
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { emitOpenThread } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';

function thread(): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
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
        createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'first body',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function panel() {
  return (
    <TooltipProvider>
      <V1CommentsPanel
        docId="doc_01m7p56r9wf3jtg6dpvx1et023"
        docName="notes.md"
        editor={{ on: () => {}, off: () => {}, isEditable: true } as unknown as Editor}
        principalId="principal-me"
      />
    </TooltipProvider>
  );
}

function card(): HTMLElement {
  return screen.getByTestId('comment-thread-thread-1');
}

const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];

beforeEach(() => {
  spans.length = 0;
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
  fixture.snapshot = {
    status: 'ready',
    threads: [thread()],
    refreshing: false,
    failure: null,
  };
  fixture.refresh.mockImplementation(() => new Promise<CommentsSnapshot>(() => {}));
  fixture.waitListed.mockImplementation(async (scope: unknown) => {
    await fixture.refresh(scope);
    return 'listed';
  });
  fixture.anchorState = 'attached';
  fixture.listeners.clear();
});

afterEach(() => {
  cleanup();
  act(() => emitOpenThread(null));
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

test('a resolve the server may have applied waits on the list read before it gives the controls back', async () => {
  const listed = Promise.withResolvers<CommentsSnapshot>();
  fixture.refresh.mockReturnValue(listed.promise);
  fixture.setStatus.mockResolvedValue({
    ok: false,
    reason: 'unconfirmed',
    status: null,
    source: 'response',
  });
  renderWithI18n(panel());
  act(() => emitOpenThread('thread-1'));

  fireEvent.click(within(card()).getByRole('button', { name: 'Resolve' }));

  await waitFor(() => expect(card().getAttribute('data-comments-card-state')).toBe('waiting:list'));
  expect(card().getAttribute('aria-busy')).toBe('true');
  expect(within(card()).getByRole('button', { name: 'Resolve' })).toHaveProperty('disabled', true);

  listed.resolve(fixture.snapshot);

  await waitFor(() => expect(card().getAttribute('data-comments-card-state')).toBe('ready'));
  expect(within(card()).getByRole('button', { name: 'Resolve' })).toHaveProperty('disabled', false);
});

test('the selection ring clears on its own time even when the list refreshes meanwhile', async () => {
  fixture.refresh.mockImplementation(async () => fixture.snapshot);
  const view = renderWithI18n(panel());

  act(() => emitOpenThread('thread-1'));
  await waitFor(() => expect(card().className).toContain('ring-primary'));

  fixture.snapshot = { ...fixture.snapshot, threads: [thread()] };
  view.rerender(panel());

  await waitFor(() => expect(card().className).not.toContain('ring-primary'), { timeout: 5_000 });
});

test('a card that goes away while it waits on the list releases that wait', async () => {
  const owners: AbortSignal[] = [];
  fixture.waitListed.mockImplementation((_scope: unknown, signal: AbortSignal) => {
    owners.push(signal);
    return new Promise(() => {});
  });
  fixture.setStatus.mockResolvedValue({
    ok: false,
    reason: 'unconfirmed',
    status: null,
    source: 'response',
  });
  const view = renderWithI18n(panel());
  act(() => emitOpenThread('thread-1'));

  fireEvent.click(within(card()).getByRole('button', { name: 'Resolve' }));

  await waitFor(() => expect(card().getAttribute('data-comments-card-state')).toBe('waiting:list'));
  expect(owners.map((owner) => owner.aborted)).toEqual([false]);

  view.unmount();

  expect(owners.map((owner) => owner.aborted)).toEqual([true]);
});

test('a re-placing the editor refuses is reported as a failed card action', async () => {
  fixture.anchorState = 'context-lost';
  fixture.reattach.mockReturnValue({ ok: false, reason: 'selection-changed' });
  renderWithI18n(panel());
  act(() => emitOpenThread('thread-1'));

  fireEvent.click(within(card()).getByRole('button', { name: 'Re-place on selected text' }));

  await waitFor(() =>
    expect(
      spans
        .filter((span) => span.name === 'ok.comments.card_action.transition')
        .map((span) => [span.attributes?.from, span.attributes?.to, span.attributes?.trigger]),
    ).toEqual([
      ['idle', 'applying:reattach', 'started'],
      ['applying:reattach', 'idle', 'failed'],
    ]),
  );
});

test('Re-place with no text selected says to select text first, under the button, until the next try', async () => {
  fixture.anchorState = 'context-lost';
  fixture.reattach.mockReturnValueOnce({ ok: false, reason: 'invalid-selection' });
  renderWithI18n(panel());
  const replace = within(card()).getByRole('button', { name: 'Re-place on selected text' });

  fireEvent.click(replace);

  const hint = await within(card()).findByText('Select text in the page, then try again.');
  expect(hint.closest('[role="status"]')).not.toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();

  fixture.reattach.mockReturnValueOnce({ ok: true });
  fireEvent.click(replace);

  await waitFor(() =>
    expect(within(card()).queryByText('Select text in the page, then try again.')).toBeNull(),
  );
  expect(fixture.reattach).toHaveBeenCalledTimes(2);
});
