import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { paneVisibilityStore } from '@/lib/pane-visibility-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { flushCommentDrafts, registerCommentDraftFlush } from './comment-draft-lifecycle';
import { V1CommentSelectionAffordance } from './V1CommentSelectionAffordance';

const fixture = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    workspaceId: '',
    context: { principal: null as { id: string } | null },
    listeners,
    signIn(principal: { id: string } | null) {
      state.context = { principal };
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
vi.mock('@/lib/server-instance-store', () => ({
  useServerInstanceId: () => fixture.workspaceId,
}));
vi.mock('./use-mentionable-agents', () => ({ useMentionableAgents: () => [] }));
vi.mock('../editor/mentions/mention-discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/mentions/mention-discovery')>()),
  loadMentionPeople: async () => [],
  loadMentionPages: async () => [],
}));

const passage = 'Seeded before the desktop opened.';

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

beforeEach(() => {
  fixture.workspaceId = crypto.randomUUID();
  fixture.context = { principal: { id: 'comment-author' } };
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
});

afterEach(async () => {
  const { __resetPaneVisibilityStoreForTests } = await import('@/lib/pane-visibility-store');
  __resetPaneVisibilityStoreForTests();
  cleanup();
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
});

function selectedEditor(): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit],
    content: `<p>${passage}</p>`,
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  return editor;
}

function affordance(editor: Editor, docId: string | null) {
  return (
    <TooltipProvider>
      <V1CommentSelectionAffordance
        editor={editor}
        documentPath="selection-comment"
        docId={docId}
        shortcutEnabled
      />
    </TooltipProvider>
  );
}

function selectPassage(editor: Editor): void {
  editor.commands.setTextSelection({ from: 1, to: passage.length + 1 });
  editor.view.focus();
  expect(editor.state.selection.empty).toBe(false);
  expect(document.activeElement).toBe(editor.view.dom);
}

async function invokeComment() {
  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);
}

function composerCard(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="comment-composer"]');
}

async function openComposer(editor: Editor): Promise<void> {
  selectPassage(editor);
  await invokeComment();
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
}

test('the comment shortcut opens a composer only while the editor pane is on screen', async () => {
  const editor = selectedEditor();
  renderWithI18n(affordance(editor, 'doc-1'));
  act(() =>
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    }),
  );
  selectPassage(editor);

  await invokeComment();

  expect(composerCard()).toBeNull();

  act(() =>
    paneVisibilityStore.publish({
      editor: { open: true, onScreen: true },
      agents: null,
      terminal: null,
    }),
  );
  selectPassage(editor);
  await invokeComment();
  await waitFor(() => expect(composerCard()).not.toBeNull());
  await flushCommentDrafts();
});

test('the comment shortcut typed in a text field leaves the field and the selection alone', async () => {
  const editor = selectedEditor();
  renderWithI18n(affordance(editor, 'doc-1'));
  const field = document.createElement('input');
  field.setAttribute('aria-label', 'Elsewhere');
  document.body.appendChild(field);
  onTestFinished(() => field.remove());
  editor.commands.setTextSelection({ from: 1, to: passage.length + 1 });
  field.focus();
  expect(editor.state.selection.empty).toBe(false);
  expect(document.activeElement).toBe(field);

  await invokeComment();

  expect(composerCard()).toBeNull();
  expect(document.activeElement).toBe(field);
});

test('a composer opened before the document id is known stays open with its text once the id arrives', async () => {
  const editor = selectedEditor();
  const view = renderWithI18n(affordance(editor, null));
  await openComposer(editor);
  await userEvent.keyboard('Kept while connecting');
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveTextContent('Kept while connecting');

  view.rerender(affordance(editor, 'doc-1'));

  await expect.element(composer).toHaveTextContent('Kept while connecting');
  expect(
    screen.queryByText('Comments are waiting for the document to finish connecting.'),
  ).toBeNull();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Add Comment (Enter)' })).toHaveProperty(
      'disabled',
      false,
    ),
  );
  await flushCommentDrafts();
});

test('a composer bound to a document closes when the editor shows another document, and stays closed', async () => {
  const editor = selectedEditor();
  const view = renderWithI18n(affordance(editor, 'doc-1'));
  await openComposer(editor);
  await userEvent.keyboard('Written for the first document');
  await flushCommentDrafts();

  view.rerender(affordance(editor, 'doc-2'));
  await waitFor(() => expect(composerCard()).toBeNull());
  view.rerender(affordance(editor, 'doc-1'));

  expect(composerCard()).toBeNull();
});

test('an open composer listens for outside presses once, not again on every keystroke', async () => {
  const editor = selectedEditor();
  renderWithI18n(affordance(editor, 'doc-1'));
  const added = vi.spyOn(document, 'addEventListener');

  await openComposer(editor);
  await userEvent.keyboard('Several keystrokes');
  await expect
    .element(page.getByRole('textbox', { name: 'Add a comment' }))
    .toHaveTextContent('Several keystrokes');

  expect(added.mock.calls.filter(([type]) => type === 'pointerdown')).toHaveLength(1);
  await userEvent.click(document.body);
  await waitFor(() => expect(composerCard()).toBeNull());
});

