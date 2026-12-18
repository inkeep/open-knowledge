import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { act, cleanup, screen } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import {
  type ComponentProps,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page } from 'vitest/browser';
import * as Y from 'yjs';
import { BrainScopeBoundary } from '@/cloud-web/BrainScopeBoundary';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { collectImageParts } from '@/editor/composer-drop.test-helper';
import { dispatchTagClickEvent } from '@/editor/extensions/tag-click-plugin';
import { subscribePreviewTabPromotion } from '@/editor/preview-tab-promotion';
import { publishSelectionContext } from '@/editor/selection-context';
import {
  clearPendingSourceNavigationsForTest,
  clearPendingWysiwygNavigationsForTest,
  peekPendingSourceNavigation,
} from '@/editor/source-editor-navigation';
import { VIEW_IN_SOURCE_EVENT, type ViewInSourceDetail } from '@/editor/view-in-source-event';
import { resolveLauncherSelection } from '@/lib/acp/launcher-selection';
import {
  getDefaultRegisteredAgent,
  getRegisteredAgentOptions,
  pickEffectiveDefaultAgent,
  reloadRegisteredAgentsFromStorage,
  setDetectedRegisteredAgentSuggestions,
} from '@/lib/acp/registered-agents';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { dockTerminalPlacement } from '@/lib/dock-arrangement-store';
import { requestDockPaneMove } from '@/lib/dock-move-requests';
import { type DockNode, isDockLeaf, moveDockPane } from '@/lib/dock-tree';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { recordTerminalOpened } from '@/lib/terminal-telemetry';
import {
  IN_APP_THREAD_ID,
  loadStickyAgent,
  saveStickyAgent,
  terminalCliId,
} from '@/lib/unified-agent-store';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import type { EditorArea, SessionPlacements } from './EditorArea';
import { requestAskAiAboutSelection } from './handoff/ask-ai-selection-events';
import { subscribeToPreferredSessionRequests } from './handoff/preferred-session-events';
import {
  type ActiveTerminalInputDetail,
  subscribeToActiveTerminalInput,
} from './handoff/terminal-input-events';
import { requestAgentThreadLaunch } from './handoff/thread-launch-events';
import type { SessionsHost } from './SessionsHost';

const TEST_DOC = 'docs/notes';

function seedSelection(markdown: string): void {
  for (const surface of ['wysiwyg', 'source'] as const) {
    publishSelectionContext(TEST_DOC, surface, {
      surface,
      documentPath: TEST_DOC,
      markdown,
      charLen: markdown.length,
      lineCount: 1,
    });
  }
}
function clearSelection(): void {
  publishSelectionContext(TEST_DOC, 'wysiwyg', null);
  publishSelectionContext(TEST_DOC, 'source', null);
}

const jumpMd = new MarkdownManager({ extensions: sharedExtensions });

function testDocument() {
  const doc = new Y.Doc();
  onTestFinished(() => doc.destroy());
  return doc;
}

function makeJumpEditor(markdown: string): Editor {
  const { body } = stripFrontmatter(markdown);
  const element = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => element.remove());
  const editor = new Editor({ element, extensions: sharedExtensions, content: jumpMd.parse(body) });
  onTestFinished(() => editor.destroy());
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  expect(editor.state.selection.$from.parent.textContent).toBe('target paragraph');
  return editor;
}

type CapturedInput = {
  text: string;
  newTab: boolean;
  submit: boolean;
  target: 'agents' | undefined;
};

function captureActiveTerminalInput(): {
  texts: string[];
  details: CapturedInput[];
  stop: () => void;
} {
  const texts: string[] = [];
  const details: CapturedInput[] = [];
  const stop = subscribeToActiveTerminalInput((detail) => {
    texts.push(detail.text);
    details.push({
      text: detail.text,
      newTab: detail.newTab,
      submit: detail.submit,
      target: detail.target,
    });
  });
  onTestFinished(stop);
  return { texts, details, stop };
}

function capturePreferredSessionRequests(): { readonly count: number; stop: () => void } {
  const state = { count: 0, stop: () => {} };
  const unsubscribe = subscribeToPreferredSessionRequests(() => {
    state.count += 1;
  });
  onTestFinished(unsubscribe);
  state.stop = unsubscribe;
  return state;
}

function trackPreferredStop(stop: () => void): () => void {
  onTestFinished(stop);
  return stop;
}

function currentPreferredKind() {
  return resolveLauncherSelection({
    sticky: loadStickyAgent(),
    effectiveThreadAgent: pickEffectiveDefaultAgent(
      getRegisteredAgentOptions(),
      getDefaultRegisteredAgent(),
    ),
    enabledClis: ['claude'],
    enabledDesktopTargets: [],
    installedClis: { claude: true },
    terminalAvailable: true,
    threadsAvailable: true,
    desktopSelectable: false,
    preferBareTerminal: false,
    bareTerminalFallback: true,
  }).kind;
}

function shiftJKeydownInit(): KeyboardEventInit {
  const init: KeyboardEventInit = { key: 'j', shiftKey: true, cancelable: true, bubbles: true };
  if (isMacOS()) init.metaKey = true;
  else init.ctrlKey = true;
  return init;
}

withAppStylesheet();
vi.mock(import('@/lib/terminal-telemetry'), { spy: true });

let workspaceContentDir: string | null = '/tmp/project';
let workspaceKnown = true;
vi.doMock('@/lib/use-brain', () => ({
  useBrain: () => (workspaceKnown ? { contentDir: workspaceContentDir, pathSeparator: '/' } : null),
}));

let activeProvider: { document: Y.Doc; on: () => void; off: () => void } | null = null;
vi.doMock('@/editor/DocumentContext', () => {
  const context = () => ({
    activePath: TEST_DOC,
    collabUrl: 'ws://localhost:1/collab',
    activeProvider,
  });
  return { useDocumentContext: context, useOptionalDocumentContext: context };
});

let reportedPlacements: SessionPlacements | null = null;

let drawnDockTrees: DockNode[] = [];
let changeDrawnDockTree: ((update: (tree: DockNode) => DockNode) => void) | undefined;

