import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsResult } from './v1-client';

const fixture = vi.hoisted(() => ({ listThreads: vi.fn(), workspace: '' }));

vi.mock('@/lib/client-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-fetch')>()),
  currentBrainScopeId: () => fixture.workspace,
}));
vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => ({
    backendId: 'backend',
    brainKey: fixture.workspace,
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

import { TooltipProvider } from '@/components/ui/tooltip';
import { emitOpenThread } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';
import { V1CommentAnchorLayer } from './v1-anchor-decorations';
import { refreshCommentThreads } from './v1-store';

const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et073';
const TEXT = 'Alpha passage and then the beta passage close the note.';

function thread(threadId: string, quote: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: DOC_ID,
    target: { kind: 'text', quote, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { userId: 'principal-other', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(threadId === 'alpha' ? 2000 : 1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: DOC_ID,
        id: `${threadId}-message`,
        threadId,
        createdBy: { userId: 'principal-other', name: '', image: null, email: '' },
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

const ALPHA = thread('alpha', 'Alpha passage');
const BETA = thread('beta', 'beta passage');

function listed(threads: readonly CommentThread[]): CommentsResult<readonly CommentThread[]> {
  return { ok: true, value: threads };
}

beforeEach(() => {
  fixture.workspace = `workspace-${crypto.randomUUID()}`;
  fixture.listThreads.mockResolvedValue(listed([ALPHA, BETA]));
});

afterEach(() => {
  cleanup();
  act(() => emitOpenThread(null));
  vi.clearAllMocks();
});

async function mountDocument(): Promise<Editor> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({ element: host, extensions: [StarterKit], content: `<p>${TEXT}</p>` });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  renderWithI18n(
    <TooltipProvider>
      <V1CommentAnchorLayer editor={editor} docId={DOC_ID} />
      <V1CommentsPanel
        docId={DOC_ID}
        docName="notes.md"
        editor={editor}
        principalId="principal-me"
      />
    </TooltipProvider>,
  );
  await screen.findByTestId('comment-thread-alpha');
  await screen.findByTestId('comment-thread-beta');
  await waitFor(() => expect(highlight(editor, 'alpha')).not.toBeNull());
  await userEvent.hover(editor.view.dom);
  await waitFor(() => expect(highlightStyle(editor, 'alpha')).toBe(highlightStyle(editor, 'beta')));
  return editor;
}

function highlight(editor: Editor, threadId: string): HTMLElement | null {
  return editor.view.dom.querySelector<HTMLElement>(`[data-comment-thread="${threadId}"]`);
}

function highlightStyle(editor: Editor, threadId: string): string {
  const element = highlight(editor, threadId);
  if (element === null) throw new Error(`no highlight for ${threadId}`);
  return element.getAttribute('style') ?? '';
}

function card(threadId: string): HTMLElement {
  return screen.getByTestId(`comment-thread-${threadId}`);
}

test('deleting the thread under the pointer gives the open thread its highlight back', async () => {
  const editor = await mountDocument();
  const resting = highlightStyle(editor, 'beta');
  act(() => emitOpenThread('alpha'));
  await waitFor(() => expect(highlightStyle(editor, 'alpha')).not.toBe(resting));
  const lit = highlightStyle(editor, 'alpha');

  await userEvent.hover(card('beta'));
  await waitFor(() => expect(highlightStyle(editor, 'alpha')).toBe(resting));

  fixture.listThreads.mockResolvedValue(listed([ALPHA]));
  act(() => {
    void refreshCommentThreads({ workspaceId: fixture.workspace, docId: DOC_ID });
  });
  await waitFor(() => expect(screen.queryByTestId('comment-thread-beta')).toBeNull());

  await waitFor(() => expect(highlightStyle(editor, 'alpha')).toBe(lit));
});

test('focus inside one card keeps its highlight lit after the pointer passes over another', async () => {
  const editor = await mountDocument();
  const resting = highlightStyle(editor, 'alpha');
  act(() => card('alpha').focus());
  await waitFor(() => expect(highlightStyle(editor, 'alpha')).not.toBe(resting));
  const lit = highlightStyle(editor, 'alpha');

  await userEvent.hover(card('beta'));
  await waitFor(() => expect(highlightStyle(editor, 'beta')).toBe(lit));
  expect(highlightStyle(editor, 'alpha')).toBe(resting);
  await userEvent.hover(editor.view.dom);

  await waitFor(() => expect(highlightStyle(editor, 'alpha')).toBe(lit));
  expect(document.activeElement).toBe(card('alpha'));
  expect(highlightStyle(editor, 'beta')).toBe(resting);
});

function clickHighlight(editor: Editor, threadId: string, edge: 'start' | 'end'): void {
  const target = highlight(editor, threadId);
  if (target === null) throw new Error(`no highlight for ${threadId}`);
  const box = target.getBoundingClientRect();
  const at = {
    clientX: edge === 'start' ? box.left + 4 : box.right - 4,
    clientY: box.top + box.height / 2,
    button: 0,
  };
  fireEvent.mouseDown(target, at);
  fireEvent.mouseUp(target, at);
}

test('a click on the open thread’s highlight closes it, as a click on its card or rail marker does', async () => {
  const editor = await mountDocument();

  clickHighlight(editor, 'alpha', 'start');
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Reply' })).toBeTruthy());

  clickHighlight(editor, 'alpha', 'end');

  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull());
});

test('an open thread that leaves the list is no longer open when it comes back', async () => {
  await mountDocument();
  act(() => emitOpenThread('alpha'));
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Reply' })).toBeTruthy());

  fixture.listThreads.mockResolvedValue(listed([BETA]));
  act(() => {
    void refreshCommentThreads({ workspaceId: fixture.workspace, docId: DOC_ID });
  });
  await waitFor(() => expect(screen.queryByTestId('comment-thread-alpha')).toBeNull());
  fixture.listThreads.mockResolvedValue(listed([ALPHA, BETA]));
  act(() => {
    void refreshCommentThreads({ workspaceId: fixture.workspace, docId: DOC_ID });
  });
  await screen.findByTestId('comment-thread-alpha');

  expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull();
});
