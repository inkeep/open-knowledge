import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ReadOnlyDocument } from '@/editor/read-only-document';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { dockTerminalPlacement } from '@/lib/dock-arrangement-store';
import { type DockNode, moveDockPane } from '@/lib/dock-tree';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { __resetServerCapabilitiesStoreForTests } from '@/lib/server-capabilities-store';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { setViewMenuState } from '@/lib/view-menu-state-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/use-collab-url', async (original) => ({
  ...(await original<typeof import('@/lib/use-collab-url')>()),
  useCollabUrl: () => ({ collabUrl: null }),
}));
let workspaceKnown = true;
let readOnlyDocument: ReadOnlyDocument | undefined;
let mountAgentBinder = false;
vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => (workspaceKnown ? { contentDir: '/tmp/project', pathSeparator: '/' } : null),
  };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();

  const context = () => ({
    activePath: 'docs/notes',
    readOnlyDocument,
    collabUrl: 'ws://test',
    activeProvider: null,
  });
  return {
    ...actual,
    useDocumentContext: context,
    useOptionalDocumentContext: context,
  };
});
vi.doMock('./EditorHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorHeader')>();
  return {
    ...actual,
    EditorHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  };
});
let changeDrawnDockTree: ((update: (tree: DockNode) => DockNode) => void) | undefined;
vi.doMock('./EditorArea', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorArea')>();
  return {
    ...actual,
    EditorArea: ({
      dockTree,
      onDockTreeChange,
      editorVisible,
    }: {
      dockTree: DockNode;
      onDockTreeChange: (update: (tree: DockNode) => DockNode) => void;
      editorVisible?: boolean;
    }) => {
      changeDrawnDockTree = onDockTreeChange;
      return (
        <div
          data-testid="editor-area"
          data-terminal-placement={dockTerminalPlacement(dockTree)}
          data-editor-visible={String(editorVisible)}
        />
      );
    },
  };
});
vi.doMock('./acp/AgentThreadClientBinder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./acp/AgentThreadClientBinder')>();
  return {
    ...actual,
    AgentThreadClientBinder: () => (mountAgentBinder ? <actual.AgentThreadClientBinder /> : null),
  };
});
vi.doMock('./SessionsHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SessionsHost')>();
  return {
    ...actual,
    SessionsHost: ({ surface }: { surface: string }) => (
      <div data-testid={surface === 'agents-panel' ? 'agents-panel' : 'terminal-dock'} />
    ),
  };
});

const { EditorPane } = await import('./EditorPane');
await import('./acp/AgentThreadClientBinder');
await import('./SessionsHost');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const CLOUD_SERVER = issued(parseCloudServer('https://cloud.test'));
const BRAIN_A = '00000000-0000-4000-8000-00000000000a';
const BRAIN_B = '00000000-0000-4000-8000-00000000000b';

function showCloudBrain(brainId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Notes',
  });
}

function desktopBridge(windowKind: 'main' | 'lone-file' | 'note', mcpLauncher = 'standard') {
  const viewMenuPushes: Array<Record<string, unknown>> = [];
  const bridge = {
    windowKind,
    config: { ptyAvailable: true, mcpLauncher },
    onMenuAction: () => () => {},
    editor: {
      notifyViewMenuStateChanged(state: Record<string, unknown>) {
        viewMenuPushes.push(state);
      },
    },
    terminal: {
      getDockState: async () => ({ terminalVisible: false, agentPanelVisible: false }),
      setDockState() {},
      cliInstalledMap: async () => ({ claude: true, codex: false, opencode: false, cursor: false }),
    },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    cloud: { onFolderState: () => () => {} },
    menu: { dispatch: async () => ({ terminalCapable: true }) },
  };
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: bridge });
  return { viewMenuPushes };
}

async function renderPane(singleFile = false): Promise<void> {
  const pane = <EditorPane />;
  renderWithI18n(
    <TooltipProvider>
      {singleFile ? <SingleFileModeProvider>{pane}</SingleFileModeProvider> : pane}
    </TooltipProvider>,
  );
  await act(async () => {});
}

