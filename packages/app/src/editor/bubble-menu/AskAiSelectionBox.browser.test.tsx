import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Editor, isMacOS } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent as keyboardUser } from 'vitest/browser';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';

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
  fetchPages: async () => [{ documentPath: 'notes/plan.md', title: 'Plan', kind: 'page' }],
}));

import {
  type AskAiAboutSelectionRequest,
  requestAskAiBox,
  subscribeToAskAiAboutSelection,
} from '@/components/handoff/ask-ai-selection-events';
import { ReportBugMenuTrigger } from '@/components/ReportBugMenuTrigger';
import { TooltipProvider } from '@/components/ui/tooltip';
import { sharedExtensions } from '@/editor/extensions/shared';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { paintsOnTop } from '../../../tests/foundation/paints-on-top.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AskAiBubbleButton } from './AskAiBubbleButton';
import { AskAiSelectionBox } from './AskAiSelectionBox';

const DOC = 'guides/setup';
const PASSAGE = 'Then run the build.';
const editors: Editor[] = [];

const SERVER = parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
const BRAIN_ID =
  parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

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
  return renderWithI18n(
    <TooltipProvider>
      <AskAiBubbleButton />
      <AskAiSelectionBox editor={editor} documentPath={DOC} active={active} />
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

async function typeInBox(field: HTMLElement, text: string): Promise<void> {
  await act(async () => {
    const paragraph = field.querySelector('p');
    if (paragraph === null) throw new Error('The Ask AI box has no paragraph');
    paragraph.textContent = text;
    const line = paragraph.firstChild;
    if (line !== null) document.getSelection()?.collapse(line, text.length);
    fireEvent.input(field);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function boxParagraph(field: HTMLElement): HTMLParagraphElement {
  const paragraph = field.querySelector('p');
  if (paragraph === null) throw new Error('The Ask AI box has no paragraph');
  return paragraph;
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

function highlightedPassage(editor: Editor): string {
  return [...editor.view.dom.querySelectorAll('[data-ask-ai-passage]')]
    .map((element) => element.textContent)
    .join('');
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
  documentPath: DOC,
  markdown: PASSAGE,
});

function showCloudBrain(): LocalEndpointStandIn {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud('brains.members.list', () => brainMemberPage([directory.dana]));
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      windowKind: 'main',
      config: { mcpLauncher: 'cloud' },
      agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'account-a' },
      workspaceId: 'workspace-a',
      brainId: BRAIN_ID,
    },
    name: 'Cloud notes',
  });
  return endpoint;
}

function memberListReads(endpoint: LocalEndpointStandIn): readonly string[] {
  return endpoint.requests
    .map((request) => request.url.pathname)
    .filter((pathname) => pathname.endsWith('/members'));
}