vi.doMock('./EditorArea', () => ({
  EditorArea: ({
    ref,
    onPaneExtentChange,
    renderWorkspaceHeader,
    editorMode,
    dockTree,
    onDockTreeChange,
    editorVisible,
    agentsVisible,
    onSessionPlacements,
  }: ComponentProps<typeof EditorArea>) => {
    const agents = useRef<HTMLDivElement>(null);
    useImperativeHandle(ref, () => ({
      panesOnScreen: () => ({
        editor: true,
        terminal: true,
        agents: agents.current !== null && agents.current.getBoundingClientRect().width > 0,
      }),
    }));
    useEffect(() => {
      if (reportedPlacements !== null) onSessionPlacements?.(reportedPlacements);
    }, [onSessionPlacements]);
    useEffect(() => {
      const observer = new ResizeObserver(() => onPaneExtentChange?.());
      if (agents.current) observer.observe(agents.current);
      return () => observer.disconnect();
    }, [onPaneExtentChange]);
    useLayoutEffect(() => {
      drawnDockTrees.push(dockTree);
      changeDrawnDockTree = onDockTreeChange;
    }, [dockTree, onDockTreeChange]);
    return (
      <div
        data-testid="editor-area"
        data-mode={editorMode}
        data-terminal-placement={dockTerminalPlacement(dockTree)}
        data-editor-visible={String(editorVisible)}
        data-agents-visible={String(agentsVisible)}
      >
        {renderWorkspaceHeader?.(<div data-testid="workspace-tabs" />, {
          leading: null,
          trailing: null,
          sidebarSwap: false,
        })}
        <div ref={agents} data-testid="agents-extent" style={{ width: 200, height: 100 }} />
      </div>
    );
  },
}));
vi.doMock('./acp/AgentThreadClientBinder', () => ({
  AgentThreadClientBinder: () => null,
}));
let preferredHostReady: (() => void) | undefined;
let agentsHostVisibleChange: ((visible: boolean) => void) | undefined;
let terminalHostReady: (() => void) | undefined;
let terminalHostVisibleChange: ((visible: boolean) => void) | undefined;
vi.doMock('./SessionsHost', () => ({
  SessionsHost: ({
    surface,
    bridge,
    terminalCapable,
    terminalPlacement,
    onTerminalPlacementChange,
    visible,
    onVisibleChange,
    launch,
    chatLaunches,
    onPreferredSessionHostReady,
    selectedShortcut,
  }: ComponentProps<typeof SessionsHost>) => {
    const threadLaunch = useSyncExternalStore(
      chatLaunches?.subscribe ?? (() => () => {}),
      chatLaunches?.waiting ?? (() => null),
    );
    useEffect(
      () =>
        selectedShortcut?.subscribe(
          surface === 'agents-panel' ? 'agents' : 'terminal',
          () => false,
        ),
      [selectedShortcut, surface],
    );
    useLayoutEffect(() => {
      if (surface === 'agents-panel') {
        preferredHostReady = onPreferredSessionHostReady;
        agentsHostVisibleChange = onVisibleChange;
      } else {
        terminalHostReady = onPreferredSessionHostReady;
        terminalHostVisibleChange = onVisibleChange;
      }
    }, [surface, onPreferredSessionHostReady, onVisibleChange]);
    return (
      <div
        data-testid={surface === 'agents-panel' ? 'agents-panel' : 'terminal-dock'}
        data-has-bridge={String(bridge != null)}
        data-terminal-capable={String(terminalCapable === true)}
        data-terminal-placement={terminalPlacement}
        data-visible={String(visible)}
        data-launch-nonce={launch ? String(launch.nonce) : 'none'}
        data-launch-stage={launch?.stagePaste ?? 'none'}
        data-launch-cli={launch?.cli ?? 'none'}
        data-launch-command={launch?.command ? JSON.stringify(launch.command) : 'none'}
        data-launch-label={launch?.command ? launch.label : 'none'}
        data-launch-sign-in={launch?.signInThreadId ?? 'none'}
        data-thread-launch-nonce={threadLaunch ? String(threadLaunch.nonce) : 'none'}
        data-thread-launch-agent={threadLaunch?.agent?.id ?? 'none'}
        data-thread-launch-prompt={threadLaunch?.prompt ?? 'none'}
        data-thread-launch-document={threadLaunch?.documentPath ?? 'none'}
        data-thread-launch-title={threadLaunch?.titleHint ?? 'none'}
        data-thread-launch-image-parts={String(collectImageParts(threadLaunch).length)}
      >
        {surface === 'agents-panel' ? (
          <button type="button" onClick={() => onVisibleChange?.(true)}>
            mock SessionsHost requests reveal
          </button>
        ) : null}
        {surface === 'agents-panel' ? (
          <button
            type="button"
            onClick={() => threadLaunch?.onSettled?.(false, 'Message too large')}
          >
            Refuse mock thread launch
          </button>
        ) : (
          <>
            <button type="button" onClick={() => onTerminalPlacementChange?.('right')}>
              Move mock Terminal right
            </button>
            <button type="button" onClick={() => onTerminalPlacementChange?.('bottom')}>
              Move mock Terminal bottom
            </button>
          </>
        )}
      </div>
    );
  },
}));

vi.doMock('@/lib/link-graph-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/link-graph-client')>()),
  listTaggedDocuments: async () => ({ items: [] }),
}));

const { EditorPane } = await import('./EditorPane');
const { LazySessionsHost, LazyAgentThreadClientBinder } = await import('./AgentsPanel');
beforeAll(async () => {
  await page.viewport(1280, 800);
  await Promise.all([LazySessionsHost.preload(), LazyAgentThreadClientBinder.preload()]);
});

async function renderEditorPane() {
  const view = render(<EditorPane />);
  await act(async () => {});
  return view;
}

type DockStateResult = {
  terminalVisible: boolean;
  agentPanelVisible: boolean;
  editorVisible?: boolean;
  placement?: 'bottom' | 'right';
  rightWidth?: number;
};
function makeOkDesktopStub(
  getDockState: () => Promise<DockStateResult> = async () => ({
    terminalVisible: false,
    agentPanelVisible: false,
  }),
  ptyAvailable = true,
) {
  const menuHandlers: Array<(action: string) => void> = [];
  const viewMenuPushes: Array<{
    editorVisible?: boolean;
    terminalVisible?: boolean;
    agentPanelVisible?: boolean;
    canViewInSource?: boolean;
  }> = [];
  const dockStateUpdates: unknown[] = [];
  return {
    viewMenuPushes,
    dockStateUpdates,
    dispatchMenuAction(action: string) {
      for (const cb of menuHandlers) cb(action);
    },
    stub: {
      config: { ptyAvailable, capabilities: { localFs: true } },
      onMenuAction(cb: (action: string) => void) {
        menuHandlers.push(cb);
        return () => {
          const index = menuHandlers.indexOf(cb);
          if (index >= 0) menuHandlers.splice(index, 1);
        };
      },
      editor: {
        notifyViewMenuStateChanged(state: {
          editorVisible?: boolean;
          terminalVisible?: boolean;
          agentPanelVisible?: boolean;
          canViewInSource?: boolean;
        }) {
          viewMenuPushes.push(state);
        },
      },
      terminal: {
        getDockState,
        setDockState(state: unknown) {
          dockStateUpdates.push(state);
        },
        cliInstalledMap: async () => ({
          claude: true,
          codex: false,
          opencode: false,
          cursor: false,
        }),
      },
    },
  };
}

afterEach(() => {
  cleanup();
  __resetLocalMenuActionBusForTests();
  __resetPaneVisibilityStoreForTests();
  setBrainRuntime(false);
  setBrowserBrainId(null);
  __resetServerCapabilitiesStoreForTests();
  localStorage.clear();
  delete window.__OK_EDITOR_MODE__;
  reloadRegisteredAgentsFromStorage();
  setDetectedRegisteredAgentSuggestions([]);
  Reflect.deleteProperty(window, 'okDesktop');
  vi.mocked(recordTerminalOpened).mockClear();
  clearSelection();
  activeProvider = null;
  clearPendingSourceNavigationsForTest();
  clearPendingWysiwygNavigationsForTest();
  preferredHostReady = undefined;
  agentsHostVisibleChange = undefined;
  terminalHostReady = undefined;
  terminalHostVisibleChange = undefined;
  workspaceContentDir = '/tmp/project';
  workspaceKnown = true;
  reportedPlacements = null;
  drawnDockTrees = [];
  changeDrawnDockTree = undefined;
});

