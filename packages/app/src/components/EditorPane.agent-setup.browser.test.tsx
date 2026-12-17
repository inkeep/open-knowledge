import { searchKeymap } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, within } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { InlineTextEdit } from '@/editor/components/InlineTextEdit';
import { publishSelectionContext } from '@/editor/selection-context';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import { __resetPaneVisibilityStoreForTests } from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { HeaderPaneButtons } from './HeaderPaneButtons';
import { requestAskAiAboutSelection } from './handoff/ask-ai-selection-events';
import { subscribeToActiveTerminalInput } from './handoff/terminal-input-events';

const provider = { document: new Y.Doc(), on: () => {}, off: () => {} };
let readOnlyDocument: { documentPath: string } | undefined;

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => null };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  const context = () => ({
    activePath: 'notes',
    collabUrl: 'ws://test',
    activeProvider: provider,
    readOnlyDocument,
  });
  return { ...actual, useDocumentContext: context, useOptionalDocumentContext: context };
});
vi.doMock('./EditorArea', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorArea')>();
  return {
    ...actual,
    EditorArea: ({
      ref,
      editorVisible,
      agentsVisible,
      agentsFocusRevealNonce,
    }: {
      ref?: { current: unknown };
      editorVisible?: boolean;
      agentsVisible?: boolean;
      agentsFocusRevealNonce?: number;
    }) => {
      if (ref)
        ref.current = {
          panesOnScreen: () => ({
            editor: editorVisible,
            agents: agentsVisible,
            terminal: false,
          }),
        };
      return (
        <>
          <output aria-label="Editor area">{editorVisible ? 'shown' : 'hidden'}</output>
          <output aria-label="Agents pane">{agentsVisible ? 'shown' : 'hidden'}</output>
          <output aria-label="Focus requests">{agentsFocusRevealNonce}</output>
        </>
      );
    },
  };
});
vi.doMock('./AgentsPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./AgentsPanel')>();
  return {
    ...actual,
    LazyAgentThreadClientBinder: () => <output aria-label="Chat connection" />,
    LazySessionsHost: ({ surface }: { surface: string }) => (
      <output aria-label={`Sessions in ${surface}`} />
    ),
  };
});

const { EditorPane } = await import('./EditorPane');