describe('@ mentions in the Ask AI box', () => {
  let endpoint: LocalEndpointStandIn;

  beforeEach(() => {
    directory.writes.length = 0;
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    setBrainRuntime(true);
    endpoint = showCloudBrain();
  });

  afterEach(() => {
    for (const editor of editors.splice(0)) {
      editor.view.dom.parentElement?.remove();
      editor.destroy();
    }
    __resetMentionDirectoryForTests();
    switchBrainScope({ brainPath: null });
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });

  test('typing @ offers the people and files a comment offers, but none of your agents', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const field = await openBox();

    await typeInBox(field, 'Ask @');

    await screen.findByRole('option', { name: 'Mention Dana Scully' });
    await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' });
    expect(
      screen
        .getAllByRole('option')
        .map((option) => option.getAttribute('aria-label'))
        .filter((label) => label?.startsWith('Mention your agent')),
    ).toEqual([]);
  });

  test('choosing a person and a file puts their chips in the box, and Enter sends one card whose note carries them, writing nothing to comments', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'Ask @Dan');
    fireEvent.click(await screen.findByRole('option', { name: 'Mention Dana Scully' }));
    expect(field.querySelector('[data-comment-person]')?.textContent).toBe('Dana Scully');
    await typeInBox(field, 'Ask Dana Scully about @Pla');
    fireEvent.click(await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' }));
    expect(field.querySelector('[data-comment-file]')?.textContent).toBe('Plan');
    expect(field.querySelector('[data-comment-person]')?.textContent).toBe('Dana Scully');
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: SELECTED_PASSAGE,
        note: {
          text: 'Ask <@usr_7km2xp9qa4ls> about [Plan](/notes/plan.md)',
          mentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
        },
        submit: true,
      },
    ]);
    expect(memberListReads(endpoint)).toContain(`/v1/brains/${BRAIN_ID}/members`);
    expect(directory.writes).toEqual([]);
  });

  test('Enter while the picker is open picks the highlighted person, and only the next Enter sends', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'Ask @Dan');
    await screen.findByRole('option', { name: 'Mention Dana Scully' });
    await userEvent.keyboard('{Enter}');

    expect(asked.requests).toEqual([]);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(field.querySelector('[data-comment-person]')?.textContent).toBe('Dana Scully');
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      {
        snapshot: SELECTED_PASSAGE,
        note: {
          text: 'Ask <@usr_7km2xp9qa4ls>',
          mentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
        },
        submit: true,
      },
    ]);
  });

  test('Escape with the picker open closes only the picker; the next Escape closes the box', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await typeInBox(field, 'Ask @Dan');
    await screen.findByRole('option', { name: 'Mention Dana Scully' });
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
  });

  test('Escape while composing text with an input method keeps the box and the question', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();
    await typeInBox(field, 'Why does');

    fireEvent.compositionStart(field);
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
    asked.stop();

    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    expect(field.textContent).toBe('Why does');
    expect(asked.requests).toEqual([]);
  });

  test('Escape on a highlighted mention suggestion closes only the suggestions and returns to the question', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();
    await typeInBox(field, 'Ask @Dan');
    const option = await screen.findByRole('option', { name: 'Mention Dana Scully' });

    act(() => option.focus());
    await userEvent.keyboard('{Escape}');
    asked.stop();

    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(asked.requests).toEqual([]);
  });

  test('Escape on Retry after mentions fail to load closes only the mention popup and returns to the question', async () => {
    endpoint.answerCloud('brains.members.list', async () => new Response(null, { status: 500 }));
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();
    await typeInBox(field, 'Ask @Dan');
    const retry = await screen.findByRole('button', { name: 'Retry' });

    act(() => retry.focus());
    await userEvent.keyboard('{Escape}');
    asked.stop();

    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(asked.requests).toEqual([]);
  });

  test('Report a bug opened from the desktop menu paints above the box, which is on top again once it closes', async () => {
    const editor = editorWithSelection();
    renderWithI18n(
      <TooltipProvider>
        <AskAiBubbleButton />
        <AskAiSelectionBox editor={editor} documentPath={DOC} active />
        <ReportBugMenuTrigger />
      </TooltipProvider>,
    );
    const field = await openBox();
    await typeInBox(field, 'Why does the build need this step?');
    const box = screen.getByTestId('ask-ai-box');
    expect(paintsOnTop(box)).toBe(true);

    act(() => emitLocalMenuAction('report-bug', { launcherBorne: false }));
    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(paintsOnTop(box)).toBe(false);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(paintsOnTop(box)).toBe(true));
  });
});

function cleanUpEditors(): void {
  for (const editor of editors.splice(0)) {
    editor.view.dom.parentElement?.remove();
    editor.destroy();
  }
}