describe('EditorPane session-panel wiring', () => {
  test('a store-backed host that serves the link graph mounts tag browsing', async () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ linkGraph: true });
    await renderEditorPane();
    await act(async () => dispatchTagClickEvent('travel'));
    expect(screen.getByRole('dialog', { name: /Documents tagged.*travel/ })).toBeTruthy();
  });

  test('store-backed without a link graph keeps the editor without agent launchers, session shortcuts, or tag browsing', async () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({
      linkGraph: false,
      agentThreads: false,
      brainCapabilities: { localFs: false },
    });
    const requests = capturePreferredSessionRequests();
    try {
      await renderEditorPane();
      expect(paneVisibilityStore.getSnapshot().agents).toBeNull();
      expect(screen.queryByTestId('agents-panel')).toBeNull();
      await act(async () => dispatchTagClickEvent('travel'));
      expect(screen.queryByRole('dialog', { name: /Documents tagged.*travel/ })).toBeNull();
      const agentShortcut = new KeyboardEvent('keydown', {
        key: 'l',
        ctrlKey: !isMacOS(),
        metaKey: isMacOS(),
        bubbles: true,
        cancelable: true,
      });
      act(() => window.dispatchEvent(agentShortcut));
      expect(agentShortcut.defaultPrevented).toBe(false);
      const shortcut = new KeyboardEvent('keydown', shiftJKeydownInit());
      act(() => window.dispatchEvent(shortcut));
      expect(shortcut.defaultPrevented).toBe(false);
      expect(requests.count).toBe(0);
      act(() => {
        requestAgentThreadLaunch({
          agent: { source: 'registry', id: 'test-agent' },
          prompt: 'Test launch',
          attachments: null,
          documentPath: TEST_DOC,
          titleHint: null,
        });
      });
      expect(screen.getByTestId('editor-area').getAttribute('data-agents-visible')).toBe('false');
      expect(screen.queryByTestId('agents-panel')).toBeNull();
      act(() => {
        setBrainRuntime(false);
        setAdvertisedServerCapabilities({ linkGraph: true });
      });
      await act(async () => {});
      expect(paneVisibilityStore.getSnapshot().agents).not.toBeNull();
      expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');
      await act(async () => dispatchTagClickEvent('travel'));
      expect(screen.getByRole('dialog', { name: /Documents tagged.*travel/ })).toBeTruthy();
    } finally {
      requests.stop();
    }
  });

  test('the Cloud desktop app always shows the agents panel', async () => {
    setBrainRuntime(true);
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = {
      ...desk.stub,
      config: { ...desk.stub.config, mcpLauncher: 'cloud' },
      agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    };
    await renderEditorPane();
    expect(screen.getByTestId('agents-panel')).toBeTruthy();
  });

  test('a store-backed folder whose server runs agents mounts the agents panel', async () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: true });
    await renderEditorPane();
    expect(screen.getByTestId('agents-panel')).toBeTruthy();
    expect(paneVisibilityStore.getSnapshot().agents).not.toBeNull();
  });

  test('a standard server that runs no agents mounts no agents panel', async () => {
    setBrainRuntime(false);
    setAdvertisedServerCapabilities({ agentThreads: false });
    await renderEditorPane();
    expect(screen.queryByTestId('agents-panel')).toBeNull();
    expect(paneVisibilityStore.getSnapshot().agents).toBeNull();
  });

  test('web host mounts the agents panel only — no shell can spawn, so no terminal dock', async () => {
    await renderEditorPane();

    const agents = screen.getByTestId('agents-panel');
    expect(agents.getAttribute('data-has-bridge')).toBe('false');
    expect(agents.getAttribute('data-terminal-capable')).toBe('false');
    expect(screen.queryByTestId('terminal-dock')).toBeNull();

    expect(screen.getByRole('banner').contains(screen.getByTestId('workspace-tabs'))).toBe(true);
    expect(screen.getByTestId('editor-area')).toBeTruthy();
  });

  test('desktop: Show Terminal sent while the window root listens but before the pane mounts opens the terminal once the pane mounts', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    const { FeedbackMenuTrigger } = await import('./FeedbackMenuTrigger');
    render(<FeedbackMenuTrigger />);

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    await renderEditorPane();

    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('true');
  });

  test('desktop: toggle-terminal flips terminal visibility and pushes the view-menu state', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('false');
    expect(desk.viewMenuPushes).toContainEqual({
      terminalVisible: false,
      wideIntent: { terminalVisible: false },
    });

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('true');
    expect(desk.viewMenuPushes.at(-1)).toEqual({
      terminalVisible: true,
      wideIntent: { terminalVisible: true },
    });

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('false');
    expect(desk.viewMenuPushes.at(-1)).toEqual({
      terminalVisible: false,
      wideIntent: { terminalVisible: false },
    });
  });

  test('desktop: move-terminal changes home while terminal toggles preserve it', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    const placement = () =>
      screen.getByTestId('editor-area').getAttribute('data-terminal-placement');

    expect(placement()).toBe('bottom');

    act(() => desk.dispatchMenuAction('move-terminal'));
    expect(placement()).toBe('right');

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(placement()).toBe('right');

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(placement()).toBe('right');

    act(() => desk.dispatchMenuAction('move-terminal'));
    expect(placement()).toBe('bottom');
  });

  test('desktop: two move-terminal actions in one task bring the terminal back where it started', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    const placement = () =>
      screen.getByTestId('editor-area').getAttribute('data-terminal-placement');
    expect(placement()).toBe('bottom');

    act(() => {
      desk.dispatchMenuAction('move-terminal');
      desk.dispatchMenuAction('move-terminal');
    });
    expect(placement()).toBe('bottom');

    act(() => {
      desk.dispatchMenuAction('move-terminal');
      desk.dispatchMenuAction('move-terminal');
      desk.dispatchMenuAction('move-terminal');
    });
    expect(placement()).toBe('right');
  });

  test('desktop: hiding the terminal clears the launch intent so a reopen is blank (regression)', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    const { requestTerminalLaunch } = await import('./handoff/terminal-launch-events');
    await renderEditorPane();

    const dock = () => screen.getByTestId('terminal-dock');
    expect(dock().getAttribute('data-launch-nonce')).toBe('none');

    act(() => requestTerminalLaunch('work on docs/notes', 'claude'));
    expect(dock().getAttribute('data-visible')).toBe('true');
    expect(dock().getAttribute('data-launch-nonce')).toBe('1');

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(dock().getAttribute('data-visible')).toBe('false');
    expect(dock().getAttribute('data-launch-nonce')).toBe('none');

    act(() => desk.dispatchMenuAction('new-terminal'));
    expect(dock().getAttribute('data-visible')).toBe('true');
    expect(dock().getAttribute('data-launch-nonce')).toBe('none');
  });

  test('desktop: a command launch and a sign-in CLI launch reach the dock with their command, label and chat', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    const { requestTerminalCommandLaunch, requestTerminalLaunch } = await import(
      './handoff/terminal-launch-events'
    );
    await renderEditorPane();
    const dock = () => screen.getByTestId('terminal-dock');

    act(() =>
      requestTerminalCommandLaunch({
        label: 'Log in with Auggie',
        command: { executable: 'auggie', args: ['--acp', 'login'] },
        signInThreadId: 'thread-9',
      }),
    );
    expect(dock().getAttribute('data-visible')).toBe('true');
    expect(dock().getAttribute('data-launch-nonce')).toBe('1');
    expect(dock().getAttribute('data-launch-cli')).toBe('none');
    expect(dock().getAttribute('data-launch-command')).toBe(
      JSON.stringify({ executable: 'auggie', args: ['--acp', 'login'] }),
    );
    expect(dock().getAttribute('data-launch-label')).toBe('Log in with Auggie');
    expect(dock().getAttribute('data-launch-sign-in')).toBe('thread-9');

    act(() => requestTerminalLaunch('', 'claude', { signInThreadId: 'thread-9' }));
    expect(dock().getAttribute('data-launch-nonce')).toBe('2');
    expect(dock().getAttribute('data-launch-cli')).toBe('claude');
    expect(dock().getAttribute('data-launch-command')).toBe('none');
    expect(dock().getAttribute('data-launch-sign-in')).toBe('thread-9');
  });

  test('desktop: a distinct Open-in-terminal after a hide gets a fresh, monotonic nonce', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    const { requestTerminalLaunch } = await import('./handoff/terminal-launch-events');
    await renderEditorPane();

    const dock = () => screen.getByTestId('terminal-dock');

    act(() => requestTerminalLaunch('first', 'claude'));
    expect(dock().getAttribute('data-launch-nonce')).toBe('1');

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(dock().getAttribute('data-launch-nonce')).toBe('none');

    act(() => requestTerminalLaunch('second', 'codex'));
    expect(dock().getAttribute('data-launch-nonce')).toBe('2');
  });

  test('desktop: new-terminal menu action opens the dock and stays open on repeat (not a toggle)', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('false');

    act(() => desk.dispatchMenuAction('new-terminal'));
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('true');

    act(() => desk.dispatchMenuAction('new-terminal'));
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('true');
  });

  test('desktop: an unrelated menu action does not toggle the terminal', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    act(() => desk.dispatchMenuAction('toggle-doc-panel'));
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('false');
  });

  test('desktop: the toggle-source menu action runs the view-in-source jump', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;

    const markdown = '# Title\n\nfirst paragraph\n\ntarget paragraph';
    const ydoc = testDocument();
    ydoc.getText('source').insert(0, markdown);
    activeProvider = { document: ydoc, on: () => {}, off: () => {} };
    const editor = makeJumpEditor(markdown);
    registerEditor(TEST_DOC, editor);
    onTestFinished(() => unregisterEditor(TEST_DOC, editor));

    const flips: string[] = [];
    const onFlip = (e: Event) =>
      flips.push((e as CustomEvent<ViewInSourceDetail>).detail.documentPath);
    window.addEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
    onTestFinished(() => window.removeEventListener(VIEW_IN_SOURCE_EVENT, onFlip));

    await renderEditorPane();
    act(() => desk.dispatchMenuAction('toggle-source'));

    expect(flips).toEqual(['docs/notes']);
    const nav = peekPendingSourceNavigation('docs/notes');
    if (nav?.kind !== 'selection-offset') throw new Error('expected a selection-offset nav');
    expect(nav.intent).toBe('jump');
  });

  test('desktop: pushes the view-in-source capability for the context-menu row', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;

    await renderEditorPane();
    expect(desk.viewMenuPushes).toContainEqual({ canViewInSource: false });
    expect(desk.viewMenuPushes).not.toContainEqual({ canViewInSource: true });

    cleanup();
    const ydoc = testDocument();
    ydoc.getText('source').insert(0, '# Title\n\nbody');
    activeProvider = { document: ydoc, on: () => {}, off: () => {} };
    const live = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = live.stub;

    await renderEditorPane();
    expect(live.viewMenuPushes).toContainEqual({ canViewInSource: true });
  });

  test('desktop: each open records terminal-opened; mount (hidden) and close do not', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    expect(recordTerminalOpened).toHaveBeenCalledTimes(0);

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(recordTerminalOpened).toHaveBeenCalledTimes(1);

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(recordTerminalOpened).toHaveBeenCalledTimes(1);

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(recordTerminalOpened).toHaveBeenCalledTimes(2);
  });

  test('desktop: a reload re-expands a dock that was open before it (retained visibility is not clobbered)', async () => {
    let retainedDockVisible = true;
    (window as { okDesktop?: unknown }).okDesktop = {
      config: { ptyAvailable: true, capabilities: { localFs: true } },
      onMenuAction: () => () => {},
      editor: {
        notifyViewMenuStateChanged(state: {
          terminalVisible?: boolean;
          agentPanelVisible?: boolean;
        }) {
          if (state.terminalVisible !== undefined) retainedDockVisible = state.terminalVisible;
        },
      },
      terminal: {
        getDockState: async () => ({
          terminalVisible: retainedDockVisible,
          agentPanelVisible: false,
        }),
      },
    };

    await renderEditorPane();

    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('true');
    expect(recordTerminalOpened).toHaveBeenCalledTimes(0);
  });

  test('a SessionsHost reveal request opens the agents panel', async () => {
    await renderEditorPane();

    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');

    await page.getByRole('button', { name: 'mock SessionsHost requests reveal' }).click();

    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('true');
  });

  test('desktop: a per-install right placement reaches both the editor and the stable terminal host', async () => {
    localStorage.setItem('ok-terminal-placement-v1', 'right');
    const desk = makeOkDesktopStub(async () => ({
      terminalVisible: true,
      agentPanelVisible: false,
    }));
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;

    await renderEditorPane();

    expect(screen.getByTestId('editor-area').getAttribute('data-terminal-placement')).toBe('right');
    expect(screen.getByTestId('terminal-dock').getAttribute('data-terminal-placement')).toBe(
      'right',
    );
    expect(desk.dockStateUpdates).toEqual([]);
  });

  test('desktop: a late project-state restore cannot override a user-owned per-install layout', async () => {
    localStorage.setItem('ok-terminal-placement-v1', 'right');
    const { promise, resolve } = Promise.withResolvers<DockStateResult>();
    const getDockState = vi.fn(() => promise);
    const desk = makeOkDesktopStub(getDockState);
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    render(<EditorPane />);

    expect(screen.getByTestId('editor-area').getAttribute('data-terminal-placement')).toBe('right');

    await page.getByRole('button', { name: 'Move mock Terminal bottom' }).click();
    expect(screen.getByTestId('editor-area').getAttribute('data-terminal-placement')).toBe(
      'bottom',
    );

    await act(async () => {
      expect(getDockState).toHaveBeenCalledTimes(1);
      resolve({
        terminalVisible: false,
        agentPanelVisible: false,
        placement: 'right',
        rightWidth: 480,
      });
    });

    expect(screen.getByTestId('editor-area').getAttribute('data-terminal-placement')).toBe(
      'bottom',
    );
    expect(desk.dockStateUpdates).toEqual([]);
  });

  test('desktop: the stable terminal host can move the shared layout in both directions', async () => {
    (window as { okDesktop?: unknown }).okDesktop = {
      config: { ptyAvailable: true, capabilities: { localFs: true } },
      onMenuAction: () => () => {},
      editor: { notifyViewMenuStateChanged() {} },
      terminal: {
        getDockState: async () => ({ terminalVisible: true, agentPanelVisible: false }),
      },
    };
    await renderEditorPane();

    await page.getByRole('button', { name: 'Move mock Terminal right' }).click();
    expect(screen.getByTestId('editor-area').getAttribute('data-terminal-placement')).toBe('right');
    expect(screen.getByTestId('terminal-dock').getAttribute('data-terminal-placement')).toBe(
      'right',
    );

    await page.getByRole('button', { name: 'Move mock Terminal bottom' }).click();
    expect(screen.getByTestId('editor-area').getAttribute('data-terminal-placement')).toBe(
      'bottom',
    );
    expect(screen.getByTestId('terminal-dock').getAttribute('data-terminal-placement')).toBe(
      'bottom',
    );
  });

  test('an agent-thread launch request reveals the agents panel and forwards the intent', async () => {
    await renderEditorPane();
    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');

    await act(async () => {
      requestAgentThreadLaunch({
        agent: { source: 'registry', id: 'acme-agent' },
        newChatSettings: { configOptions: {} },
        prompt: 'summarize this doc',
        documentPath: TEST_DOC,
        titleHint: null,
        attachments: null,
      });
    });

    const agents = screen.getByTestId('agents-panel');
    expect(agents.getAttribute('data-visible')).toBe('true');
    expect(agents.getAttribute('data-thread-launch-agent')).toBe('acme-agent');
    expect(agents.getAttribute('data-thread-launch-nonce')).not.toBe('none');
  });

  test('a narrow agent launch selects Chat while retaining its document and attachment intent', async () => {
    onTestFinished(() => page.viewport(1280, 800));
    await page.viewport(600, 800);
    expect(window.matchMedia('(width < 48rem)').matches).toBe(true);
    await renderEditorPane();
    expect(screen.getByTestId('editor-area').getAttribute('data-editor-visible')).toBe('true');

    await act(async () => {
      requestAgentThreadLaunch({
        agent: { source: 'registry', id: 'acme-agent' },
        newChatSettings: { configOptions: {} },
        prompt: 'describe the screenshot',
        documentPath: TEST_DOC,
        titleHint: 'Notes',
        attachments: [
          {
            kind: 'image',
            mimeType: 'image/png',
            data: 'iVBORw==',
            name: 'drop-me.png',
            sizeBytes: 4,
          },
        ],
      });
    });

    expect(screen.getByTestId('editor-area').getAttribute('data-editor-visible')).toBe('false');
    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('true');
    expect(screen.getByTestId('agents-panel').getAttribute('data-thread-launch-agent')).toBe(
      'acme-agent',
    );
    expect(screen.getByTestId('agents-panel').getAttribute('data-thread-launch-prompt')).toBe(
      'describe the screenshot',
    );
    expect(screen.getByTestId('agents-panel').getAttribute('data-thread-launch-document')).toBe(
      TEST_DOC,
    );
    expect(screen.getByTestId('agents-panel').getAttribute('data-thread-launch-title')).toBe(
      'Notes',
    );
    expect(screen.getByTestId('agents-panel').getAttribute('data-thread-launch-image-parts')).toBe(
      '1',
    );
    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(true);
  });

  test('a launch request carrying an image attachment forwards it into the thread-launch intent', async () => {
    await renderEditorPane();

    await act(async () => {
      requestAgentThreadLaunch({
        agent: { source: 'registry', id: 'acme-agent' },
        newChatSettings: { configOptions: {} },
        prompt: 'describe the screenshot',
        documentPath: TEST_DOC,
        titleHint: null,
        attachments: [
          {
            kind: 'image',
            mimeType: 'image/png',
            data: 'iVBORw==',
            name: 'drop-me.png',
            sizeBytes: 4,
          },
        ],
      });
    });

    const agents = screen.getByTestId('agents-panel');
    expect(agents.getAttribute('data-thread-launch-agent')).toBe('acme-agent');
    expect(agents.getAttribute('data-thread-launch-image-parts')).toBe('1');
  });

  test('launch outcome returns through the editor intent to the originating composer', async () => {
    await renderEditorPane();
    const onSettled = vi.fn();
    await act(async () =>
      requestAgentThreadLaunch({
        agent: { source: 'registry', id: 'acme-agent' },
        newChatSettings: { configOptions: {} },
        prompt: 'Keep my draft',
        documentPath: TEST_DOC,
        titleHint: null,
        attachments: null,
        onSettled,
      }),
    );
    await page.getByRole('button', { name: 'Refuse mock thread launch' }).click();
    expect(onSettled).toHaveBeenCalledWith(false, 'Message too large');
  });

  test('desktop: a rejecting getDockState still settles the gate (placement push lands; visibility stays silent)', async () => {
    const desk = makeOkDesktopStub(async () => {
      throw new Error('ipc boom');
    });
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    expect(desk.viewMenuPushes).toContainEqual({ terminalPlacement: 'bottom' });
    expect(desk.viewMenuPushes).not.toContainEqual({
      terminalVisible: false,
      wideIntent: { terminalVisible: false },
    });
    expect(desk.viewMenuPushes).not.toContainEqual({
      agentPanelVisible: false,
      wideIntent: { agentPanelVisible: false },
    });
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('false');
  });

  test('desktop: Ctrl+` toggles the dock (the renderer owns the chord the menu does not)', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    const dock = () => screen.getByTestId('terminal-dock');
    expect(dock().getAttribute('data-visible')).toBe('false');

    function pressCtrlBacktick(): KeyboardEvent {
      const event = new KeyboardEvent('keydown', {
        key: '`',
        code: 'Backquote',
        ctrlKey: true,
        cancelable: true,
        bubbles: true,
      });
      act(() => {
        window.dispatchEvent(event);
      });
      return event;
    }

    expect(pressCtrlBacktick().defaultPrevented).toBe(true);
    expect(dock().getAttribute('data-visible')).toBe('true');
    pressCtrlBacktick();
    expect(dock().getAttribute('data-visible')).toBe('false');
  });

  test('desktop: a Cmd/Ctrl+J keydown is left to the native menu (no double toggle)', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    const dock = () => screen.getByTestId('terminal-dock');
    const init: KeyboardEventInit = { key: 'j', cancelable: true, bubbles: true };
    if (isMacOS()) init.metaKey = true;
    else init.ctrlKey = true;
    const event = new KeyboardEvent('keydown', init);
    act(() => {
      window.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(dock().getAttribute('data-visible')).toBe('false');
    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(dock().getAttribute('data-visible')).toBe('true');
  });

  test('web host: a Cmd/Ctrl+J keydown with no selection is NOT swallowed', async () => {
    await renderEditorPane();

    const init: KeyboardEventInit = { key: 'j', cancelable: true, bubbles: true };
    if (isMacOS()) init.metaKey = true;
    else init.ctrlKey = true;
    const event = new KeyboardEvent('keydown', init);
    act(() => {
      window.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
  });

  test('web host: a Cmd/Ctrl+L keydown is intercepted (the agents toggle is wired)', async () => {
    await renderEditorPane();

    const init: KeyboardEventInit = { key: 'l', cancelable: true, bubbles: true };
    if (isMacOS()) init.metaKey = true;
    else init.ctrlKey = true;
    const event = new KeyboardEvent('keydown', init);
    act(() => {
      window.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
  });

  test('web host: an unrelated keydown is not intercepted', async () => {
    await renderEditorPane();

    const event = new KeyboardEvent('keydown', {
      key: 'g',
      metaKey: true,
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    act(() => {
      window.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
  });

  test('desktop: ⇧⌘J with a selection sends the passage to the host as a NEW session', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();
    seedSelection('some highlighted text');
    const input = captureActiveTerminalInput();
    const preferred = capturePreferredSessionRequests();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit()));
    });
    input.stop();
    preferred.stop();

    const dock = screen.getByTestId('terminal-dock');
    expect(input.details).toHaveLength(1);
    expect(input.details[0]?.newTab).toBe(true);
    expect(input.details[0]?.text).toContain('some highlighted text');
    expect(input.details[0]?.submit).toBe(false);
    expect(input.details[0]?.text.endsWith('\n\n')).toBe(true);
    expect(preferred.count).toBe(0);
    expect(dock.getAttribute('data-launch-nonce')).toBe('none');
  });

  test('desktop: ⇧⌘J claims the event (preventDefault)', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();
    const event = new KeyboardEvent('keydown', shiftJKeydownInit());
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  });

  test('web host: ⇧⌘J still asks for a preferred-AI session (the agents panel can answer)', async () => {
    await renderEditorPane();
    const preferred = capturePreferredSessionRequests();
    const event = new KeyboardEvent('keydown', shiftJKeydownInit());
    act(() => {
      window.dispatchEvent(event);
    });
    preferred.stop();

    expect(event.defaultPrevented).toBe(true);
    expect(preferred.count).toBe(1);
  });

  test('a local folder web tab on the store-backed host keeps the ⇧⌘J new-chat fallback', async () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({
      agentThreads: true,
      brainCapabilities: { localFs: true },
    });
    await renderEditorPane();
    const preferred = capturePreferredSessionRequests();
    const event = new KeyboardEvent('keydown', shiftJKeydownInit());
    act(() => {
      window.dispatchEvent(event);
    });
    preferred.stop();

    expect(event.defaultPrevented).toBe(true);
    expect(preferred.count).toBe(1);
  });

  test('a store-backed web tab on a project without local files leaves ⇧⌘J unclaimed', async () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({
      agentThreads: true,
      brainCapabilities: { localFs: false },
    });
    await renderEditorPane();
    const preferred = capturePreferredSessionRequests();
    const event = new KeyboardEvent('keydown', shiftJKeydownInit());
    act(() => {
      window.dispatchEvent(event);
    });
    preferred.stop();

    expect(event.defaultPrevented).toBe(false);
    expect(preferred.count).toBe(0);
  });

  test('web host: a no-selection shortcut reaches the preferred request before a session host subscribes', async () => {
    await renderEditorPane();
    clearSelection();
    window.getSelection()?.removeAllRanges();
    const preferred = capturePreferredSessionRequests();
    const input = captureActiveTerminalInput();
    const event = new KeyboardEvent('keydown', shiftJKeydownInit());

    expect(window.getSelection()?.toString()).toBe('');
    act(() => {
      window.dispatchEvent(event);
    });
    preferred.stop();
    input.stop();

    expect(event.defaultPrevented).toBe(true);
    expect(preferred.count).toBe(1);
    expect(input.details).toEqual([]);
    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');
  });

  test('web host: a cold shortcut is delivered once when its session host becomes ready', async () => {
    await renderEditorPane();
    const keyEvent = new KeyboardEvent('keydown', shiftJKeydownInit());
    act(() => {
      window.dispatchEvent(keyEvent);
    });
    expect(keyEvent.defaultPrevented).toBe(true);

    let launches = 0;
    const stop = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    stop();

    expect(launches).toBe(1);
  });

  test('web host: two cold shortcuts deliver two accepted requests without replay on another ready signal', async () => {
    await renderEditorPane();
    const first = new KeyboardEvent('keydown', shiftJKeydownInit());
    const second = new KeyboardEvent('keydown', shiftJKeydownInit());
    act(() => {
      window.dispatchEvent(first);
      window.dispatchEvent(second);
    });
    expect(first.defaultPrevented).toBe(true);
    expect(second.defaultPrevented).toBe(true);

    let launches = 0;
    const stop = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    expect(launches).toBe(2);
    act(() => preferredHostReady?.());
    stop();

    expect(launches).toBe(2);
  });

  test('web host: zero-width collapse keeps a cold request but explicit Hide cancels the next one', async () => {
    await renderEditorPane();
    act(() => agentsHostVisibleChange?.(true));
    const extent = screen.getByTestId('agents-extent');
    expect(extent.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(paneVisibilityStore.getSnapshot().agents).toEqual({ open: true, onScreen: true });
    extent.style.width = '0px';
    await expect
      .poll(() => paneVisibilityStore.getSnapshot().agents)
      .toEqual({ open: true, onScreen: false });
    expect(extent.getBoundingClientRect().width).toBe(0);
    const first = new KeyboardEvent('keydown', shiftJKeydownInit());
    act(() => window.dispatchEvent(first));
    expect(first.defaultPrevented).toBe(true);

    let launches = 0;
    const stopFirst = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    expect(launches).toBe(1);
    stopFirst();

    const second = new KeyboardEvent('keydown', shiftJKeydownInit());
    act(() => window.dispatchEvent(second));
    expect(second.defaultPrevented).toBe(true);
    act(() => agentsHostVisibleChange?.(false));
    const stopSecond = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    stopSecond();

    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');
    expect(launches).toBe(1);
  });

  test('web host: project switch and unmount discard the prior owner’s cold request', async () => {
    const view = await renderEditorPane();
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));

    let launches = 0;
    const stopFirst = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    expect(launches).toBe(1);
    stopFirst();

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    workspaceContentDir = '/tmp/other-project';
    act(() => view.rerender(<EditorPane />));
    const stopAfterSwitch = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    expect(launches).toBe(1);
    stopAfterSwitch();

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    act(() => view.unmount());
    render(<EditorPane />);
    const stopAfterRemount = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    stopAfterRemount();

    expect(launches).toBe(1);
  });

  test('desktop: a pending shortcut follows catalog loss to the current CLI route', async () => {
    setDetectedRegisteredAgentSuggestions([{ source: 'registry', id: 'acme-agent', name: 'Acme' }]);
    saveStickyAgent(IN_APP_THREAD_ID);
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    const view = await renderEditorPane();
    expect(currentPreferredKind()).toBe('thread');
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));

    let launches = 0;
    const stop = trackPreferredStop(
      subscribeToPreferredSessionRequests(
        () => {
          launches += 1;
        },
        window,
        () => currentPreferredKind() === 'cli',
      ),
    );
    expect(launches).toBe(0);

    act(() => {
      setDetectedRegisteredAgentSuggestions([]);
      view.rerender(<EditorPane />);
    });
    expect(currentPreferredKind()).toBe('cli');
    act(() => terminalHostReady?.());
    stop();
    expect(launches).toBe(1);
  });

  test('desktop: hiding the other pane keeps a pending shortcut, while hiding its current destination cancels it', async () => {
    setDetectedRegisteredAgentSuggestions([{ source: 'registry', id: 'acme-agent', name: 'Acme' }]);
    saveStickyAgent(IN_APP_THREAD_ID);
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();
    expect(currentPreferredKind()).toBe('thread');
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    act(() => saveStickyAgent(terminalCliId('claude')));
    expect(currentPreferredKind()).toBe('cli');
    act(() => agentsHostVisibleChange?.(false));

    let launches = 0;
    const subscribeTerminal = () =>
      trackPreferredStop(
        subscribeToPreferredSessionRequests(
          () => {
            launches += 1;
          },
          window,
          () => currentPreferredKind() === 'cli',
        ),
      );
    const stopFirst = subscribeTerminal();
    act(() => terminalHostReady?.());
    expect(launches).toBe(1);
    stopFirst();

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    act(() => terminalHostVisibleChange?.(false));
    const stopSecond = subscribeTerminal();
    act(() => terminalHostReady?.());
    stopSecond();
    expect(launches).toBe(1);
  });

  test('web host: a stale ready callback cannot drain requests from a new project or mount', async () => {
    const initial = getBrainScope();
    onTestFinished(() => switchBrainScope(initial));
    function project(brainPath: string) {
      return (
        <BrainScopeBoundary brainPath={brainPath} fallback={null}>
          <EditorPane />
        </BrainScopeBoundary>
      );
    }
    const view = render(project('/team/first'));
    expect(getBrainScope().brainPath).toBe('/team/first');
    const oldReady = preferredHostReady;
    assert(oldReady);
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    workspaceContentDir = '/tmp/other-project';
    view.rerender(project('/team/second'));
    expect(getBrainScope().brainPath).toBe('/team/second');
    const brainReady = preferredHostReady;
    assert(brainReady);
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));

    let launches = 0;
    const stop = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(oldReady);
    const launchesAfterOldReady = launches;
    act(brainReady);
    expect(launches).toBe(1);
    expect(launchesAfterOldReady).toBe(0);
    stop();

    act(() => view.unmount());
    render(project('/team/second'));
    const nextReady = preferredHostReady;
    assert(nextReady);
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    expect(launches).toBe(1);
    const stopAfterRemount = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(brainReady);
    const launchesAfterStaleReady = launches;
    act(nextReady);
    stopAfterRemount();
    expect(launchesAfterStaleReady).toBe(1);
    expect(launches).toBe(2);
  });

  test('web host: an unknown workspace binds its first project, then retires intent on a known-project switch', async () => {
    workspaceContentDir = null;
    const view = await renderEditorPane();
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    workspaceContentDir = '/tmp/project-a';
    act(() => view.rerender(<EditorPane />));

    let launches = 0;
    const stop = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    expect(launches).toBe(1);
    stop();

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    expect(launches).toBe(1);
    workspaceContentDir = '/tmp/project-b';
    act(() => view.rerender(<EditorPane />));
    const stopAfterSwitch = trackPreferredStop(
      subscribeToPreferredSessionRequests(() => {
        launches += 1;
      }),
    );
    act(() => preferredHostReady?.());
    expect(launches).toBe(1);
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    stopAfterSwitch();
    expect(launches).toBe(2);
  });

  test('desktop: ⌘J with a selection toggles the terminal and stages nothing', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    seedSelection('run the build');
    const input = captureActiveTerminalInput();

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    input.stop();

    const dock = screen.getByTestId('terminal-dock');
    expect(input.texts).toEqual([]);
    expect(dock.getAttribute('data-visible')).toBe('true');
    expect(dock.getAttribute('data-launch-nonce')).toBe('none');
  });

  test('the Ask AI box hands its passage to the agents panel as one card carrying your words and the people they name, unsent', async () => {
    await renderEditorPane();
    const snapshot = {
      surface: 'wysiwyg' as const,
      documentPath: TEST_DOC,
      markdown: 'run the build',
      charLen: 13,
      lineCount: 1,
    };
    const details: Omit<ActiveTerminalInputDetail, 'newTab'>[] = [];
    const stop = subscribeToActiveTerminalInput(({ newTab: _newTab, ...detail }) =>
      details.push(detail),
    );
    onTestFinished(stop);

    const dana = { userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' };
    act(() =>
      requestAskAiAboutSelection({
        snapshot,
        note: { text: 'Is this step still needed, <@usr_7km2xp9qa4ls>?', mentions: [dana] },
      }),
    );
    act(() => requestAskAiAboutSelection({ snapshot }));
    stop();

    const card = {
      data: 'run the build',
      source: { docName: TEST_DOC, selection: { kind: 'inline', markdown: 'run the build' } },
    };
    expect(details).toEqual([
      {
        text: expect.stringMatching(
          /run the build[\s\S]*\n\nIs this step still needed, @Dana Scully \(<@usr_7km2xp9qa4ls>\)\?$/,
        ),
        submit: false,
        target: 'agents',
        passage: expect.objectContaining({
          ...card,
          note: 'Is this step still needed, <@usr_7km2xp9qa4ls>?',
          noteMentions: [dana],
        }),
      },
      {
        text: expect.stringMatching(/run the build[\s\S]*\n\n$/),
        submit: false,
        target: 'agents',
        passage: expect.objectContaining(card),
      },
    ]);
    expect(details[1]?.passage).not.toHaveProperty('note');
    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');
  });

  test('desktop: ⌘J with no selection still toggles and stages nothing', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    const input = captureActiveTerminalInput();

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    input.stop();

    const dock = screen.getByTestId('terminal-dock');
    expect(dock.getAttribute('data-visible')).toBe('true');
    expect(dock.getAttribute('data-launch-nonce')).toBe('none');
    expect(input.texts).toEqual([]);
  });
});

