import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: 'backend', brainKey: 'workspace', principalId: 'me' },
  list: vi.fn(),
  clear: vi.fn(async () => {}),
  readThread: vi.fn(async () => ({ ok: false, reason: 'not-found' })),
  findRange: vi.fn((doc: { markPresent: boolean }) =>
    doc.markPresent ? { from: 1, to: 2 } : null,
  ),
}));

vi.mock('@inkeep/openknowledge-core/extensions/comment-thread-mark', () => ({
  findCommentThreadRange: fixture.findRange,
}));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./comment-draft-repository', () => ({
  openCommentDraftSession: async () => ({}),
  listCommentAnchorCleanups: fixture.list,
  clearCommentAnchorCleanup: fixture.clear,
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  readCommentThread: fixture.readThread,
}));

import { CommentAnchorCleanupStatus } from './CommentAnchorCleanupStatus';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  fixture.readThread.mockImplementation(async () => ({ ok: false, reason: 'not-found' }));
});

test('cleans up a deleted thread highlight without showing a status card', async () => {
  fixture.list.mockResolvedValue([
    { account: 'me', scope: 'workspace', docId: 'doc', threadId: 'thread' },
  ]);
  const doc = { markPresent: true };
  const unset = vi.fn(() => {
    doc.markPresent = false;
    return true;
  });
  const editor = {
    isDestroyed: false,
    isEditable: true,
    state: { doc },
    commands: { unsetCommentThread: unset },
  } as unknown as Editor;

  const { container } = render(<CommentAnchorCleanupStatus docId="doc" editor={editor} />);
  await waitFor(() => expect(unset).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(fixture.clear).toHaveBeenCalledWith({}, 'thread'));
  expect(fixture.readThread).toHaveBeenCalledTimes(1);
  expect(container.childElementCount).toBe(0);
});

test('leaves a deleted thread highlight for an editable session while the editor is read-only', async () => {
  fixture.list.mockResolvedValue([
    { account: 'me', scope: 'workspace', docId: 'doc', threadId: 'thread' },
  ]);
  const unset = vi.fn(() => true);
  const editor = {
    isDestroyed: false,
    isEditable: false,
    state: { doc: { markPresent: true } },
    commands: { unsetCommentThread: unset },
  } as unknown as Editor;

  render(<CommentAnchorCleanupStatus docId="doc" editor={editor} />);
  await waitFor(() => expect(fixture.list).toHaveBeenCalled());
  await act(async () => {});

  expect(unset).not.toHaveBeenCalled();
  expect(fixture.readThread).not.toHaveBeenCalled();
  expect(fixture.clear).not.toHaveBeenCalled();
});

test('keeps a deleted thread highlight and its cleanup when the editor turns read-only during the thread check', async () => {
  fixture.list.mockResolvedValue([
    { account: 'me', scope: 'workspace', docId: 'doc', threadId: 'thread' },
  ]);
  const unset = vi.fn(() => true);
  const editor = {
    isDestroyed: false,
    isEditable: true,
    state: { doc: { markPresent: true } },
    commands: { unsetCommentThread: unset },
  };
  fixture.readThread.mockImplementationOnce(async () => {
    editor.isEditable = false;
    return { ok: false, reason: 'not-found' };
  });

  render(<CommentAnchorCleanupStatus docId="doc" editor={editor as unknown as Editor} />);
  await waitFor(() => expect(fixture.readThread).toHaveBeenCalledTimes(1));
  await act(async () => {});

  expect(unset).not.toHaveBeenCalled();
  expect(fixture.clear).not.toHaveBeenCalled();
});
