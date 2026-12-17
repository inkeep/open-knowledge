import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY, MarkdownManager } from '@inkeep/openknowledge-core';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { act, cleanup, renderHook, screen, waitFor } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { evictTiptapEditor, mountTiptapEditor } from '@/editor/editor-cache';
import { setEditorDocument } from '@/editor/extensions/doc-context';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from '../editor/extensions/shared';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentsAwaitingDocument, useAwaitingRemovals } from './CommentsAwaitingDocument';
import { CommentsAwaitingDocumentSender } from './CommentsAwaitingDocumentSender';
import { useCommentsAwaitingDocument } from './comment-awaiting-document';
import { openCommentDraftSession, queueCommentAwaitingDocument } from './comment-draft-repository';
import { setCommentsAvailable } from './provider';
import { useCommentDraftScope } from './use-comment-draft';
import { V1CommentSelectionAffordance } from './V1CommentSelectionAffordance';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    workspaceId: '',
    branch: 'main' as string | null,
    context: {
      principal: { id: 'comment-author', displayName: 'Me', displayImage: null },
      poolEntries: [] as { documentPath: string; provider: { document: unknown } }[],
    },
    listeners,
    publish() {
      state.context = { ...state.context };
      for (const listener of listeners) listener();
    },
  };
  return state;
});

vi.mock('@/editor/DocumentContext', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  };
  return {
    useOptionalDocumentContext: () => useSyncExternalStore(subscribe, () => fixture.context),
  };
});
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  },
  getBranchSnapshot: () => fixture.branch,
}));
vi.mock('@/lib/server-instance-store', () => ({
  useServerInstanceId: () => fixture.workspaceId,
}));
vi.mock('./use-mentionable-agents', () => ({
  useMentionableAgents: () => [],
  canStartCommentAgents: () => true,
}));
vi.mock('../editor/mentions/mention-discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/mentions/mention-discovery')>()),
  loadMentionPeople: async () => [],
  loadMentionPages: async () => [],
}));
vi.mock('./v1-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-store')>()),
  getLoadedCommentsScopes: () => [],
  subscribeToLoadedCommentsScopes: () => () => {},
  refreshCommentThreads: async (): Promise<CommentsSnapshot> => ({
    status: 'ready',
    threads: [],
    refreshing: false,
    failure: null,
  }),
  showPostedCommentThread: () => {},
  forgetPostedCommentThread: () => {},
}));

const BRAIN_A = '6d0c2f4e-8a1b-4c3d-9e5f-7a6b5c4d3e2f';
const BRAIN_B = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b';
const DOC_NAME = 'connecting-page';
const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et033';
const PASSAGE = 'selected words';
const TEXT = `Before the ${PASSAGE} and after.`;

const fetchMock = vi.fn<typeof fetch>();

interface SentComment {
  readonly path: string;
  readonly documentId: string;
  readonly target: { readonly kind: string; readonly quote?: string };
  readonly body: string;
}

async function requestBody(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  return input instanceof Request ? input.clone().text() : String(init?.body ?? '{}');
}

async function sentComments(): Promise<SentComment[]> {
  const sent: SentComment[] = [];
  for (const [input, init] of fetchMock.mock.calls) {
    const request = input instanceof Request ? input : null;
    const method = request?.method ?? init?.method ?? 'GET';
    const path = new URL(String(request?.url ?? input), window.location.href).pathname;
    if (method !== 'POST' || !path.endsWith('/comments')) continue;
    const body = JSON.parse(await requestBody(input, init)) as Omit<SentComment, 'path'>;
    sent.push({ path, documentId: body.documentId, target: body.target, body: body.body });
  }
  return sent;
}

drainIndexedDbAfterEachTest();

