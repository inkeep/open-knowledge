import { brainKey, DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { sharedExtensions } from '@/editor/extensions/shared';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  scope: null as Parameters<typeof openCommentDraftSession>[0] | null,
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
  const scope = {
    backendId: crypto.randomUUID(),
    brainKey: brainKey({ host: 'device', brainId: DeviceBrainIdSchema.parse(crypto.randomUUID()) }),
    principalId: 'me',
    branch: 'main',
  };
  fixture.scope = scope;
  const session = await openCommentDraftSession(scope);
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

  const editor = new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: '<p>Discussion.</p>',
  });
  onTestFinished(() => editor.destroy());

  render(
    <TooltipProvider>
      <V1CommentsPanel docId="doc-1" editor={editor} principalId="me" />
    </TooltipProvider>,
  );

  const card = page.getByTestId(`comment-outbox-${operationId}`);
  await expect.element(card).toBeVisible();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await card.getByRole('button', { name: 'Remove' }).click();

  await expect.element(card).not.toBeInTheDocument();
  expect(await listCommentOutbox(session)).toEqual([]);
  await expect
    .element(
      page
        .getByTestId(`comment-outbox-removed-${operationId}`)
        .getByRole('button', { name: 'Undo' }),
    )
    .toHaveFocus();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });

  await expect.element(page.getByRole('region', { name: 'Comments' })).toHaveFocus();
});
