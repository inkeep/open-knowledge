import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: 'me', branch: 'main' },
}));

const snapshot: CommentsSnapshot = {
  status: 'ready',
  threads: [],
  refreshing: false,
  failure: null,
};

vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => fixture.scope,
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  refreshCommentThreads: async () => snapshot,
  useCommentThreads: () => snapshot,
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
  deriveCommentThreadAnchorStates: () => [],
  reattachCommentThread: vi.fn(),
  releasePendingCommentAnchor: vi.fn(),
  setCommentThreadStatus: vi.fn(),
}));

import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
  updateCommentOutbox,
} from './comment-draft-repository';
import { V1CommentsPanel } from './V1CommentsPanel';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test('removing the last queued comment in the comments panel moves focus to Undo, then to the panel once the undo window closes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID(),
    principalId: 'me',
    branch: 'main',
  };
  const session = await openCommentDraftSession(fixture.scope);
  const draft = await saveCommentDraft(
    session,
    {
      id: 'reply',
      kind: 'reply',
      docId: 'doc-1',
      threadId: 'thread',
      value: { body: 'refused reply', mentions: [] },
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'refused reply' },
  });
  await updateCommentOutbox(session, operationId, (record) => ({
    ...record,
    status: 'failed',
    attempts: 1,
    lastStatus: 404,
  }));

  render(
    <TooltipProvider>
      <V1CommentsPanel
        docId="doc-1"
        editor={{ on: () => {}, off: () => {} } as unknown as Editor}
        principalId="me"
      />
    </TooltipProvider>,
  );

  const card = await screen.findByTestId(`comment-outbox-${operationId}`);
  const remove = within(card).getByRole('button', { name: 'Remove' });
  remove.focus();
  fireEvent.click(remove);

  await waitFor(() => expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull());
  expect(await listCommentOutbox(session)).toEqual([]);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(screen.getByTestId(`comment-outbox-removed-${operationId}`)).getByRole('button', {
        name: 'Undo',
      }),
    ),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });

  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Comments' })),
  );
});