const drawnPlacement = () =>
  screen.getByTestId('editor-area').getAttribute('data-terminal-placement');

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
  switchBrainScope({ brainPath: null });
  setBrainRuntime(false);
  __resetServerCapabilitiesStoreForTests();
  __resetPaneVisibilityStoreForTests();
  __resetLocalMenuActionBusForTests();
  localStorage.clear();
  workspaceKnown = true;
  changeDrawnDockTree = undefined;
});

describe('EditorPane session-panel wiring', () => {
  test('the last bound agent connection survives opening a read-only document', async () => {
    const { windowReportTaken } = await import('@/lib/acp/agent-host');
    mountAgentBinder = true;
    onTestFinished(() => {
      mountAgentBinder = false;
      readOnlyDocument = undefined;
    });
    setBrainRuntime(true);
    desktopBridge('main', 'cloud');
    const endpoint = vi.fn(async () => ({
      brainId: BRAIN_A,
      endpoint: {
        threadUrl: 'ws://test.invalid/agents',
        apiBase: 'http://test.invalid',
        token: 'fixture',
      },
    }));
    Object.assign(window.okDesktop ?? {}, { agents: { endpoint } });
    const sockets: { closed: boolean }[] = [];
    vi.stubGlobal(
      'WebSocket',
      class {
        closed = false;
        constructor() {
          sockets.push(this);
        }
        close() {
          this.closed = true;
        }
      },
    );
    onTestFinished(() => vi.unstubAllGlobals());
    showCloudBrain(BRAIN_A);
    const client = getAgentThreadClient();
    onTestFinished(() => client.setUrl(null));
    await import('./acp/AgentThreadClientBinder');
    await renderPane();
    await expect.poll(() => client.getThreadScope()).toBe('ws://test.invalid/agents');
    const socket = sockets.at(-1) ?? expect.unreachable();
    expect(socket.closed).toBe(false);
    cleanup();
    switchBrainScope({ brainPath: '/team/elsewhere' });
    showCloudBrain(BRAIN_B);
    readOnlyDocument = {
      documentPath: 'docs/notes',
      docExt: '.md',
      collaborationUrl: 'ws://test',
      principal: brainPrincipalFor('viewer'),
      onDisconnected: () => {},
      onRenameRedirect: () => {},
      onRejected: () => {},
    };
    const calls = endpoint.mock.calls.length;
    await renderPane();
    await act(async () => windowReportTaken());
    expect(screen.getByTestId('editor-area')).toBeTruthy();
    expect(screen.queryByTestId('agents-panel')).toBeNull();
    expect(endpoint).toHaveBeenCalledTimes(calls);
    expect(socket.closed).toBe(false);
    expect(client.getThreadScope()).toBe('ws://test.invalid/agents');
  });
  test('the Stable app shows the agents panel for a Cloud brain', async () => {
    setBrainRuntime(true);
    desktopBridge('main', 'standard');
    showCloudBrain(BRAIN_A);
    await renderPane();
    expect(await screen.findByTestId('terminal-dock')).toBeTruthy();
    expect(screen.getByTestId('agents-panel')).toBeTruthy();
  });
});

