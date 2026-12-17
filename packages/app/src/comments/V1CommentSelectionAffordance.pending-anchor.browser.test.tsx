import { findCommentThreadRange, MarkdownManager } from '@inkeep/openknowledge-core';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, renderHook, screen, waitFor } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from '../editor/extensions/shared';
import { listCommentOutbox, openCommentDraftSession } from './comment-draft-repository';
import { storeUnreadableDraft } from './stored-comment-draft.test-helper';
import { useCommentDraftScope } from './use-comment-draft';
import { V1CommentSelectionAffordance } from './V1CommentSelectionAffordance';
import { V1CommentAnchorLayer } from './v1-anchor-decorations';
import { attachPendingCommentAnchor } from './v1-lifecycle';
import type { CommentsSnapshot } from './v1-store';

beforeEach(() => {
  setBrowserBrainId('5a1c3e7b-2d4f-4a6b-8c9d-0e1f2a3b4c5d');
});

afterEach(() => {
  setBrowserBrainId(null);
});

const fixture = vi.hoisted(() => ({
  workspaceId: '',
  threads: [] as CommentThread[],
  listeners: new Set<() => void>(),
}));

vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({
    principal: { id: 'comment-author', displayName: 'Me', displayImage: null },
  }),
}));
vi.mock('@/lib/server-instance-store', () => ({
  useServerInstanceId: () => fixture.workspaceId,
}));
vi.mock('./use-mentionable-agents', () => ({ useMentionableAgents: () => [] }));
vi.mock('../editor/mentions/mention-discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/mentions/mention-discovery')>()),
  loadMentionPeople: async () => [],
  loadMentionPages: async () => [],
}));
vi.mock('./v1-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-store')>()),
  getCommentsSnapshot: (): CommentsSnapshot => ({
    status: 'ready',
    threads: fixture.threads,
    refreshing: false,
    failure: null,
  }),
  retainCommentThreads: () => () => {},
  subscribeToComments: (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  },
}));

const PASSAGE = 'selected words';
const TEXT = `Before the ${PASSAGE} and after.`;
const THREAD_ID = 'thread-posted';
const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et043';

beforeEach(() => {
  fixture.workspaceId = crypto.randomUUID();
  fixture.threads = [];
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mountEditor(extensions: Editor['options']['extensions'], content?: unknown): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions,
    ...(content === undefined ? {} : { content: content as Editor['options']['content'] }),
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  return editor;
}

function renderComments(editor: Editor): void {
  renderWithI18n(
    <TooltipProvider>
      <V1CommentAnchorLayer editor={editor} docId={DOC_ID} />
      <V1CommentSelectionAffordance
        editor={editor}
        documentPath="pending-anchor"
        docId={DOC_ID}
        shortcutEnabled
      />
    </TooltipProvider>,
  );
}

function documentWithComments(): Editor {
  const editor = mountEditor(
    sharedExtensions,
    new MarkdownManager({ extensions: sharedExtensions }).parse(TEXT),
  );
  renderComments(editor);
  return editor;
}

function collaborativeDocumentWithComments(): { local: Editor; peer: Editor } {
  const docs = [new Y.Doc(), new Y.Doc()] as const;
  const [local, peer] = docs.map((doc) =>
    mountEditor([...sharedExtensions, Collaboration.configure({ document: doc })]),
  );
  if (local === undefined || peer === undefined) throw new Error('both editors must mount');
  local.commands.setContent(new MarkdownManager({ extensions: sharedExtensions }).parse(TEXT));
  Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]));
  docs.forEach((doc, index) => {
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'peer') Y.applyUpdate(docs[1 - index], update, 'peer');
    });
  });
  onTestFinished(() => {
    for (const doc of docs) doc.destroy();
  });
  renderComments(local);
  return { local, peer };
}

function highlighted(editor: Editor): { text: string; threads: (string | null)[] } {
  const marks = [...editor.view.dom.querySelectorAll<HTMLElement>('[style*="background-color"]')];
  return {
    text: marks.map((mark) => mark.textContent ?? '').join(''),
    threads: marks.map((mark) => mark.getAttribute('data-comment-thread')),
  };
}

function editBeforePassage(editor: Editor, text: string): void {
  act(() => {
    editor.commands.insertContentAt(1, text);
  });
}

async function draftSession() {
  const { result } = renderHook(() => useCommentDraftScope());
  const scope = result.current;
  if (scope === null) throw new Error('The comment draft scope did not resolve');
  return openCommentDraftSession(scope);
}

async function queuedComments() {
  return listCommentOutbox(await draftSession());
}

test('setting aside an unreadable selection draft returns focus to its composer', async () => {
  setBrowserBrainId(crypto.randomUUID());
  const editor = documentWithComments();
  const from = TEXT.indexOf(PASSAGE) + 1;
  const to = from + PASSAGE.length;
  await storeUnreadableDraft(await draftSession(), {
    kind: 'text',
    id: JSON.stringify(['text', DOC_ID, from, to, PASSAGE]),
    docId: DOC_ID,
  });
  editor.commands.setTextSelection({ from, to });
  editor.view.focus();
  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);
  const action = await screen.findByRole('button', { name: 'Set draft aside' });
  act(() => action.focus());
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(action.isConnected).toBe(false));
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
});

