import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsResult } from './v1-client';

const fixture = vi.hoisted(() => ({
  listThreads: vi.fn(),
  setStatus: vi.fn(),
  documentSubscriptions: 0,
}));

vi.mock('@/lib/client-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-fetch')>()),
  currentBrainScopeId: () => 'workspace-listed-wait',
}));
vi.mock('@/lib/documents-events', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/documents-events')>();
  return {
    ...actual,
    subscribeToDocumentsChanged: (
      listener: Parameters<typeof actual.subscribeToDocumentsChanged>[0],
    ) => {
      fixture.documentSubscriptions += 1;
      const stop = actual.subscribeToDocumentsChanged(listener);
      return () => {
        fixture.documentSubscriptions -= 1;
        stop();
      };
    },
  };
});
vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => ({
    backendId: 'backend',
    brainKey: 'workspace-listed-wait',
    principalId: 'principal-me',
  }),
}));
vi.mock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  openCommentDraftSession: async () => ({}),
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads: fixture.listThreads,
}));
vi.mock('./v1-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-lifecycle')>()),
  deriveCommentThreadAnchorStates: (_editor: Editor, threads: readonly CommentThread[]) =>
    threads.map((thread) => ({ thread, anchorState: 'attached', anchorText: 'quote' })),
  setCommentThreadStatus: fixture.setStatus,
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { emitOpenThread } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';

const THREAD: CommentThread = {
  brainId: FIXTURE_BRAIN_ID,
  id: 'thread-listed-wait',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et053',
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
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et053',
      id: 'message-1',
      threadId: 'thread-listed-wait',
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

const listed: CommentsResult<readonly CommentThread[]> = { ok: true, value: [THREAD] };
const unreachable: CommentsResult<readonly CommentThread[]> = {
  ok: false,
  reason: 'unreachable',
  status: null,
  source: 'network',
};

afterEach(() => {
  cleanup();
  act(() => emitOpenThread(null));
  vi.clearAllMocks();
});

test('an unconfirmed change whose list read failed stops listening for changes once the panel closes', async () => {
  fixture.listThreads.mockResolvedValueOnce(listed).mockResolvedValue(unreachable);
  fixture.setStatus.mockResolvedValue({
    ok: false,
    reason: 'unconfirmed',
    status: null,
    source: 'response',
  });
  const view = renderWithI18n(
    <TooltipProvider>
      <V1CommentsPanel
        docId="doc-listed-wait"
        docName="notes.md"
        editor={{ on: () => {}, off: () => {}, isEditable: true } as unknown as Editor}
        principalId="principal-me"
      />
    </TooltipProvider>,
  );
  const card = await screen.findByTestId('comment-thread-thread-listed-wait');
  act(() => emitOpenThread('thread-listed-wait'));

  fireEvent.click(within(card).getByRole('button', { name: 'Resolve' }));

  await waitFor(() => expect(fixture.listThreads).toHaveBeenCalledTimes(2));
  await screen.findByText('Comments are temporarily unavailable.');
  await waitFor(() =>
    expect(
      within(screen.getByTestId('comment-thread-thread-listed-wait')).getByRole('button', {
        name: 'Resolve',
      }),
    ).toBeTruthy(),
  );
  expect(fixture.documentSubscriptions).toBe(1);

  view.unmount();

  expect(fixture.documentSubscriptions).toBe(0);
});
