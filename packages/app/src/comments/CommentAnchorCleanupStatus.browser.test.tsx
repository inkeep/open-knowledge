import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: 'backend', brainKey: 'workspace', principalId: 'me' },
  access: { canEdit: false, canComment: true, writeHold: null as string | null },
  list: vi.fn(),
  clear: vi.fn(async () => {}),
  readThread: vi.fn(),
  findRange: vi.fn((doc: { markPresent: boolean }) =>
    doc.markPresent ? { from: 1, to: 2 } : null,
  ),
}));

vi.mock('@inkeep/openknowledge-core/extensions/comment-thread-mark', () => ({
  findCommentThreadRange: fixture.findRange,
}));
vi.mock('@/editor/document-access', () => ({ useDocumentAccess: () => fixture.access }));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./comment-draft-repository', () => ({
  openCommentDraftSession: async () => ({}),
  listCommentAnchorCleanups: fixture.list,
  clearCommentAnchorCleanup: fixture.clear,
}));
vi.mock('./v1-client', () => ({ readCommentThread: fixture.readThread }));
vi.mock('./v1-lifecycle', () => ({
  isReadOnlyCommentEditor: (editor: Editor) => !editor.isDestroyed && !editor.isEditable,
}));

import { CommentAnchorCleanupStatus } from './CommentAnchorCleanupStatus';

const NOTE = { account: 'me', scope: 'workspace', docId: 'doc', threadId: 'thread' };

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  fixture.access = { canEdit: false, canComment: true, writeHold: null };
});

test('checks a leftover highlight of a thread that still exists once, not on a timer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fixture.access = { canEdit: true, canComment: true, writeHold: null };
  fixture.list.mockResolvedValue([NOTE]);
  fixture.readThread.mockResolvedValue({ ok: true, value: {} });
  const editor = {
    isDestroyed: false,
    isEditable: true,
    state: { doc: { markPresent: true } },
    commands: { unsetCommentThread: vi.fn(() => true) },
  } as unknown as Editor;

  render(<CommentAnchorCleanupStatus docId="doc" editor={editor} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });

  expect(fixture.list).toHaveBeenCalledTimes(1);
  expect(fixture.readThread).toHaveBeenCalledTimes(1);
  expect(fixture.clear).not.toHaveBeenCalled();
});

test('removes a deleted thread highlight once when the access check that held the editor read-only finishes', async () => {
  fixture.access = { canEdit: true, canComment: true, writeHold: 'checking' };
  fixture.list.mockResolvedValue([NOTE]);
  fixture.readThread.mockResolvedValue({ ok: false, reason: 'not-found' });
  const doc = { markPresent: true };
  const unset = vi.fn(() => {
    doc.markPresent = false;
    return true;
  });
  const editor = {
    isDestroyed: false,
    isEditable: false,
    state: { doc },
    commands: { unsetCommentThread: unset },
  };
  const view = render(
    <CommentAnchorCleanupStatus docId="doc" editor={editor as unknown as Editor} />,
  );
  await act(async () => {});
  expect(fixture.list).not.toHaveBeenCalled();
  expect(fixture.readThread).not.toHaveBeenCalled();
  expect(unset).not.toHaveBeenCalled();

  editor.isEditable = true;
  fixture.access = { canEdit: true, canComment: true, writeHold: null };
  view.rerender(<CommentAnchorCleanupStatus docId="doc" editor={editor as unknown as Editor} />);

  await waitFor(() => expect(fixture.clear).toHaveBeenCalledWith({}, 'thread'));
  expect(unset).toHaveBeenCalledTimes(1);
  expect(fixture.list).toHaveBeenCalledTimes(1);
  expect(fixture.readThread).toHaveBeenCalledTimes(1);
});