describe('EditorPane pane visibility for the header', () => {
  test('a hide request for a pane on screen still hides it', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub(async () => ({
      terminalVisible: true,
      agentPanelVisible: true,
    })).stub;
    await renderEditorPane();

    act(() => paneVisibilityStore.request('terminal', false));

    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('false');
    expect(paneVisibilityStore.getSnapshot().terminal).toEqual({ open: false, onScreen: false });
  });

  test('a header request shows and hides chat', async () => {
    await renderEditorPane();
    const agents = () => screen.getByTestId('agents-panel').getAttribute('data-visible');

    act(() => paneVisibilityStore.request('agents', true));
    expect(agents()).toBe('true');
    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(true);

    act(() => paneVisibilityStore.request('agents', true));
    expect(agents()).toBe('true');

    act(() => paneVisibilityStore.request('agents', false));
    expect(agents()).toBe('false');
    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(false);
  });

  test('desktop: a header show records one terminal open and a header hide records none', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();
    expect(recordTerminalOpened).toHaveBeenCalledTimes(0);

    act(() => paneVisibilityStore.request('terminal', true));
    expect(recordTerminalOpened).toHaveBeenCalledTimes(1);

    act(() => paneVisibilityStore.request('terminal', false));
    expect(recordTerminalOpened).toHaveBeenCalledTimes(1);
  });

  test('desktop without a working shell ignores a terminal request', async () => {
    const desk = makeOkDesktopStub(undefined, false);
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    act(() => paneVisibilityStore.request('terminal', true));

    expect(screen.queryByTestId('terminal-dock')).toBeNull();
    expect(desk.viewMenuPushes).not.toContainEqual({
      terminalVisible: true,
      wideIntent: { terminalVisible: true },
    });
    expect(recordTerminalOpened).toHaveBeenCalledTimes(0);
  });

  test('a header hide leaves focus where it was', async () => {
    const editorRegion = document.createElement('div');
    editorRegion.tabIndex = -1;
    document.body.append(editorRegion);
    onTestFinished(() => editorRegion.remove());
    reportedPlacements = {
      terminal: { container: null, isShowing: false },
      agents: { container: document.createElement('div'), isShowing: true },
      editorRegion,
    };
    await renderEditorPane();
    act(() => paneVisibilityStore.request('agents', true));
    const headerButton = document.createElement('button');
    document.body.append(headerButton);
    onTestFinished(() => headerButton.remove());
    headerButton.focus();
    expect(document.activeElement).toBe(headerButton);

    act(() => paneVisibilityStore.request('agents', false));

    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');
    expect(document.activeElement).toBe(headerButton);
  });
});