test('a new comment keeps its passage highlighted and anchored through later edits until its thread lists', async () => {
  const editor = documentWithComments();
  await waitFor(() => expect(fixture.listeners.size).toBeGreaterThan(0));
  const from = TEXT.indexOf(PASSAGE) + 1;
  editor.commands.setTextSelection({ from, to: from + PASSAGE.length });
  editor.view.focus();
  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard('Please check');

  editBeforePassage(editor, 'A collaborator typed this. ');
  await userEvent.keyboard('{Enter}');

  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull());
  expect(screen.queryByText('The selected text changed. Select it again and retry.')).toBeNull();
  const [queued] = await queuedComments();
  expect(queued?.anchor?.text).toBe(PASSAGE);
  expect(highlighted(editor)).toEqual({ text: PASSAGE, threads: [null] });

  editBeforePassage(editor, 'More text before. ');
  expect(highlighted(editor)).toEqual({ text: PASSAGE, threads: [null] });

  const operationId = queued?.operation.operationId ?? '';
  expect(attachPendingCommentAnchor(operationId, THREAD_ID)).toBe('marked');
  const range = findCommentThreadRange(editor.state.doc, THREAD_ID);
  expect(editor.state.doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe(PASSAGE);
  expect(highlighted(editor)).toEqual({ text: PASSAGE, threads: [null] });

  fixture.threads = [
    {
      brainId: FIXTURE_BRAIN_ID,
      id: THREAD_ID,
      documentId: DOC_ID,
      target: { kind: 'text', quote: PASSAGE, prefix: null, suffix: null },
      visibility: 'shared',
      createdBy: { id: 'comment-author', name: '', image: null, email: '' },
      actor: null,
      status: 'open',
      createdAt: new Date(1).toISOString(),
      updatedAt: null,
      path: null,
      passage: null,
      messages: [],
    },
  ];
  act(() => {
    for (const listener of fixture.listeners) listener();
  });
  expect(highlighted(editor)).toEqual({ text: PASSAGE, threads: [THREAD_ID] });
});

test('a new comment keeps its passage through a collaborator’s edits from composing until its thread lists', async () => {
  const { local, peer } = collaborativeDocumentWithComments();
  await waitFor(() => expect(fixture.listeners.size).toBeGreaterThan(0));
  const from = local.state.doc.textContent.indexOf(PASSAGE) + 1;
  local.commands.setTextSelection({ from, to: from + PASSAGE.length });
  local.view.focus();
  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard('Please check');

  editBeforePassage(peer, 'A collaborator typed this. ');
  expect(local.state.doc.textContent.startsWith('A collaborator typed this.')).toBe(true);
  await userEvent.keyboard('{Enter}');

  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull());
  expect(screen.queryByText('The selected text changed. Select it again and retry.')).toBeNull();
  const [queued] = await queuedComments();
  expect(queued?.anchor?.text).toBe(PASSAGE);
  expect(highlighted(local)).toEqual({ text: PASSAGE, threads: [null] });

  editBeforePassage(peer, 'More text before. ');
  expect(highlighted(local)).toEqual({ text: PASSAGE, threads: [null] });

  expect(attachPendingCommentAnchor(queued?.operation.operationId ?? '', THREAD_ID)).toBe('marked');
  const range = findCommentThreadRange(local.state.doc, THREAD_ID);
  expect(local.state.doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe(PASSAGE);
  expect(highlighted(local)).toEqual({ text: PASSAGE, threads: [null] });
});

test('a collaborator deleting the end or all of a pending passage shrinks or clears it, never covering text beside it', async () => {
  const { local, peer } = collaborativeDocumentWithComments();
  await waitFor(() => expect(fixture.listeners.size).toBeGreaterThan(0));
  const from = local.state.doc.textContent.indexOf(PASSAGE) + 1;
  local.commands.setTextSelection({ from, to: from + PASSAGE.length });
  local.view.focus();
  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
  await userEvent.keyboard('Please check');
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull());
  expect(highlighted(local)).toEqual({ text: PASSAGE, threads: [null] });

  const end = from + PASSAGE.length;
  act(() => {
    peer.commands.deleteRange({ from: end - 1, to: end });
  });
  expect(local.state.doc.textContent).toBe(TEXT.replace(PASSAGE, PASSAGE.slice(0, -1)));
  expect(highlighted(local)).toEqual({ text: PASSAGE.slice(0, -1), threads: [null] });

  act(() => {
    peer.commands.deleteRange({ from, to: end - 1 });
  });
  expect(highlighted(local)).toEqual({ text: '', threads: [] });
});