beforeEach(() => {
  fixture.workspaceId = crypto.randomUUID();
  fixture.branch = 'main';
  fixture.context = {
    principal: { id: 'comment-author', displayName: 'Me', displayImage: null },
    poolEntries: [],
  };
  setCommentsAvailable(true);
  setBrowserBrainId(BRAIN_A);
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async (input, init) => {
    const body = JSON.parse(await requestBody(input, init)) as {
      idempotencyKey?: string;
      documentId?: string;
    };
    return Response.json({
      brainId: FIXTURE_BRAIN_ID,
      id: resourceIdFromUuid('commentThread', body.idempotencyKey ?? ''),
      documentId: body.documentId ?? DOC_ID,
      target: { kind: 'document' },
      visibility: 'shared',
      createdBy: { id: 'comment-author', name: '', image: null, email: '' },
      actor: null,
      status: 'open',
      createdAt: new Date(1).toISOString(),
      updatedAt: null,
      path: null,
      passage: null,
      messages: [],
    });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setCommentsAvailable(false);
});

interface OpenPage {
  readonly editor: Editor;
  readonly document: Y.Doc;
  connect(): void;
  park(): void;
}

function openPage(): OpenPage {
  evictTiptapEditor(DOC_NAME, 'closed');
  const document = new Y.Doc();
  const host = window.document.createElement('div');
  window.document.body.appendChild(host);
  const { editor } = mountTiptapEditor({
    documentPath: DOC_NAME,
    container: host,
    factory: (container) => ({
      editor: new Editor({
        element: container,
        extensions: sharedExtensions,
        content: new MarkdownManager({ extensions: sharedExtensions }).parse(TEXT),
      }),
      ydoc: document,
      ytext: document.getText('source'),
      provider: { document, destroy: () => {} } as unknown as HocuspocusProvider,
    }),
  });
  setEditorDocument(editor, document);
  registerEditor(DOC_NAME, editor);
  act(() => {
    fixture.context.poolEntries = [{ documentPath: DOC_NAME, provider: { document } }];
    fixture.publish();
  });
  onTestFinished(() => {
    unregisterEditor(DOC_NAME, editor);
    evictTiptapEditor(DOC_NAME, 'closed');
    host.remove();
  });
  return {
    editor,
    document,
    connect: () => act(() => document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOC_ID)),
    park: () => {
      unregisterEditor(DOC_NAME, editor);
      setEditorDocument(editor, null);
    },
  };
}

function AwaitingCards() {
  const all = useCommentsAwaitingDocument();
  const removals = useAwaitingRemovals(all);
  const waiting = all.filter((comment) => comment.documentPath === DOC_NAME);
  return (
    <CommentsAwaitingDocument comments={waiting} removals={removals} documentPath={DOC_NAME} />
  );
}

function app(editor: Editor | null, docId: string | null) {
  return (
    <TooltipProvider>
      <CommentOutboxCoordinator />
      <CommentsAwaitingDocumentSender />
      <AwaitingCards />
      {editor !== null && (
        <V1CommentSelectionAffordance
          editor={editor}
          documentPath={DOC_NAME}
          docId={docId}
          shortcutEnabled
        />
      )}
    </TooltipProvider>
  );
}

async function commentOnPassage(editor: Editor, text: string): Promise<void> {
  const from = editor.state.doc.textContent.indexOf(PASSAGE) + 1;
  editor.commands.setTextSelection({ from, to: from + PASSAGE.length });
  editor.view.focus();
  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
  await userEvent.keyboard(text);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull());
}

async function settle(): Promise<void> {
  window.dispatchEvent(new Event('focus'));
  await new Promise((resolve) => setTimeout(resolve, 300));
}