describe('the Ask AI box under a selection', () => {
  afterEach(() => {
    cleanUpEditors();
    localStorage.clear();
  });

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

  test('Shift+Enter starts a new line, and Enter sends what you typed with the passage and closes the box', async () => {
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
        submit: true,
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
        submit: true,
      },
    ]);
  });

  test('an empty box sends just the passage, from Enter or from the Send button', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();

    const field = await openBox();
    await typeInBox(field, '   ');
    await userEvent.keyboard('{Enter}');
    await openBox();
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    asked.stop();

    expect(asked.requests).toEqual([
      { snapshot: SELECTED_PASSAGE, submit: true },
      { snapshot: SELECTED_PASSAGE, submit: true },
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

describe('sending now or adding to the draft from the Ask AI box', () => {
  const modifier = isMacOS() ? 'Meta' : 'Control';

  afterEach(() => {
    cleanUpEditors();
  });

  async function reopenAfterReload(editor: Editor, rendered: { unmount: () => void }) {
    rendered.unmount();
    const again = renderAskAi(editor);
    await openBox();
    return again;
  }

  test('the button always sends, and its menu offers only Add to draft, which stages the passage unsent without becoming the button', async () => {
    const editor = editorWithSelection();
    const rendered = renderAskAi(editor);
    const asked = captureAskAiRequests();

    await openBox();
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send.textContent).toBe('Send');
    expect(send.getAttribute('aria-keyshortcuts')).toBe('Enter');
    await userEvent.click(screen.getByRole('button', { name: 'More send options' }));
    const menu = await screen.findByRole('menu', { name: 'Send options' });
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^Add to draftSend later from chat(⌥ Enter|Alt Enter)$/),
    ]);
    expect(items[0]?.getAttribute('aria-keyshortcuts')).toBe('Alt+Enter');

    await userEvent.click(items[0] as HTMLElement);
    expect(asked.requests).toEqual([{ snapshot: SELECTED_PASSAGE, submit: false }]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();

    await reopenAfterReload(editor, rendered);
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    await userEvent.keyboard('{Enter}');
    asked.stop();

    expect(asked.requests).toEqual([
      { snapshot: SELECTED_PASSAGE, submit: false },
      { snapshot: SELECTED_PASSAGE, submit: true },
    ]);
  });

  test('Option or Alt+Enter adds to the draft and Cmd or Ctrl+Enter sends, and neither changes the button', async () => {
    const editor = editorWithSelection();
    const rendered = renderAskAi(editor);
    const asked = captureAskAiRequests();

    await openBox();
    await keyboardUser.keyboard('{Alt>}{Enter}{/Alt}');
    expect(asked.requests).toEqual([{ snapshot: SELECTED_PASSAGE, submit: false }]);

    await reopenAfterReload(editor, rendered);
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    await keyboardUser.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);
    asked.stop();

    expect(asked.requests).toEqual([
      { snapshot: SELECTED_PASSAGE, submit: false },
      { snapshot: SELECTED_PASSAGE, submit: true },
    ]);
  });

  test('in a list item, Enter adds an item while Cmd or Ctrl+Enter sends and Option or Alt+Enter adds to the draft', async () => {
    const editor = editorWithSelection();
    const rendered = renderAskAi(editor);
    const asked = captureAskAiRequests();
    const field = await openBox();

    await keyboardUser.keyboard('- first');
    await waitFor(() => expect(field.querySelector('li')?.textContent).toBe('first'));
    await keyboardUser.keyboard('{Enter}');
    expect(field.querySelectorAll('li')).toHaveLength(2);
    expect(asked.requests).toEqual([]);
    await keyboardUser.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);
    expect(asked.requests).toEqual([
      expect.objectContaining({ snapshot: SELECTED_PASSAGE, submit: true }),
    ]);

    rendered.unmount();
    renderAskAi(editor);
    const again = await openBox();
    await keyboardUser.keyboard('- second');
    await waitFor(() => expect(again.querySelector('li')?.textContent).toBe('second'));
    await keyboardUser.keyboard('{Alt>}{Enter}{/Alt}');
    asked.stop();

    expect(asked.requests).toEqual([
      expect.objectContaining({ submit: true }),
      expect.objectContaining({ snapshot: SELECTED_PASSAGE, submit: false }),
    ]);
  });

  test('Escape in the send menu closes only the menu; the next Escape closes the box and sends nothing', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    await openBox();
    const trigger = screen.getByRole('button', { name: 'More send options' });

    await userEvent.click(trigger);
    const menu = await screen.findByRole('menu', { name: 'Send options' });
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    await keyboardUser.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    await keyboardUser.keyboard('{Escape}');
    asked.stop();

    await waitFor(() => expect(screen.queryByTestId('ask-ai-box')).toBeNull());
    expect(asked.requests).toEqual([]);
    await waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  });

  test('clicking in the open menu keeps the box open until an action is picked, and clicking away still closes it', async () => {
    const editor = editorWithSelection();
    renderAskAi(editor);
    const asked = captureAskAiRequests();
    await openBox();

    await userEvent.click(screen.getByRole('button', { name: 'More send options' }));
    const menu = await screen.findByRole('menu', { name: 'Send options' });
    fireEvent.pointerDown(menu);
    expect(screen.getByTestId('ask-ai-box')).toBeTruthy();
    expect(paintsOnTop(menu)).toBe(true);

    fireEvent.pointerDown(document.body);
    asked.stop();

    expect(asked.requests).toEqual([]);
    expect(screen.queryByTestId('ask-ai-box')).toBeNull();
  });
});

describe('Ask AI in a file opened on its own', () => {
  afterEach(() => {
    for (const editor of editors.splice(0)) {
      editor.view.dom.parentElement?.remove();
      editor.destroy();
    }
    switchBrainScope({ brainPath: null });
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
  });

  test('a selection offers no Ask AI action, even before the file’s server answers', async () => {
    setBrainRuntime(true);
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        windowKind: 'lone-file',
        config: { mcpLauncher: 'cloud' },
        agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
      },
    });
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:4311',
        documentName: DOC,
        fileName: 'setup.md',
        path: '/Users/me/guides/setup.md',
      },
      await loneFileDigest('/Users/me/guides/setup.md'),
    );

    renderAskAi(editorWithSelection());

    expect(screen.queryByRole('button', { name: 'Ask AI' })).toBeNull();
    expect(requestAskAiBox()).toBe(false);
  });
});
