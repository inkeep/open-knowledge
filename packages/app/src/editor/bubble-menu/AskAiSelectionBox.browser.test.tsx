import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
  fetchPages: async () => [
    { docName: 'notes/plan', title: 'Plan', path: 'notes/plan.md', kind: 'page' },
  ],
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

function renderAskAi(editor: Editor) {
  return renderWithI18n(
    <TooltipProvider>
      <AskAiBubbleButton />
      <AskAiSelectionBox editor={editor} docName={DOC} active />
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

  test('choosing a person and a file puts their chips in the box, and Enter stages one card whose note carries them, writing nothing to comments', async () => {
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
      },
    ]);
    expect(memberListReads(endpoint)).toContain(`/v1/brains/${BRAIN_ID}/members`);
    expect(directory.writes).toEqual([]);
  });

  test('Enter while the picker is open picks the highlighted person, and only the next Enter adds to the chat', async () => {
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

  test('Report a bug opened from the desktop menu paints above the box, which is on top again once it closes', async () => {
    const editor = editorWithSelection();
    renderWithI18n(
      <TooltipProvider>
        <AskAiBubbleButton />
        <AskAiSelectionBox editor={editor} docName={DOC} active />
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