test('a comment posted before the page has a document id shows as sending, then sends once when the id arrives', async () => {
  const { editor, connect } = openPage();
  const view = renderWithI18n(app(editor, null));

  await commentOnPassage(editor, 'Written while connecting');

  const card = await screen.findByRole('article');
  expect(card.textContent).toContain('Sending');
  expect(card.textContent).toContain('Written while connecting');
  await settle();
  expect(await sentComments()).toEqual([]);

  connect();
  view.rerender(app(editor, DOC_ID));

  await waitFor(async () => expect(await sentComments()).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
  await settle();
  expect(await sentComments()).toEqual([
    expect.objectContaining({
      documentId: DOC_ID,
      target: expect.objectContaining({ kind: 'text', quote: PASSAGE }),
      body: 'Written while connecting',
    }),
  ]);
});

test('a comment posted before the document id sends once the id arrives while the page is out of view', async () => {
  const { editor, connect, park } = openPage();
  const view = renderWithI18n(app(editor, null));
  await commentOnPassage(editor, 'Sent from a page in the background');
  await screen.findByRole('article');

  view.rerender(app(null, null));
  park();
  connect();

  await waitFor(async () => expect(await sentComments()).toHaveLength(1));
  await settle();
  expect(await sentComments()).toEqual([
    expect.objectContaining({
      documentId: DOC_ID,
      target: expect.objectContaining({ kind: 'text', quote: PASSAGE }),
      body: 'Sent from a page in the background',
    }),
  ]);
});

test('a comment queued before the document id survives a reload and sends once when the id arrives', async () => {
  const before = openPage();
  const first = renderWithI18n(app(before.editor, null));
  await commentOnPassage(before.editor, 'Kept across a reload');
  await screen.findByRole('article');
  first.unmount();
  evictTiptapEditor(DOC_NAME, 'closed');

  const after = openPage();
  const reloaded = renderWithI18n(app(after.editor, null));
  const card = await screen.findByRole('article');
  expect(card.textContent).toContain('Kept across a reload');
  await settle();
  expect(await sentComments()).toEqual([]);

  after.connect();
  reloaded.rerender(app(after.editor, DOC_ID));

  await waitFor(async () => expect(await sentComments()).toHaveLength(1));
  await settle();
  expect(await sentComments()).toEqual([
    expect.objectContaining({
      documentId: DOC_ID,
      target: expect.objectContaining({ kind: 'text', quote: PASSAGE }),
      body: 'Kept across a reload',
    }),
  ]);
});

test('a comment whose selected text is deleted before the document id arrives is sent as a page comment', async () => {
  const { editor, connect } = openPage();
  const view = renderWithI18n(app(editor, null));
  await commentOnPassage(editor, 'About a passage that goes away');
  await screen.findByRole('article');

  const from = editor.state.doc.textContent.indexOf(PASSAGE) + 1;
  act(() => {
    editor.commands.deleteRange({ from, to: from + PASSAGE.length });
  });
  expect(editor.state.doc.textContent).not.toContain(PASSAGE);

  connect();
  view.rerender(app(editor, DOC_ID));

  await waitFor(async () => expect(await sentComments()).toHaveLength(1));
  await settle();
  expect(await sentComments()).toEqual([
    expect.objectContaining({
      documentId: DOC_ID,
      target: { kind: 'document' },
      body: 'About a passage that goes away',
    }),
  ]);
});

test('a comment posted before the branch is known still sends once the branch and the document id arrive', async () => {
  fixture.branch = null;
  const { editor, connect } = openPage();
  const view = renderWithI18n(app(editor, null));
  await commentOnPassage(editor, 'Written before the branch loaded');
  await screen.findByRole('article');

  act(() => {
    fixture.branch = 'main';
    fixture.publish();
  });
  connect();
  view.rerender(app(editor, DOC_ID));

  await waitFor(async () => expect(await sentComments()).toHaveLength(1));
  await settle();
  expect(await sentComments()).toEqual([
    expect.objectContaining({ documentId: DOC_ID, body: 'Written before the branch loaded' }),
  ]);
});

test('a comment written on one branch is not sent while another branch is shown, and goes out back on its own', async () => {
  const { editor, connect } = openPage();
  const view = renderWithI18n(app(editor, null));
  await commentOnPassage(editor, 'Written on main');
  await screen.findByRole('article');

  act(() => {
    fixture.branch = 'feature';
    fixture.publish();
  });
  connect();
  view.rerender(app(editor, DOC_ID));
  await settle();
  await settle();
  expect(await sentComments()).toEqual([]);

  act(() => {
    fixture.branch = 'main';
    fixture.publish();
  });

  await waitFor(async () => expect(await sentComments()).toHaveLength(1));
  await settle();
  expect(await sentComments()).toEqual([
    expect.objectContaining({ documentId: DOC_ID, body: 'Written on main' }),
  ]);
});

test('a comment queued in one brain is never sent to the brain shown next, and goes out in its own brain', async () => {
  const first = openPage();
  const view = renderWithI18n(app(first.editor, null));
  await commentOnPassage(first.editor, 'Belongs to the first brain');
  await screen.findByRole('article');

  act(() => {
    switchBrainScope({ brainPath: `/projects/${BRAIN_B}` });
    setBrowserBrainId(BRAIN_B);
  });
  first.connect();
  view.rerender(app(first.editor, DOC_ID));
  await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
  await settle();
  await settle();

  expect(await sentComments()).toEqual([]);

  view.unmount();
  act(() => {
    switchBrainScope({ brainPath: null });
    setBrowserBrainId(BRAIN_A);
  });
  const reopened = openPage();
  reopened.connect();
  renderWithI18n(app(reopened.editor, DOC_ID));

  await waitFor(async () => expect(await sentComments()).toHaveLength(1));
  await settle();
  const sent = await sentComments();
  expect(sent).toEqual([
    expect.objectContaining({ documentId: DOC_ID, body: 'Belongs to the first brain' }),
  ]);
  expect(sent.some((comment) => comment.path.includes(BRAIN_B))).toBe(false);
});

test('a page of the brain shown before a switch never sends a comment written in the brain shown next', async () => {
  const stale = openPage();
  const view = renderWithI18n(app(null, null));
  await settle();

  act(() => {
    switchBrainScope({ brainPath: `/projects/${BRAIN_B}` });
    setBrowserBrainId(BRAIN_B);
  });
  view.rerender(app(null, null));
  const { result } = renderHook(() => useCommentDraftScope());
  const scope = result.current ?? expect.unreachable('the brain shown next has a comment scope');
  await queueCommentAwaitingDocument(await openCommentDraftSession(scope), {
    documentPath: DOC_NAME,
    draftId: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    displayDraft: { body: 'Written in the brain shown next', mentions: [], visibility: 'shared' },
  });
  await screen.findByRole('article');

  stale.connect();
  await settle();
  await settle();

  expect(await sentComments()).toEqual([]);
  expect(screen.getByRole('article').textContent).toContain('Written in the brain shown next');
});
