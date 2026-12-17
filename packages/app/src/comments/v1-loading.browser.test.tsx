import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsResult } from './v1-client';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads: vi.fn<() => Promise<CommentsResult<readonly CommentThread[]>>>(),
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads,
}));
vi.mock('@/lib/client-fetch', () => ({ currentBrainScopeId: () => 'project-1' }));

import { CommentMarginRail } from './CommentMarginRail';
import { setCommentsAvailable } from './provider';
import { V1CommentsPanel } from './V1CommentsPanel';
import { V1CommentAnchorLayer } from './v1-anchor-decorations';
import { refreshCommentThreads } from './v1-store';

let editor: Editor;
let sequence = 0;

afterEach(() => {
  cleanup();
  editor.destroy();
  listCommentThreads.mockReset();
  setCommentsAvailable(false);
});

function pendingRead() {
  const { promise, resolve } = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValueOnce(promise);
  return resolve;
}

test('revisiting a document during a refresh shows the composed readers busy until that refresh settles, with no second read', async () => {
  const docId = `doc-${++sequence}`;
  const scope = { workspaceId: 'project-1', docId };
  editor = new Editor({ extensions: [StarterKit], content: '<p>Shared text</p>' });
  setCommentsAvailable(true);
  const resolveFirst = pendingRead();
  renderWithI18n(<CommentMarginRail editor={editor} docId={docId} documentPath={docId} />);
  await act(async () => resolveFirst({ ok: true, value: [] }));
  const resolveRefresh = pendingRead();
  let refresh!: Promise<unknown>;
  act(() => {
    refresh = refreshCommentThreads(scope);
  });
  cleanup();
  listCommentThreads.mockResolvedValueOnce({ ok: true, value: [] });
  await act(async () => {
    await refreshCommentThreads({ ...scope, docId: `${docId}-other` });
  });
  const before = listCommentThreads.mock.calls.length;

  const mounted = renderWithI18n(
    <TooltipProvider>
      <V1CommentAnchorLayer editor={editor} docId={docId} />
      <CommentMarginRail editor={editor} docId={docId} documentPath={docId} />
      <V1CommentsPanel docId={docId} editor={editor} principalId="principal-1" />
    </TooltipProvider>,
  );
  await act(async () => {});

  expect(listCommentThreads).toHaveBeenCalledTimes(before);
  expect(mounted.container.querySelector('[aria-busy="true"]')).not.toBeNull();
  await act(async () => {
    resolveRefresh({ ok: true, value: [] });
    await refresh;
  });
  expect(listCommentThreads).toHaveBeenCalledTimes(before);
  expect(mounted.container.querySelector('[aria-busy="true"]')).toBeNull();
});