describe('EditorPane pane visibility for the header', () => {
  test('a note window reports neither pane', async () => {
    desktopBridge('note');
    await renderPane();

    expect(screen.getByTestId('editor-area')).toBeTruthy();
    expect(paneVisibilityStore.getSnapshot()).toEqual({
      editor: null,
      agents: null,
      terminal: null,
    });
  });

  test('a note window ignores header requests', async () => {
    const desk = desktopBridge('note');
    await renderPane();
    expect(desk.viewMenuPushes).toContainEqual({
      agentPanelVisible: false,
      wideIntent: { agentPanelVisible: false },
    });

    act(() => paneVisibilityStore.request('agents', true));
    act(() => paneVisibilityStore.request('terminal', true));

    expect(desk.viewMenuPushes).not.toContainEqual({
      agentPanelVisible: true,
      wideIntent: { agentPanelVisible: true },
    });
    expect(desk.viewMenuPushes).not.toContainEqual({
      terminalVisible: true,
      wideIntent: { terminalVisible: true },
    });
  });

  test('a narrow Cloud brain window that loses Terminal stays on its editor when Terminal returns', async () => {
    await page.viewport(600, 800);
    setBrainRuntime(true);
    desktopBridge('main', 'standard');
    showCloudBrain(BRAIN_A);
    onTestFinished(() => setViewMenuState({ terminalCapable: undefined }));
    await renderPane();
    const editorShown = () => screen.getByTestId('editor-area').getAttribute('data-editor-visible');
    act(() => paneVisibilityStore.request('terminal', true, 'user'));
    expect(editorShown()).toBe('false');

    act(() => setViewMenuState({ terminalCapable: false }));
    expect(paneVisibilityStore.getSnapshot().terminal).toBeNull();
    expect(editorShown()).toBe('true');

    act(() => setViewMenuState({ terminalCapable: true }));
    expect(paneVisibilityStore.getSnapshot().terminal).toEqual({ open: false, onScreen: false });
    expect(editorShown()).toBe('true');
  });

  test('a Cloud brain window that loses Terminal while wide narrows to the Agents it last used', async () => {
    await page.viewport(600, 800);
    setBrainRuntime(true);
    desktopBridge('main', 'standard');
    showCloudBrain(BRAIN_A);
    onTestFinished(() => setViewMenuState({ terminalCapable: undefined }));
    await renderPane();
    act(() => paneVisibilityStore.request('terminal', true, 'user'));
    expect(paneVisibilityStore.getSnapshot().terminal).toEqual({ open: true, onScreen: false });

    await page.viewport(1280, 800);
    await expect.poll(() => paneVisibilityStore.isExclusive()).toBe(false);
    act(() => paneVisibilityStore.request('agents', true, 'user'));
    act(() => setViewMenuState({ terminalCapable: false }));
    expect(paneVisibilityStore.getSnapshot().terminal).toBeNull();

    await page.viewport(600, 800);
    await expect
      .poll(() => paneVisibilityStore.getSnapshot())
      .toMatchObject({ editor: { open: false }, agents: { open: true } });
    expect(screen.getByTestId('editor-area').getAttribute('data-editor-visible')).toBe('false');
  });

  test('a narrow lone-file window switches to Terminal and back to its editor', async () => {
    await page.viewport(600, 800);
    desktopBridge('lone-file');
    await renderPane(true);

    act(() => paneVisibilityStore.request('terminal', true, 'user'));
    expect(screen.getByTestId('editor-area').getAttribute('data-editor-visible')).toBe('false');
    expect(paneVisibilityStore.getSnapshot().editor).toEqual({ open: false, onScreen: false });

    act(() => paneVisibilityStore.request('editor', true, 'user'));
    expect(screen.getByTestId('editor-area').getAttribute('data-editor-visible')).toBe('true');
  });
});

describe('EditorPane keeps each brain its own dock arrangement', () => {
  const moveTerminalRight = (tree: DockNode) => moveDockPane(tree, 'terminal', 'editor', 'end');

  test('a layout change in one Cloud brain window leaves another Cloud brain window its own layout', async () => {
    workspaceKnown = false;
    desktopBridge('main');
    showCloudBrain(BRAIN_A);
    await renderPane();
    expect(drawnPlacement()).toBe('bottom');
    act(() => changeDrawnDockTree?.(moveTerminalRight));
    expect(drawnPlacement()).toBe('right');
    cleanup();

    showCloudBrain(BRAIN_B);
    await renderPane();
    expect(drawnPlacement()).toBe('bottom');
    cleanup();

    showCloudBrain(BRAIN_A);
    await renderPane();
    expect(drawnPlacement()).toBe('right');
  });
});