describe('EditorPane keeps each project its own dock arrangement', () => {
  beforeEach(() => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
  });

  const drawnPlacement = () =>
    screen.getByTestId('editor-area').getAttribute('data-terminal-placement');
  const moveTerminalRight = (tree: DockNode) => moveDockPane(tree, 'terminal', 'editor', 'end');
  const shape = (node: DockNode): unknown =>
    isDockLeaf(node) ? node.pane : { [node.direction]: node.items.map((item) => shape(item.node)) };

  test('right to left, a request for the right edge docks the pane at the start', async () => {
    document.documentElement.style.direction = 'rtl';
    try {
      await renderEditorPane();
      act(() => requestDockPaneMove({ pane: 'agents', side: 'right' }));

      const drawn = drawnDockTrees.at(-1);
      if (drawn === undefined) throw new Error('the editor area never drew');
      expect(shape(drawn)).toEqual({ row: ['agents', { column: ['editor', 'terminal'] }] });
    } finally {
      document.documentElement.style.direction = '';
    }
  });

  test('a request to move the Terminal to the bottom edge puts it under the editor and Agents', async () => {
    await renderEditorPane();
    act(() => requestDockPaneMove({ pane: 'terminal', side: 'bottom' }));

    const drawn = drawnDockTrees.at(-1);
    if (drawn === undefined) throw new Error('the editor area never drew');
    expect(shape(drawn)).toEqual({ column: [{ row: ['editor', 'agents'] }, 'terminal'] });
  });

  test('repeated trips to the right edge and back under the editor by header drag open the same sizes every time', async () => {
    await renderEditorPane();
    const atEdge: number[][] = [];

    for (let round = 0; round < 3; round += 1) {
      act(() => requestDockPaneMove({ pane: 'terminal', side: 'right' }));
      const drawn = drawnDockTrees.at(-1);
      if (drawn === undefined || isDockLeaf(drawn)) throw new Error('the editor area never drew');
      expect(shape(drawn)).toEqual({ row: ['editor', 'agents', 'terminal'] });
      atEdge.push(drawn.items.map((item) => Number(item.size.toFixed(9))));
      act(() =>
        changeDrawnDockTree?.((tree) => moveDockPane(tree, 'terminal', 'editor', 'bottom', 0.5)),
      );
      expect(drawnPlacement()).toBe('bottom');
    }

    expect(atEdge[1]).toEqual(atEdge[0]);
    expect(atEdge[2]).toEqual(atEdge[0]);
  });

  test('in the browser each Cloud project keeps its own layout', async () => {
    delete (window as { okDesktop?: unknown }).okDesktop;
    workspaceKnown = false;
    setBrowserBrainId('00000000-0000-4000-8000-00000000000a');
    await renderEditorPane();
    act(() => changeDrawnDockTree?.(moveTerminalRight));
    await act(async () => {});
    expect(drawnPlacement()).toBe('right');
    cleanup();

    setBrowserBrainId('00000000-0000-4000-8000-00000000000b');
    await renderEditorPane();
    expect(drawnPlacement()).toBe('bottom');
    cleanup();

    setBrowserBrainId('00000000-0000-4000-8000-00000000000a');
    await renderEditorPane();
    expect(drawnPlacement()).toBe('right');
  });
});

