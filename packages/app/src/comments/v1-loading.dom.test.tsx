import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { render } from '@/test-utils/render-with-queries.test-helper';
import { CommentMarginRail } from './CommentMarginRail';
import { setCommentsAvailable } from './provider';
import { V1CommentsPanel } from './V1CommentsPanel';
import { V1CommentAnchorLayer } from './v1-anchor-decorations';
import type { CommentsResult } from './v1-client';
import { getCommentsSnapshot, refreshCommentThreads, subscribeToComments } from './v1-store';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads: vi.fn<() => Promise<CommentsResult<readonly CommentThread[]>>>(),
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads,
}));
vi.mock('@/lib/client-fetch', () => ({ currentBrainScopeId: () => 'project-1' }));

let editor: Editor;
let sequence = 0;

afterEach(() => {
  cleanup();
  editor.destroy();
  listCommentThreads.mockReset();
});

function pendingRead() {
  const { promise, resolve } = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValueOnce(promise);
  return resolve;
}

function mountReaders(anchorFirst: boolean) {
  const docId = `doc-${++sequence}`;
  editor = new Editor({ extensions: [StarterKit], content: '<p>Shared text</p>' });
  setCommentsAvailable(true);
  const anchor = <V1CommentAnchorLayer key="anchor" editor={editor} docId={docId} />;
  const rail = <CommentMarginRail key="rail" editor={editor} docId={docId} documentPath={docId} />;
  render(anchorFirst ? [anchor, rail] : [rail, anchor]);
  return { workspaceId: 'project-1', docId };
}

test.each(['ready', 'error'] as const)(
  'revisiting a settled %s document revalidates the composed readers after inactive CC1',
  async (status) => {
    const resolve = pendingRead();
    const scope = mountReaders(false);
    await act(async () => resolve({ ok: true, value: [] }));
    if (status === 'error') {
      listCommentThreads.mockResolvedValueOnce({
        ok: false,
        reason: 'unavailable',
        status: 503,
        problem: null,
      });
      await act(async () => {
        await refreshCommentThreads(scope);
      });
    }
    cleanup();
    const otherScope = { ...scope, docId: `${scope.docId}-other` };
    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    await act(async () => {
      await refreshCommentThreads(otherScope);
    });
    const unsubscribe = subscribeToComments(() => {});
    await act(async () => emitDocumentsChanged(['comments']));
    expect(listCommentThreads.mock.calls.at(-1)).toEqual([
      { documentId: otherScope.docId },
      { signal: expect.any(AbortSignal), onPage: expect.any(Function) },
    ]);
    const before = listCommentThreads.mock.calls.length;
    const resolveFresh = pendingRead();
    const mounted = render(
      <TooltipProvider>
        <V1CommentAnchorLayer editor={editor} docId={scope.docId} />
        <CommentMarginRail editor={editor} docId={scope.docId} documentPath={scope.docId} />
        <V1CommentsPanel docId={scope.docId} editor={editor} principalId="principal-1" />
      </TooltipProvider>,
    );
    await act(async () => {});
    expect(listCommentThreads).toHaveBeenCalledTimes(before + 1);
    expect(getCommentsSnapshot(scope)).toMatchObject({ status, refreshing: true });
    expect(mounted.container.querySelector('[aria-busy="true"]')).not.toBeNull();
    const added: CommentThread = {
      brainId: FIXTURE_BRAIN_ID,
      id: 'added-while-away',
      documentId: scope.docId,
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
          documentId: scope.docId,
          id: 'message-1',
          threadId: 'added-while-away',
          createdBy: { id: 'principal-1', name: '', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: 'New collaborator comment',
          createdAt: new Date(1000).toISOString(),
          updatedAt: null,
        },
      ],
    };
    await act(async () => resolveFresh({ ok: true, value: [added] }));
    expect(getCommentsSnapshot(scope)).toMatchObject({ status: 'ready', refreshing: false });
    expect(mounted.container.textContent).toContain('New collaborator comment');
    unsubscribe();
  },
);

test.each([true, false])(
  'anchor and margin rail share their initial read (anchor first: %s)',
  async (anchorFirst) => {
    const resolve = pendingRead();
    const scope = mountReaders(anchorFirst);
    await act(async () => {});
    expect(listCommentThreads).toHaveBeenCalledTimes(1);
    expect(getCommentsSnapshot(scope).status).toBe('loading');
    await act(async () => resolve({ ok: true, value: [] }));
    expect(getCommentsSnapshot(scope).status).toBe('ready');
  },
);

test('a failed composed load can be explicitly retried', async () => {
  const resolve = pendingRead();
  const scope = mountReaders(false);
  await act(async () => resolve({ ok: false, reason: 'unavailable', status: 503, problem: null }));
  await waitFor(() => expect(getCommentsSnapshot(scope).status).toBe('error'));
  listCommentThreads.mockResolvedValue({ ok: true, value: [] });
  await act(async () => {
    await refreshCommentThreads(scope);
  });
  expect(listCommentThreads).toHaveBeenCalledTimes(2);
  expect(getCommentsSnapshot(scope).status).toBe('ready');
});
