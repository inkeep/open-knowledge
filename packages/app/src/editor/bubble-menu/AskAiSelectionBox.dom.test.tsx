import { i18n } from '@lingui/core';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Editor } from '@tiptap/core';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';

const directory = vi.hoisted(() => ({
  dana: { userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully', email: 'dana@example.com' },
  writes: [] as string[],
}));
vi.mock('@/comments/v1-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/comments/v1-client')>();
  const write = (name: string) =>
    vi.fn(async () => {
      directory.writes.push(name);
      return { ok: false as const, reason: 'unavailable' as const };
    });
  return {
    ...actual,
    createCommentThread: write('createCommentThread'),
    applyCommentOperation: write('applyCommentOperation'),
    replyToCommentThread: write('replyToCommentThread'),
    updateCommentThread: write('updateCommentThread'),
    editCommentMessage: write('editCommentMessage'),
  };
});
vi.mock('@/editor/extensions/wiki-link-suggestion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/extensions/wiki-link-suggestion')>()),
  fetchPages: async () => [
    { docName: 'notes/plan', title: 'Plan', path: 'notes/plan.md', kind: 'page' },
  ],
}));

import {
  type AskAiAboutSelectionRequest,
  requestAskAiBox,
  subscribeToAskAiAboutSelection,
} from '@/components/handoff/ask-ai-selection-events';
import { TooltipProvider } from '@/components/ui/tooltip';
import { sharedExtensions } from '@/editor/extensions/shared';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { AskAiBubbleButton } from './AskAiBubbleButton';
import { AskAiSelectionBox } from './AskAiSelectionBox';

i18n.load('en', {});
i18n.activate('en');

const DOC = 'guides/setup';
const PASSAGE = 'Then run the build.';
const editors: Editor[] = [];

function editorWithSelection(): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    extensions: sharedExtensions,
    content: `<p>Install the CLI first. ${PASSAGE}</p>`,
  });
  editors.push(editor);
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text?.includes(PASSAGE)) {
      from = pos + node.text.indexOf(PASSAGE);
    }
  });
  editor.commands.setTextSelection({ from, to: from + PASSAGE.length });
  return editor;
}

function renderAskAi(editor: Editor, active = true) {
  return render(
    <TooltipProvider>
      <AskAiBubbleButton />
      <AskAiSelectionBox editor={editor} docName={DOC} active={active} />
    </TooltipProvider>,
  );
}

async function openBox(): Promise<HTMLElement> {
  act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));
  });
  const field = await screen.findByRole('textbox', { name: 'Ask about this passage' });
  await waitFor(() => expect(document.activeElement).toBe(field));
  return field;
}

function boxParagraph(field: HTMLElement): HTMLParagraphElement {
  const paragraph = field.querySelector('p');
  if (paragraph === null) throw new Error('The Ask AI box has no paragraph');
  return paragraph;
}