test('text typed before the account is known waits for it instead of reporting a save failure', async () => {
  fixture.context = { principal: null };
  const editor = selectedEditor();
  renderWithI18n(affordance(editor, 'doc-1'));
  await openComposer(editor);

  await userEvent.keyboard('Typed before sign-in finished');

  await expect
    .element(page.getByRole('status'))
    .toHaveTextContent('Waiting for your account to load before saving this text on this device.');
  expect(screen.queryByText(/could not be saved/)).toBeNull();

  act(() => fixture.signIn({ id: 'comment-author' }));

  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  await expect
    .element(page.getByRole('textbox', { name: 'Add a comment' }))
    .toHaveTextContent('Typed before sign-in finished');
  expect(screen.queryByText(/could not be saved/)).toBeNull();
  await flushCommentDrafts();
});

test('posting before the account is known keeps the text and says it is waiting for the account', async () => {
  fixture.context = { principal: null };
  const editor = selectedEditor();
  renderWithI18n(affordance(editor, 'doc-1'));
  await openComposer(editor);
  await userEvent.keyboard('Posted before sign-in finished');
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveTextContent('Posted before sign-in finished');

  const post = screen.getByRole('button', { name: 'Add Comment (Enter)' });
  expect(post).toHaveProperty('disabled', false);
  expect(post.getAttribute('aria-disabled')).toBe('true');
  expect(document.getElementById(post.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
    'Waiting for your account to load before saving this text on this device.',
  );
  act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Add Comment (Enter)' }));
  });

  await expect
    .element(page.getByRole('status'))
    .toHaveTextContent('Waiting for your account to load before saving this text on this device.');
  await expect.element(composer).toHaveTextContent('Posted before sign-in finished');
  act(() => fixture.signIn({ id: 'comment-author' }));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(screen.queryByText(/could not be saved/)).toBeNull();
  await flushCommentDrafts();
});

test('a single keystroke before the account is known already waits for it, and posting it reports no save failure', async () => {
  fixture.context = { principal: null };
  const editor = selectedEditor();
  renderWithI18n(affordance(editor, 'doc-1'));
  await openComposer(editor);

  await userEvent.keyboard('x');
  act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Add Comment (Enter)' }));
  });

  await expect
    .element(page.getByRole('status'))
    .toHaveTextContent('Waiting for your account to load before saving this text on this device.');
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveTextContent('x');
  act(() => fixture.signIn({ id: 'comment-author' }));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(screen.queryByText(/could not be saved/)).toBeNull();
  await flushCommentDrafts();
});

test('text typed before both the document id and the account are known survives both arriving', async () => {
  fixture.context = { principal: null };
  const editor = selectedEditor();
  const view = renderWithI18n(affordance(editor, null));
  await openComposer(editor);
  await userEvent.keyboard('Typed before anything loaded');
  const composer = page.getByRole('textbox', { name: 'Add a comment' });

  view.rerender(affordance(editor, 'doc-1'));
  await expect.element(composer).toHaveTextContent('Typed before anything loaded');
  act(() => fixture.signIn({ id: 'comment-author' }));

  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  await expect.element(composer).toHaveTextContent('Typed before anything loaded');
  await flushCommentDrafts();
});

test('a composer bound to a document stays open while the document id briefly reads as unknown', async () => {
  const editor = selectedEditor();
  const view = renderWithI18n(affordance(editor, 'doc-1'));
  await openComposer(editor);
  await userEvent.keyboard('Still here');

  view.rerender(affordance(editor, null));
  view.rerender(affordance(editor, 'doc-1'));

  await expect
    .element(page.getByRole('textbox', { name: 'Add a comment' }))
    .toHaveTextContent('Still here');
  await flushCommentDrafts();
});

test('a composer bound to one document closes when the id comes back as another after a blip', async () => {
  const editor = selectedEditor();
  const view = renderWithI18n(affordance(editor, 'doc-1'));
  await openComposer(editor);
  await userEvent.keyboard('Written for the first document');
  await flushCommentDrafts();

  view.rerender(affordance(editor, null));
  view.rerender(affordance(editor, 'doc-2'));
  await waitFor(() => expect(composerCard()).toBeNull());
  view.rerender(affordance(editor, 'doc-1'));

  expect(composerCard()).toBeNull();
});

test('a selection whose document changes while earlier drafts are saved opens nothing and gives the editor its focus back', async () => {
  const editor = selectedEditor();
  const view = renderWithI18n(affordance(editor, 'doc-1'));
  const pending = Promise.withResolvers<void>();
  const unregister = registerCommentDraftFlush(() => pending.promise);
  onTestFinished(unregister);
  selectPassage(editor);

  await invokeComment();
  expect(document.activeElement).not.toBe(editor.view.dom);
  view.rerender(affordance(editor, 'doc-2'));
  unregister();
  await act(async () => pending.resolve());

  await waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  expect(composerCard()).toBeNull();
});