function markPageAsCloudWeb(): void {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.prepend(meta);
  onTestFinished(() => meta.remove());
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

function showCloudBrain(): void {
  act(() =>
    enterBrain({
      brain: {
        host: 'cloud',
        account: {
          server: issued(parseCloudServer('https://app.openknowledge.com')),
          accountId: 'usr_1',
        },
        workspaceId: 'wsp_9z8y',
        brainId: issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
      },
      name: 'Handbook',
    }),
  );
}

function openInDesktopApp(): void {
  (window as { okDesktop?: unknown }).okDesktop = {
    windowKind: 'main',
    agents: { endpoint: async () => ({ endpoint: null, brainId: null }) },
    config: { ptyAvailable: true, capabilities: { localFs: true } },
    onMenuAction: () => () => {},
    editor: { notifyViewMenuStateChanged: () => {} },
    menu: { dispatch: async () => ({ terminalCapable: false }) },
    cloud: { onFolderState: () => () => {} },
    terminal: {
      getDockState: async () => ({ terminalVisible: false, agentPanelVisible: false }),
      setDockState: () => {},
      cliInstalledMap: async () => ({ claude: true, codex: false, opencode: false, cursor: false }),
    },
  };
}

async function renderBrain(beside?: ReactNode): Promise<void> {
  showCloudBrain();
  renderWithI18n(
    <TooltipProvider>
      <HeaderPaneButtons />
      <EditorPane />
      {beside}
    </TooltipProvider>,
  );
  await act(async () => {});
}

function componentTitleField(): ReactNode {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({ element: host, extensions: [StarterKit] });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  return (
    <InlineTextEdit editor={editor} value="Note" ariaLabel="Callout title" onCommit={() => {}} />
  );
}

function headerButtons(): (string | null)[] {
  const group = screen.queryByRole('group', { name: 'Panels' });
  if (group === null) return [];
  return within(group)
    .getAllByRole('button')
    .map((button) => button.getAttribute('aria-label'));
}

const editorArea = () => screen.getByRole('status', { name: 'Editor area' }).textContent;
const agentsPane = () => screen.getByRole('status', { name: 'Agents pane' }).textContent;
const chatParts = () => screen.queryAllByRole('status', { name: /^(Chat connection|Sessions in)/ });

const PRESS_SHIFT_MOD_L = '{Shift>}{ControlOrMeta>}L{/ControlOrMeta}{/Shift}';
const PRESS_ALTGR_SHIFT_L_ON_WINDOWS = '{Control>}{Alt>}{Shift>}[KeyL]{/Shift}{/Alt}{/Control}';
const PRESS_MOD_L = '{Control>}l{/Control}{Meta>}l{/Meta}';

function recordCancelledL(): boolean[] {
  const cancelled: boolean[] = [];
  function record(event: KeyboardEvent) {
    if (event.code === 'KeyL') cancelled.push(event.defaultPrevented);
  }
  window.addEventListener('keydown', record, { capture: true });
  onTestFinished(() => window.removeEventListener('keydown', record, { capture: true }));
  return cancelled;
}

function recordModL(): boolean[] {
  const cancelled: boolean[] = [];
  const record = (event: KeyboardEvent) => {
    if (event.key === 'l') cancelled.push(event.defaultPrevented);
  };
  window.addEventListener('keydown', record);
  onTestFinished(() => window.removeEventListener('keydown', record));
  return cancelled;
}

function focusSourceEditor(doc: string): EditorView {
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: 0, head: 3 },
      extensions: [EditorState.allowMultipleSelections.of(true), keymap.of([...searchKeymap])],
    }),
  });
  onTestFinished(() => {
    view.destroy();
    parent.remove();
  });
  view.focus();
  return view;
}

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
});

afterEach(async () => {
  cleanup();
  await act(async () => {});
  readOnlyDocument = undefined;
  publishSelectionContext('notes', 'wysiwyg', null);
  __resetLocalMenuActionBusForTests();
  __resetPaneVisibilityStoreForTests();
  delete (window as { okDesktop?: unknown }).okDesktop;
  act(() => switchBrainScope({ brainPath: null }));
  localStorage.clear();
  sessionStorage.clear();
});