async function typeInBox(field: HTMLElement, text: string): Promise<void> {
  await act(async () => {
    const paragraph = boxParagraph(field);
    paragraph.textContent = text;
    const line = paragraph.firstChild;
    if (line !== null) document.getSelection()?.collapse(line, text.length);
    fireEvent.input(field);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function typeOnNewLine(field: HTMLElement, text: string): Promise<void> {
  await act(async () => {
    const paragraph = boxParagraph(field);
    const line = document.createTextNode(text);
    paragraph.insertBefore(line, paragraph.querySelector('br.ProseMirror-trailingBreak'));
    document.getSelection()?.collapse(line, text.length);
    fireEvent.input(field);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function askForBox(): boolean {
  let taken = false;
  act(() => {
    taken = requestAskAiBox();
  });
  return taken;
}

function captureAskAiRequests(): {
  requests: AskAiAboutSelectionRequest[];
  stop: () => void;
} {
  const requests: AskAiAboutSelectionRequest[] = [];
  const stop = subscribeToAskAiAboutSelection((request) => requests.push(request));
  return { requests, stop };
}

const SELECTED_PASSAGE = expect.objectContaining({
  surface: 'wysiwyg',
  docName: DOC,
  markdown: PASSAGE,
});

function highlightedPassage(editor: Editor): string {
  return [...editor.view.dom.querySelectorAll('[data-ask-ai-passage]')]
    .map((element) => element.textContent)
    .join('');
}

beforeAll(async () => {
  await import('./AskAiBox');
});

afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) {
    editor.view.dom.parentElement?.remove();
    editor.destroy();
  }
});

describe('the Ask AI box under a selection', () => {
  test('pressing Ask AI opens a box under the selection, focused, with the passage still highlighted', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));
    });

    const field = await screen.findByRole('textbox', { name: 'Ask about this passage' });
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(field.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')).toBe(
      'Ask about this passage',
    );
    expect(highlightedPassage(editor)).toBe(PASSAGE);
  });

  test('what you type goes to the chat with the passage, and the box closes', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'Make it shorter');
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
    await typeOnNewLine(field, 'Keep the link');
    expect(field.textContent).toBe('Make it shorterKeep the link');
    expect(field.querySelectorAll('br:not(.ProseMirror-trailingBreak)')).toHaveLength(1);
    expect(asked.requests).toEqual([]);
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: SELECTED_PASSAGE,
        note: { text: expect.any(String), mentions: [] },
      },
    ]);
    const note = new Editor({
      extensions: sharedExtensions,
      content: getSharedMarkdownManager().parse(asked.requests[0]?.note?.text ?? ''),
    });
    editors.push(note);
    expect(note.getText()).toBe('Make it shorter\nKeep the link');
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
    expect(highlightedPassage(editor)).toBe('');
  });

  test('a note pasted longer than a passage card can carry is cut to its first 4000 characters', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    await openBox();

    await userEvent.paste(`${'a'.repeat(3990)}${'b'.repeat(20)}`);
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: SELECTED_PASSAGE,
        note: { text: `${'a'.repeat(3990)}${'b'.repeat(10)}`, mentions: [] },
      },
    ]);
  });

  test('an empty box sends just the passage, from Enter or from the Add to chat button', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();

    const field = await openBox();
    await typeInBox(field, '   ');
    await userEvent.keyboard('{Enter}');
    await openBox();
    await userEvent.click(screen.getByRole('button', { name: 'Add to chat (Enter)' }));
    asked.stop();

    expect(asked.requests).toEqual([
      { snapshot: SELECTED_PASSAGE },
      { snapshot: SELECTED_PASSAGE },
    ]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
  });

  test('Escape closes the box and sends nothing, leaving the passage selected in the editor', async () => {
    const editor = editorWithSelection();
    const { from, to } = editor.state.selection;
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'never mind');
    await userEvent.keyboard('{Escape}');
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
    expect(highlightedPassage(editor)).toBe('');
    expect(editor.state.selection.from).toBe(from);
    expect(editor.state.selection.to).toBe(to);
    await waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  });

  test('clicking away closes the box and sends nothing', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();
    await typeInBox(field, 'half a thought');

    fireEvent.pointerDown(field);
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
    expect(editor.state.selection.empty).toBe(false);
  });

  test('Enter that picks a character in an input method stays in the box', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
  });

  test('no box opens without a selection or for a document that is not in front', async () => {
    const editor = editorWithSelection();
    const inactive = renderAskAi(editor, false);
    expect(askForBox()).toBe(false);
    inactive.unmount();

    renderAskAi(editor);
    editor.commands.setTextSelection(1);
    expect(askForBox()).toBe(false);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();

    editor.commands.setTextSelection({ from: 1, to: 8 });
    expect(askForBox()).toBe(true);
    expect(await screen.findByTestId('ask-ai-box')).toBeTruthy();
  });
});
