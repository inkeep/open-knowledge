import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import type { CommentsResult } from './v1-client';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads:
    vi.fn<
      (
        request: { docId?: string },
        options?: { readonly signal?: AbortSignal },
      ) => Promise<CommentsResult<readonly CommentThread[]>>
    >(),
}));

vi.mock('./v1-client', () => ({ listCommentThreads }));
vi.mock('@/lib/client-fetch', () => ({ currentBrainScopeId: () => 'project-1' }));

import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  refreshCommentThreads,
  showCommentThreadChange,
  useCommentThreads,
  useDeletedCommentThreadIds,
} from './v1-store';

let sequence = 0;

afterEach(() => {
  cleanup();
  listCommentThreads.mockReset();
});

function documentIds(): readonly [string, string] {
  sequence += 1;
  return [`pane-a-${sequence}`, `pane-b-${sequence}`];
}

function thread(docId: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: `thread-of-${docId}`,
    documentId: docId,
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { userId: 'principal-1', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [],
  };
}

function Pane({ docId }: { docId: string }) {
  const snapshot = useCommentThreads(docId);
  return (
    <output aria-label={docId} data-status={snapshot.status}>
      {snapshot.threads.map((each) => each.id).join(',')}
    </output>
  );
}

function Panes({ docIds }: { docIds: readonly string[] }) {
  return docIds.map((docId) => <Pane key={docId} docId={docId} />);
}

function pane(docId: string): HTMLElement {
  return screen.getByRole('status', { name: docId });
}

test('a pane whose first read was still in flight when a second pane opened shows its comments', async () => {
  const [first, second] = documentIds();
  const firstRead = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValueOnce(firstRead.promise);
  const view = render(<Panes docIds={[first]} />);
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(1));
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread(second)] });

  view.rerender(<Panes docIds={[first, second]} />);
  await waitFor(() => expect(pane(second).dataset.status).toBe('ready'));
  await act(async () => firstRead.resolve({ ok: true, value: [thread(first)] }));

  await waitFor(() => expect(pane(first).dataset.status).toBe('ready'));
  expect(pane(first).textContent).toBe(`thread-of-${first}`);
  expect(pane(second).textContent).toBe(`thread-of-${second}`);
});

test('a background refresh of another document leaves the open document following comment changes', async () => {
  const [open, background] = documentIds();
  listCommentThreads.mockResolvedValue({ ok: true, value: [] });
  render(<Panes docIds={[open]} />);
  await waitFor(() => expect(pane(open).dataset.status).toBe('ready'));
  await act(async () => {
    await refreshCommentThreads({ workspaceId: 'project-1', docId: background });
  });
  listCommentThreads.mockClear();
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread(open)] });

  act(() => emitDocumentsChanged(['comments']));

  await waitFor(() => expect(pane(open).textContent).toBe(`thread-of-${open}`));
  expect(listCommentThreads.mock.calls.map(([request]) => request)).toEqual([{ documentId: open }]);
});

test('a change on another channel reads no comments, while a comments change rereads the open document', async () => {
  const [open] = documentIds();
  listCommentThreads.mockResolvedValue({ ok: true, value: [] });
  render(<Panes docIds={[open]} />);
  await waitFor(() => expect(pane(open).dataset.status).toBe('ready'));
  listCommentThreads.mockClear();

  act(() => emitDocumentsChanged(['files', 'backlinks', 'graph']));
  await act(async () => {});
  expect(listCommentThreads).not.toHaveBeenCalled();

  act(() => emitDocumentsChanged(['comments']));
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(1));
  expect(listCommentThreads.mock.calls[0]?.[0]).toEqual({ documentId: open });
});

function DeletedThreads() {
  return <output aria-label="deleted threads">{useDeletedCommentThreadIds().join(',')}</output>;
}

function deletedThreads(): string {
  return screen.getByRole('status', { name: 'deleted threads' }).textContent ?? '';
}

function named(docId: string): boolean {
  return deletedThreads().split(',').includes(`thread-of-${docId}`);
}

async function openDocument(docId: string): Promise<void> {
  render(
    <>
      <Pane docId={docId} />
      <DeletedThreads />
    </>,
  );
  await waitFor(() => expect(pane(docId).dataset.status).toBe('ready'));
}

const listedThreads = (threads: readonly CommentThread[]) => ({
  ok: true as const,
  value: threads,
});

test('a deleted thread is named for the outbox as soon as the delete shows, and no longer once the server refuses it', async () => {
  const [docId] = documentIds();
  listCommentThreads.mockResolvedValue(listedThreads([thread(docId)]));
  await openDocument(docId);

  let change: ReturnType<typeof showCommentThreadChange> | undefined;
  act(() => {
    change = showCommentThreadChange({ workspaceId: 'project-1', docId }, thread(docId), {
      kind: 'delete-thread',
    });
  });
  expect(named(docId)).toBe(true);

  act(() => change?.failed());

  expect(named(docId)).toBe(false);
});

test('an unconfirmed delete stays named only when the list read after it confirms the thread is gone', async () => {
  const [docId] = documentIds();
  const scope = { workspaceId: 'project-1', docId };
  listCommentThreads.mockResolvedValue(listedThreads([thread(docId)]));
  await openDocument(docId);

  act(() =>
    showCommentThreadChange(scope, thread(docId), { kind: 'delete-thread' }).answered(
      'unconfirmed',
    ),
  );
  await waitFor(() => expect(named(docId)).toBe(false));
  expect(pane(docId).textContent).toBe(`thread-of-${docId}`);

  listCommentThreads.mockResolvedValue(listedThreads([]));
  act(() =>
    showCommentThreadChange(scope, thread(docId), { kind: 'delete-thread' }).answered(
      'unconfirmed',
    ),
  );
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(pane(docId).dataset.status).toBe('ready'));

  expect(named(docId)).toBe(true);
});

test('an applied delete stays named after the list settles it, until the workspace changes', async () => {
  const [docId] = documentIds();
  listCommentThreads.mockResolvedValue(listedThreads([thread(docId)]));
  await openDocument(docId);
  listCommentThreads.mockResolvedValue(listedThreads([]));

  act(() =>
    showCommentThreadChange({ workspaceId: 'project-1', docId }, thread(docId), {
      kind: 'delete-thread',
    }).answered('applied'),
  );
  await waitFor(() => expect(listCommentThreads).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(pane(docId).dataset.status).toBe('ready'));
  expect(named(docId)).toBe(true);

  act(() => switchBrainScope(getBrainScope()));

  expect(deletedThreads()).toBe('');
});