describe('a Cloud brain in a browser', () => {
  beforeEach(markPageAsCloudWeb);

  test('offers the Agents toggle alone, which opens and closes the pane with no chat behind it', async () => {
    await renderBrain();
    expect(headerButtons()).toEqual(['Agents']);
    const toggle = screen.getByRole('button', { name: 'Agents', pressed: false });

    await userEvent.click(toggle);
    expect(agentsPane()).toBe('shown');
    await expect.element(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(chatParts()).toEqual([]);

    await userEvent.click(toggle);
    expect(agentsPane()).toBe('hidden');
    expect(document.activeElement).toBe(toggle);
  });

  test('Shift+Mod+L toggles the pane and leaves selected text alone, and Mod+L stays with the browser', async () => {
    const sent = vi.fn();
    onTestFinished(subscribeToActiveTerminalInput(sent));
    await renderBrain();
    publishSelectionContext('notes', 'wysiwyg', {
      surface: 'wysiwyg',
      documentPath: 'notes',
      markdown: 'a selected passage',
      charLen: 18,
      lineCount: 1,
    });

    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(agentsPane()).toBe('shown');
    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(agentsPane()).toBe('hidden');

    const modLCancelled = recordModL();
    await userEvent.keyboard(PRESS_MOD_L);
    expect(agentsPane()).toBe('hidden');
    expect(modLCancelled).toEqual([false, false]);
    act(() =>
      requestAskAiAboutSelection({
        snapshot: {
          surface: 'wysiwyg',
          documentPath: 'notes',
          markdown: 'a selected passage',
          charLen: 18,
          lineCount: 1,
        },
      }),
    );
    expect(sent).not.toHaveBeenCalled();
  });

  test('Shift+Mod+L in a code editor toggles the pane only when the editor has no use for it', async () => {
    await renderBrain();
    const source = focusSourceEditor('cat dog cat');

    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(source.state.selection.ranges.map(({ from, to }) => [from, to])).toEqual([
      [0, 3],
      [8, 11],
    ]);
    expect(agentsPane()).toBe('hidden');

    source.dispatch({ selection: { anchor: 0 } });
    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(agentsPane()).toBe('shown');
  });

  test('AltGr+Shift+L, which types Ł on a Polish Windows keyboard, is left to the text field', async () => {
    await renderBrain(componentTitleField());
    await userEvent.click(screen.getByRole('textbox', { name: 'Callout title' }));
    const cancelled = recordCancelledL();

    await userEvent.keyboard(PRESS_ALTGR_SHIFT_L_ON_WINDOWS);
    expect(cancelled).toEqual([false]);
    expect(agentsPane()).toBe('hidden');

    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(cancelled).toEqual([false, true]);
    expect(agentsPane()).toBe('shown');
  });

  test('Shift+Mod+L toggles the pane from a component title field that keeps its keys from the document', async () => {
    await renderBrain(componentTitleField());
    const title = screen.getByRole('textbox', { name: 'Callout title' });
    await userEvent.click(title);
    expect(document.activeElement).toBe(title);

    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(agentsPane()).toBe('shown');
  });

  test('a narrow window left on Agents opens the brain on its editor when it returns', async () => {
    await page.viewport(600, 800);
    await renderBrain();
    await userEvent.click(screen.getByRole('button', { name: 'Agents' }));
    expect(editorArea()).toBe('hidden');
    cleanup();

    await renderBrain();
    expect(editorArea()).toBe('shown');
    expect(agentsPane()).toBe('hidden');
  });

  test('a browser that hid its editor before opens with the editor shown', async () => {
    localStorage.setItem('ok-editor-visible-v1', 'false');
    await renderBrain();
    expect(editorArea()).toBe('shown');
  });

  test('opening the pane from the top bar or the keyboard asks for focus inside it', async () => {
    const focusRequests = () => screen.getByRole('status', { name: 'Focus requests' }).textContent;
    await renderBrain();
    expect(focusRequests()).toBe('0');

    await userEvent.click(screen.getByRole('button', { name: 'Agents' }));
    expect(focusRequests()).toBe('1');
    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(focusRequests()).toBe('1');
    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(focusRequests()).toBe('2');
  });

  test('in a narrow window switches between the editor and the pane', async () => {
    await page.viewport(600, 800);
    await renderBrain();
    expect(headerButtons()).toEqual(['Editor', 'Agents']);

    await userEvent.click(screen.getByRole('button', { name: 'Agents' }));
    expect(agentsPane()).toBe('shown');
    expect(screen.getByRole('status', { name: 'Editor area' }).textContent).toBe('hidden');

    await userEvent.click(screen.getByRole('button', { name: 'Editor' }));
    expect(agentsPane()).toBe('hidden');
    expect(screen.getByRole('status', { name: 'Editor area' }).textContent).toBe('shown');
  });

  test('offers no Agents toggle or shortcut on a page shared read-only', async () => {
    readOnlyDocument = { documentPath: 'notes' };
    await renderBrain();
    expect(headerButtons()).toEqual([]);

    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    expect(agentsPane()).toBe('hidden');
  });
});

test('a Cloud brain in the desktop app keeps its chats', async () => {
  openInDesktopApp();
  await renderBrain();

  expect(headerButtons()).toEqual(['Agents']);
  await userEvent.click(screen.getByRole('button', { name: 'Agents' }));
  expect(agentsPane()).toBe('shown');
  await expect
    .element(page.getByRole('status', { name: 'Sessions in agents-panel' }))
    .toBeInTheDocument();
  await expect.element(page.getByRole('status', { name: 'Chat connection' })).toBeInTheDocument();
});
