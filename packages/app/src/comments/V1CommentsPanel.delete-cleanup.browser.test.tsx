import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  snapshot: null as unknown as CommentsSnapshot,
  refresh: vi.fn(),
  answered: vi.fn(),
  deleteAnchored: vi.fn(),
  save: vi.fn(async () => {}),
  clear: vi.fn(async () => {}),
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
  saveCommentAnchorCleanup: fixture.save,
  clearCommentAnchorCleanup: fixture.clear,
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  refreshCommentThreads: fixture.refresh,
  showCommentThreadChange: () => ({
    answered: fixture.answered,
    failed: () => {},
    listed: async () => 'listed',
  }),
  useCommentThreads: () => fixture.snapshot,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
}));
vi.mock('./v1-client', () => ({
  createCommentThread: vi.fn(),
  deleteCommentThread: vi.fn(),
  updateCommentThread: vi.fn(),
  deleteCommentMessage: vi.fn(),
  editCommentMessage: vi.fn(),
  readCommentThread: vi.fn(),
  replyToCommentThread: vi.fn(),
}));
vi.mock('./v1-lifecycle', async (importOriginal) => ({
  deleteAnchoredCommentThread: fixture.deleteAnchored,
  deriveCommentThreadAnchorStates: (_editor: Editor, threads: readonly CommentThread[]) =>
    threads.map((thread) => ({ thread, anchorState: 'attached', anchorText: 'quote' })),
  commentMarkCleanupNeeded: () => true,
  locateCommentThreadRanges: () => [],
  isReadOnlyCommentEditor: (await importOriginal<typeof import('./v1-lifecycle')>())
    .isReadOnlyCommentEditor,
  reattachCommentThread: vi.fn(),
  setCommentThreadStatus: vi.fn(),
}));
vi.mock('./thread-bus', () => ({
  emitOpenThread: () => {},
  toggleThread: () => {},
  forgetThread: () => {},
  getThreadCardFocusRequest: () => null,
  pointAtThread: () => {},
  releaseThread: () => {},
  subscribeOpenThread: () => () => {},
  takeThreadCardFocusRequest: () => false,
  useOpenThread: () => 'attached',
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { V1CommentsPanel } from './V1CommentsPanel';

const attached: CommentThread = {
  brainId: FIXTURE_BRAIN_ID,
  id: 'attached',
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
      id: 'message-attached',
      threadId: 'attached',
      createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'attached body',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
    },
  ],
};

function renderPanel(isEditable: boolean) {
  return renderWithI18n(
    <TooltipProvider>
      <V1CommentsPanel
        docId="doc_01m7p56r9wf3jtg6dpvx1et023"
        docName="config.json"
        editor={{ on: () => {}, off: () => {}, isEditable } as unknown as Editor}
        principalId="principal-me"
      />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  fixture.snapshot = { status: 'ready', threads: [attached], refreshing: false, failure: null };
  fixture.refresh.mockImplementation(async () => fixture.snapshot);
  fixture.deleteAnchored.mockResolvedValue({ ok: true, threadId: 'attached' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('an editable editor forgets the highlight cleanup it saved once the delete succeeds', async () => {
  renderPanel(true);

  fireEvent.click(await screen.findByRole('button', { name: 'Delete thread' }));

  await waitFor(() => expect(fixture.answered).toHaveBeenCalledWith('applied'));
  expect(fixture.save).toHaveBeenCalledWith({}, 'doc_01m7p56r9wf3jtg6dpvx1et023', 'attached');
  expect(fixture.clear).toHaveBeenCalledWith({}, 'attached');
});

test('a read-only editor keeps the highlight cleanup it saved for an editable session', async () => {
  renderPanel(false);

  fireEvent.click(await screen.findByRole('button', { name: 'Delete thread' }));

  await waitFor(() => expect(fixture.answered).toHaveBeenCalledWith('applied'));
  expect(fixture.save).toHaveBeenCalledWith({}, 'doc_01m7p56r9wf3jtg6dpvx1et023', 'attached');
  expect(fixture.clear).not.toHaveBeenCalled();
});
