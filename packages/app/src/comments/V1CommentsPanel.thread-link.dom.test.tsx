import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { render } from '@/test-utils/render-with-queries.test-helper';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  snapshot: {
    status: 'loading',
    threads: [],
    refreshing: false,
    failure: null,
  } as CommentsSnapshot,
}));

vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => null,
}));
vi.mock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  refreshCommentThreads: async () => fixture.snapshot,
  useCommentThreads: () => fixture.snapshot,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
}));
vi.mock('./v1-client', () => ({
  deleteCommentMessage: vi.fn(),
  editCommentMessage: vi.fn(),
  replyToCommentThread: vi.fn(),
}));
vi.mock('./v1-lifecycle', () => ({
  deleteAnchoredCommentThread: vi.fn(),
  deriveCommentThreadAnchorStates: vi.fn(),
  locateQuotedCommentRange: vi.fn(() => null),
  reattachCommentThread: vi.fn(),
  setCommentThreadStatus: vi.fn(),
}));

import { emitOpenThread, requestThreadCardFocus } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';

function thread(threadId: string, status: 'open' | 'resolved' = 'open'): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: 'doc-1',
    path: 'notes/Roadmap.md',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status,
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc-1',
        id: `message-${threadId}`,
        threadId,
        createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${threadId} body`,
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function listed(threads: CommentThread[]): CommentsSnapshot {
  return { status: 'ready', threads, refreshing: false, failure: null };
}

function panel() {
  return (
    <TooltipProvider>
      <V1CommentsPanel docId="doc-1" editor={null} principalId="principal-me" />
    </TooltipProvider>
  );
}

function focusOutside(): HTMLElement {
  const outside = document.createElement('div');
  outside.tabIndex = -1;
  document.body.append(outside);
  outside.focus();
  return outside;
}

beforeEach(() => {
  fixture.snapshot = { status: 'loading', threads: [], refreshing: false, failure: null };
});

afterEach(() => {
  act(() => emitOpenThread(null));
  cleanup();
  document.body.replaceChildren();
});

test('a thread opened from a link takes keyboard focus once the panel lists it', async () => {
  const view = render(panel());
  act(() => {
    requestThreadCardFocus('second');
    emitOpenThread('second');
  });

  fixture.snapshot = listed([thread('first'), thread('second')]);
  view.rerender(panel());

  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByTestId('comment-thread-second')),
  );
});

test('a resolved thread opened from a link is shown and focused once the panel lists it', async () => {
  const view = render(panel());
  act(() => {
    requestThreadCardFocus('done');
    emitOpenThread('done');
  });

  fixture.snapshot = listed([thread('first'), thread('done', 'resolved')]);
  view.rerender(panel());

  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByTestId('comment-thread-done')),
  );
});

test('a thread opened from the document leaves keyboard focus where it was', async () => {
  fixture.snapshot = listed([thread('first'), thread('second')]);
  render(panel());
  const outside = focusOutside();

  act(() => emitOpenThread('second'));

  await waitFor(() =>
    expect(screen.getByTestId('comment-thread-second').className).toContain('ring-2'),
  );
  expect(document.activeElement).toBe(outside);
});

test('a link to one thread does not pull focus when a different thread opens', async () => {
  fixture.snapshot = listed([thread('first'), thread('second')]);
  render(panel());
  const outside = focusOutside();

  act(() => {
    requestThreadCardFocus('second');
    emitOpenThread('first');
  });

  await waitFor(() =>
    expect(screen.getByTestId('comment-thread-first').className).toContain('ring-2'),
  );
  expect(document.activeElement).toBe(outside);
});
