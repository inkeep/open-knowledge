import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { render } from '@/test-utils/render-with-queries.test-helper';
import type { CommentsSnapshot } from './v1-store';

let snapshot: CommentsSnapshot;
const revealComment = vi.fn();
const editorDom = document.createElement('div');
const editor = {
  on: () => {},
  off: () => {},
  isEditable: true,
  state: { doc: {} },
  editorView: { dom: editorDom },
} as unknown as Editor;

vi.doMock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activeProvider: { configuration: { name: 'notes/current' } },
    principal: { id: 'principal-me' },
    principalState: { kind: 'known', principal: { id: 'principal-me' } },
    recycleDocument: () => {},
  }),
}));

vi.doMock('./document-id', () => ({ useCommentDocumentId: () => 'doc-1' }));

vi.doMock('@/editor/active-editor', () => ({ useVisibleEditorForDoc: () => editor }));

vi.doMock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => null,
}));

vi.doMock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  openCommentDraftSession: async () => ({}),
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));

vi.doMock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  refreshCommentThreads: async () => snapshot,
  useCommentThreads: () => snapshot,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
}));

vi.doMock('./reveal-comment', () => ({ revealComment }));

vi.doMock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  readCommentThread: async (threadId: string) => ({
    ok: true as const,
    value: {
      ...thread(threadId, 'doc-2', 'guides/other'),
      passage: { kind: 'current' as const, text: 'the tofu' },
    },
  }),
}));

vi.doMock('./scroll-to-anchor', () => ({ scrollAnchorIntoView: () => true }));

vi.doMock('./v1-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-lifecycle')>()),
  deriveCommentThreadAnchorStates: (_editor: Editor, threads: readonly CommentThread[]) =>
    threads.map((thread) => ({ thread, anchorState: 'attached', anchorText: 'the tofu' })),
  locateCommentThreadRanges: (_doc: unknown, threads: readonly CommentThread[]) =>
    threads.map((thread) => ({ threadId: thread.id, from: 1, to: 9 })),
}));

vi.doMock('@inkeep/openknowledge-core/extensions/comment-thread-mark', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@inkeep/openknowledge-core/extensions/comment-thread-mark')
  >()),
  findCommentThreadRange: () => null,
}));

const { CommentsTab } = await import('./CommentsTab');
const { setCommentsAvailable } = await import('./provider');
await import('./V1CommentsPanel');

function thread(threadId: string, docId: string, documentPath: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: docId,
    path: `${documentPath}.md`,
    target: { kind: 'text', quote: 'the tofu', prefix: '', suffix: '' },
    visibility: 'shared',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: docId,
        id: `message-${threadId}`,
        threadId,
        createdBy: { id: 'principal-me', name: '', image: null, email: '' },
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

function renderTab(onDestinationComplete: (target: HTMLElement) => void) {
  render(
    <TooltipProvider>
      <CommentsTab documentPath="notes/current" onDestinationComplete={onDestinationComplete} />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  snapshot = {
    status: 'ready',
    threads: [
      thread('here', 'doc-1', 'notes/current'),
      thread('elsewhere', 'doc-2', 'guides/other'),
    ],
    refreshing: false,
    failure: null,
  };
  revealComment.mockReset();
  setCommentsAvailable(true);
});

afterEach(() => cleanup());

describe('Cloud comment jumps settle the document panel destination', () => {
  test('a jump to a thread in the open document reports the editor as its destination', async () => {
    const onDestinationComplete = vi.fn();
    renderTab(onDestinationComplete);

    fireEvent.click(await screen.findByTestId('comment-thread-here'));

    expect(onDestinationComplete).toHaveBeenCalledWith(editorDom);
  });

  test('a jump to a thread in another document reports its destination once it lands', async () => {
    const landed = document.createElement('div');
    revealComment.mockImplementation(
      (input: { onDestinationComplete?: (target: HTMLElement) => void }) =>
        input.onDestinationComplete?.(landed),
    );
    const onDestinationComplete = vi.fn();
    renderTab(onDestinationComplete);
    fireEvent.click(await screen.findByTestId('panel-scope-project'));
    const elsewhere = await screen.findByTestId('comment-thread-elsewhere');
    await within(elsewhere).findByText('“the tofu”');

    fireEvent.click(elsewhere);

    expect(revealComment).toHaveBeenCalledTimes(1);
    expect(onDestinationComplete).toHaveBeenCalledWith(landed);
  });
});