describe('EditorPane mode switch promotes the preview tab', () => {
  const promoted = vi.fn<(tabId: string) => void>();
  beforeEach(({ onTestFinished }) => {
    promoted.mockClear();
    onTestFinished(subscribePreviewTabPromotion(promoted));
  });

  function pressModeToggle() {
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          code: 'KeyM',
          key: 'm',
          altKey: true,
          metaKey: true,
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
  }

  test('flipping a doc between source and WYSIWYG promotes its tab', async () => {
    activeProvider = { document: testDocument(), on: () => {}, off: () => {} };
    await renderEditorPane();

    pressModeToggle();

    expect(screen.getByTestId('editor-area').dataset.mode).toBe('source');
    expect(promoted).toHaveBeenCalledWith('docs/notes');
  });

  test('a mode flip after the provider changes reads the current document', async () => {
    const firstDocument = testDocument();
    const secondDocument = testDocument();
    const firstSource = vi.spyOn(firstDocument, 'getText');
    const secondSource = vi.spyOn(secondDocument, 'getText');
    activeProvider = { document: firstDocument, on: () => {}, off: () => {} };
    const view = await renderEditorPane();

    pressModeToggle();
    expect(firstSource).toHaveBeenCalledWith('source');

    activeProvider = { document: secondDocument, on: () => {}, off: () => {} };
    act(() => view.rerender(<EditorPane />));
    firstSource.mockClear();
    secondSource.mockClear();
    pressModeToggle();

    expect(screen.getByTestId('editor-area').dataset.mode).toBe('wysiwyg');
    expect(secondSource).toHaveBeenCalledWith('source');
    expect(firstSource).not.toHaveBeenCalled();
    expect(promoted).toHaveBeenCalledTimes(2);
    expect(promoted).toHaveBeenNthCalledWith(2, 'docs/notes');
  });

  test('a flip with no provider yet promotes nothing', async () => {
    activeProvider = null;
    await renderEditorPane();

    pressModeToggle();

    expect(screen.getByTestId('editor-area').dataset.mode).toBe('source');
    expect(promoted).not.toHaveBeenCalled();
  });
});
