import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, within } from '@testing-library/react';
import { type Editor, getSchema, isMacOS } from '@tiptap/core';
import {
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useSyncExternalStore,
} from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { collectImageParts } from '@/editor/composer-drop.test-helper';
import { markSelectionContextPending, publishSelectionContext } from '@/editor/selection-context';
import type { EditorSurface } from '@/editor/selection-stats';
import { clearPendingSourceNavigationsForTest } from '@/editor/source-editor-navigation';
import { VIEW_IN_SOURCE_EVENT } from '@/editor/view-in-source-event';
import type { ChatLaunches } from '@/lib/acp/chat-launch';
import { resolveLauncherSelection } from '@/lib/acp/launcher-selection';
import {
  getDefaultRegisteredAgent,
  getRegisteredAgentOptions,
  pickEffectiveDefaultAgent,
  reloadRegisteredAgentsFromStorage,
  setDetectedRegisteredAgentSuggestions,
} from '@/lib/acp/registered-agents';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { dockTerminalPlacement, readShownDockArrangement } from '@/lib/dock-arrangement-store';
import { requestDockPaneMove } from '@/lib/dock-move-requests';
import { type DockNode, isDockLeaf } from '@/lib/dock-tree';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneId,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { __resetServerCapabilitiesStoreForTests } from '@/lib/server-capabilities-store';
import {
  IN_APP_THREAD_ID,
  loadStickyAgent,
  saveStickyAgent,
  terminalCliId,
} from '@/lib/unified-agent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  requestAskAiAboutSelection,
  subscribeToAskAiBoxRequests,
} from './handoff/ask-ai-selection-events';
import { subscribeToPreferredSessionRequests } from './handoff/preferred-session-events';
import type { SelectedTerminalShortcutHandoff } from './handoff/selected-terminal-shortcut';
import { subscribeToActiveTerminalInput } from './handoff/terminal-input-events';
import { TooltipProvider } from './ui/tooltip';

const TEST_DOC = 'docs/notes';

function seedSelection(markdown: string): void {
  for (const surface of ['wysiwyg', 'source'] as EditorSurface[]) {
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
  return { texts, details, stop };
}

function capturePreferredSessionRequests(): { readonly count: number; stop: () => void } {
  const state = { count: 0, stop: () => {} };
  const unsubscribe = subscribeToPreferredSessionRequests(() => {
    state.count += 1;
  });
  state.stop = unsubscribe;
  return state;
}

const authoredPreferredStops: Array<() => void> = [];
function trackPreferredStop(stop: () => void): () => void {
  authoredPreferredStops.push(stop);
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

import * as actualLinguiMacro from '@lingui/react/macro';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import type { WorkspaceHeaderChrome } from './EditorArea';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children: ReactNode }) => <>{children}</>,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) => (
    <>{(value === 1 ? one : other).replace('#', String(value))}</>
  ),
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((acc, part, index) => `${acc}${part}${values[index] ?? ''}`, ''),
  }),
}));

let workspaceContentDir: string | null = '/tmp/project';
let workspaceKnown = true;
vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () =>
      workspaceKnown ? { contentDir: workspaceContentDir, pathSeparator: '/' } : null,
  };
});

let activeProvider: { document: Y.Doc } | null = null;
let activeDocumentName: string | null = TEST_DOC;
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activePath: activeDocumentName,
      collabUrl: 'ws://test',
      activeProvider,
    }),
    useOptionalDocumentContext: () => ({
      activePath: activeDocumentName,
      collabUrl: 'ws://test',
      activeProvider,
    }),
    isBlobRunnerNewTabId: () => false,
  };
});

const promotePreviewTabMock = vi.fn(() => {});
vi.doMock('@/editor/preview-tab-promotion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/preview-tab-promotion')>();
  return { ...actual, requestPreviewTabPromotion: promotePreviewTabMock };
});

const persistEditorMode = vi.fn((_mode: string) => {});
vi.doMock('@/editor/use-editor-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/use-editor-mode')>();
  return {
    ...actual,
    useEditorMode: () => ['wysiwyg', persistEditorMode],
  };
});

vi.doMock('./EditorHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorHeader')>();
  return {
    ...actual,
    EditorHeader: ({
      children,
      noteModeToggle,
    }: {
      children?: ReactNode;
      noteModeToggle?: ReactNode;
    }) => (
      <div data-testid="editor-header">
        {noteModeToggle}
        {children}
      </div>
    ),
  };
});

type MockPlacements = {
  terminal: { container: HTMLElement | null; isShowing: boolean };
  agents: { container: HTMLElement | null; isShowing: boolean };
  editorRegion: HTMLElement | null;
};
let reportedPlacements: MockPlacements | null = null;

type MockPaneExtents = Record<PaneId, boolean>;
const PANES_WITH_EXTENT: MockPaneExtents = { editor: true, agents: true, terminal: true };
let paneExtents: MockPaneExtents = { ...PANES_WITH_EXTENT };
let reportPaneExtentChange: (() => void) | undefined;

function setPaneExtent(pane: PaneId, hasExtent: boolean): void {
  paneExtents = { ...paneExtents, [pane]: hasExtent };
  act(() => reportPaneExtentChange?.());
}

type MockEditorAreaHandle = {
  panesOnScreen(): MockPaneExtents;
};

function MockPaneExtentHandle({
  handleRef,
  onPaneExtentChange,
}: {
  handleRef?: Ref<MockEditorAreaHandle>;
  onPaneExtentChange?: () => void;
}) {
  reportPaneExtentChange = onPaneExtentChange;
  useImperativeHandle(handleRef, () => ({
    panesOnScreen: () => ({ ...paneExtents }),
  }));
  return null;
}

function ReportPlacements({
  onSessionPlacements,
}: {
  onSessionPlacements?: (placements: MockPlacements) => void;
}) {
  useEffect(() => {
    if (reportedPlacements !== null) onSessionPlacements?.(reportedPlacements);
  }, [onSessionPlacements]);
  return null;
}

let drawnDockTrees: DockNode[] = [];

vi.doMock('./EditorArea', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorArea')>();
  return {
    ...actual,
    EditorArea: ({
      ref,
      onPaneExtentChange,
      renderWorkspaceHeader,
      dockTree,
      editorVisible,
      editorMode,
      agentsVisible,
      onSessionPlacements,
    }: {
      ref?: Ref<MockEditorAreaHandle>;
      editorVisible?: boolean;
      editorMode?: string;
      agentsVisible?: boolean;
      onPaneExtentChange?: () => void;
      renderWorkspaceHeader?: (tabs: ReactNode, chrome: WorkspaceHeaderChrome) => ReactNode;
      dockTree: DockNode;
      onSessionPlacements?: (placements: MockPlacements) => void;
    }) => {
      drawnDockTrees.push(dockTree);
      return (
        <div
          data-testid="editor-area"
          data-terminal-placement={dockTerminalPlacement(dockTree)}
          data-editor-visible={String(editorVisible)}
          data-editor-mode={editorMode}
          data-agents-visible={String(agentsVisible)}
        >
          {renderWorkspaceHeader?.(<div data-testid="workspace-tabs" />, {
            leading: null,
            trailing: null,
            sidebarSwap: false,
          })}
          <ReportPlacements onSessionPlacements={onSessionPlacements} />
          <MockPaneExtentHandle handleRef={ref} onPaneExtentChange={onPaneExtentChange} />
        </div>
      );
    },
  };
});
vi.doMock('./acp/AgentThreadClientBinder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./acp/AgentThreadClientBinder')>();
  return { ...actual, AgentThreadClientBinder: () => null };
});
const sessionsHostFocusRequests: (() => void)[] = [];
let agentsHostVisibleChange: ((visible: boolean) => void) | undefined;
let terminalHostReady: (() => void) | undefined;
vi.doMock('./SessionsHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SessionsHost')>();
  return {
    ...actual,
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
      onRequestEditorFocus,
      onPreferredSessionHostReady,
      selectedShortcut,
    }: {
      surface: string;
      onRequestEditorFocus?: () => void;
      bridge?: unknown;
      terminalCapable?: boolean;
      terminalPlacement?: string;
      onTerminalPlacementChange?: (placement: 'bottom' | 'right') => void;
      visible?: boolean;
      onVisibleChange?: (visible: boolean) => void;
      onPreferredSessionHostReady?: () => void;
      selectedShortcut?: SelectedTerminalShortcutHandoff;
      launch?: {
        nonce: number;
        stagePaste?: string;
        cli?: string | null;
        command?: { executable: string; args: readonly string[] };
        label?: string;
        signInThreadId?: string;
      } | null;
      chatLaunches?: ChatLaunches | null;
    }) => {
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
      if (onRequestEditorFocus != null) sessionsHostFocusRequests.push(onRequestEditorFocus);
      if (surface === 'agents-panel') {
        agentsHostVisibleChange = onVisibleChange;
      } else {
        terminalHostReady = onPreferredSessionHostReady;
      }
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
          data-launch-label={launch?.label ?? 'none'}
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
  };
});

const terminalOpenedCalls: true[] = [];
vi.doMock('@/lib/terminal-telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/terminal-telemetry')>();
  return { ...actual, recordTerminalOpened: () => terminalOpenedCalls.push(true) };
});

vi.doMock('@/editor/components/TagDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/components/TagDialog')>();
  return { ...actual, TagDialog: () => <div data-testid="tag-dialog" /> };
});

const { publishOpenPaths } = await import('@/lib/deck-source-latches');

const editorShown = () => screen.getByTestId('editor-area').getAttribute('data-editor-visible');

async function renderEditorPane() {
  const { EditorPane } = await import('./EditorPane');
  await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
  const view = renderWithI18n(<EditorPane />);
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
      windowKind: 'main',
      config: { ptyAvailable },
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

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

beforeEach(async () => {
  await page.viewport(1280, 800);
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:4100',
    name: 'project',
    folder: '/tmp/project',
  });
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

describe('EditorPane session-panel wiring', () => {
  afterEach(() => {
    for (const stop of authoredPreferredStops.splice(0)) stop();
    cleanup();
    __resetLocalMenuActionBusForTests();
    setBrainRuntime(false);
    __resetServerCapabilitiesStoreForTests();
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
    setDetectedRegisteredAgentSuggestions([]);
    delete (window as { okDesktop?: unknown }).okDesktop;
    terminalOpenedCalls.length = 0;
    clearSelection();
    activeProvider = null;
    clearPendingSourceNavigationsForTest();
    agentsHostVisibleChange = undefined;
    terminalHostReady = undefined;
    paneExtents = { ...PANES_WITH_EXTENT };
    workspaceContentDir = '/tmp/project';
  });

  test('desktop host mounts BOTH panels as siblings of the editor area', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();

    expect(screen.getByTestId('editor-header')).toBeTruthy();
    expect(screen.getByTestId('editor-area')).toBeTruthy();
    for (const testid of ['terminal-dock', 'agents-panel']) {
      const panel = screen.getByTestId(testid);
      expect(panel.getAttribute('data-has-bridge')).toBe('true');
      expect(panel.getAttribute('data-terminal-capable')).toBe('true');
    }
  });

  test('desktop host without PTY capability keeps the terminal dock unmounted', async () => {
    const desk = makeOkDesktopStub(undefined, false);
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    expect(screen.queryByTestId('terminal-dock')).toBeNull();
    expect(screen.getByTestId('agents-panel').getAttribute('data-terminal-capable')).toBe('false');

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(screen.queryByTestId('terminal-dock')).toBeNull();
  });

  test('desktop: the two panels open and close independently', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    const terminal = () => screen.getByTestId('terminal-dock').getAttribute('data-visible');
    const agents = () => screen.getByTestId('agents-panel').getAttribute('data-visible');
    expect(terminal()).toBe('false');
    expect(agents()).toBe('false');

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    expect(agents()).toBe('true');
    expect(terminal()).toBe('false');

    act(() => desk.dispatchMenuAction('toggle-terminal'));
    expect(agents()).toBe('true');
    expect(terminal()).toBe('true');

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    expect(agents()).toBe('false');
    expect(terminal()).toBe('true');
  });

  test('desktop: each panel pushes its own view-menu field, never the other', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));

    const agentsPush = desk.viewMenuPushes.at(-1);
    expect(agentsPush).toEqual({
      agentPanelVisible: true,
      wideIntent: { agentPanelVisible: true },
    });
  });

  test('desktop: a reload re-expands an agents panel that was open before it', async () => {
    (window as { okDesktop?: unknown }).okDesktop = {
      config: { ptyAvailable: true, capabilities: { localFs: true } },
      onMenuAction: () => () => {},
      editor: { notifyViewMenuStateChanged() {} },
      terminal: {
        getDockState: async () => ({ terminalVisible: false, agentPanelVisible: true }),
      },
    };

    await renderEditorPane();

    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('true');
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('false');
  });

  test('desktop: a reload with BOTH panels retained restores both', async () => {
    localStorage.setItem('ok-terminal-placement-v1', 'right');
    (window as { okDesktop?: unknown }).okDesktop = {
      config: { ptyAvailable: true, capabilities: { localFs: true } },
      onMenuAction: () => () => {},
      editor: { notifyViewMenuStateChanged() {} },
      terminal: {
        getDockState: async () => ({ terminalVisible: true, agentPanelVisible: true }),
      },
    };

    await renderEditorPane();

    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('true');
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('true');
  });

  test('desktop: a narrow session close reports closed wide intent while the menu tracks the projection', async () => {
    const notified: Array<{
      agentPanelVisible?: boolean;
      wideIntent?: { agentPanelVisible?: boolean };
    }> = [];
    (window as { okDesktop?: unknown }).okDesktop = {
      config: { ptyAvailable: true, capabilities: { localFs: true } },
      onMenuAction: () => () => {},
      editor: {
        notifyViewMenuStateChanged(state: (typeof notified)[number]) {
          notified.push(state);
        },
      },
      terminal: {
        getDockState: async () => ({ terminalVisible: false, agentPanelVisible: true }),
      },
    };
    const originalMatchMedia = window.matchMedia;
    const narrowQuery = originalMatchMedia('(width < 48rem)');
    Object.defineProperty(narrowQuery, 'matches', { configurable: true, value: true });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) =>
        query === '(width < 48rem)' ? narrowQuery : originalMatchMedia(query),
    });
    const lastWideAgents = () =>
      notified.filter((state) => state.wideIntent?.agentPanelVisible !== undefined).at(-1);

    try {
      await renderEditorPane();
      await act(async () => agentsHostVisibleChange?.(true));
      expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('true');
      expect(lastWideAgents()?.wideIntent?.agentPanelVisible).toBe(true);

      await act(async () =>
        (
          agentsHostVisibleChange as
            | ((visible: boolean, reason?: 'session-close') => void)
            | undefined
        )?.(false, 'session-close'),
      );

      expect(lastWideAgents()).toMatchObject({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  test('desktop: ⇧⌘J with no selection asks the host for a preferred-AI session', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();
    const input = captureActiveTerminalInput();
    const preferred = capturePreferredSessionRequests();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit()));
    });
    input.stop();
    preferred.stop();

    expect(preferred.count).toBe(1);
    expect(screen.getByTestId('terminal-dock').getAttribute('data-visible')).toBe('false');
    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');
    expect(screen.getByTestId('terminal-dock').getAttribute('data-launch-nonce')).toBe('none');
    expect(input.texts).toEqual([]);
  });

  test('desktop: a pending shortcut follows a changed preference into an already ready terminal host', async () => {
    setDetectedRegisteredAgentSuggestions([{ source: 'registry', id: 'acme-agent', name: 'Acme' }]);
    saveStickyAgent(IN_APP_THREAD_ID);
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();
    expect(currentPreferredKind()).toBe('thread');
    const launches: string[] = [];
    const stopTerminal = trackPreferredStop(
      Reflect.apply(subscribeToPreferredSessionRequests, undefined, [
        () => launches.push('terminal'),
        window,
        () => currentPreferredKind() === 'cli',
      ]) as () => void,
    );
    act(() => terminalHostReady?.());
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));
    expect(launches).toEqual([]);

    act(() => saveStickyAgent(terminalCliId('claude')));
    expect(currentPreferredKind()).toBe('cli');
    expect(launches).toEqual(['terminal']);
    act(() => terminalHostReady?.());
    stopTerminal();
    expect(launches).toEqual(['terminal']);
  });

  test('desktop: ⌘L with a selection stages it for the agents panel and does not toggle', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    seedSelection('run the build');
    const input = captureActiveTerminalInput();

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    input.stop();

    expect(input.details).toHaveLength(1);
    expect(input.details[0]?.target).toBe('agents');
    expect(input.details[0]?.newTab).toBe(false);
    expect(input.details[0]?.submit).toBe(false);
    expect(input.details[0]?.text).toContain('run the build');
    expect(input.details[0]?.text.endsWith('\n\n')).toBe(true);
    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');
  });

  test('desktop: ⌘L pressed before a new selection is published stages the new selection', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    act(() =>
      publishSelectionContext(TEST_DOC, 'wysiwyg', {
        surface: 'wysiwyg',
        documentPath: TEST_DOC,
        markdown: 'Older passage.',
        charLen: 14,
        lineCount: 1,
      }),
    );
    markSelectionContextPending(TEST_DOC, 'wysiwyg', () => ({
      surface: 'wysiwyg',
      documentPath: TEST_DOC,
      markdown: 'Newer passage.',
      charLen: 14,
      lineCount: 1,
    }));
    const input = captureActiveTerminalInput();

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    input.stop();

    expect(input.details).toHaveLength(1);
    expect(input.details[0]?.target).toBe('agents');
    expect(input.details[0]?.text).toContain('Newer passage.');
    expect(input.details[0]?.text).not.toContain('Older passage.');
  });

  test('desktop: ⌘L with a selection carries it as a passage card from its document', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    seedSelection('run the build');
    const passages: unknown[] = [];
    const stop = subscribeToActiveTerminalInput((detail) => passages.push(detail.passage));

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    stop();

    expect(passages).toEqual([
      expect.objectContaining({
        kind: 'blob',
        data: 'run the build',
        textPayload: true,
        source: {
          docName: TEST_DOC,
          selection: { kind: 'inline', markdown: 'run the build' },
        },
      }),
    ]);
  });

  test('desktop: Send from the Ask AI box hands the agents panel its card to send now, and Add to draft hands it unsent', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    const snapshot = {
      surface: 'wysiwyg' as const,
      documentPath: TEST_DOC,
      markdown: 'run the build',
      charLen: 13,
      lineCount: 1,
    };
    const handed: { submit: boolean; target?: 'agents'; note?: string }[] = [];
    const stop = subscribeToActiveTerminalInput((detail) =>
      handed.push({ submit: detail.submit, target: detail.target, note: detail.passage?.note }),
    );

    act(() =>
      requestAskAiAboutSelection({
        snapshot,
        note: { text: 'Is this needed?', mentions: [] },
        submit: true,
      }),
    );
    act(() => requestAskAiAboutSelection({ snapshot, submit: false }));
    stop();

    expect(handed).toEqual([
      { submit: true, target: 'agents', note: 'Is this needed?' },
      { submit: false, target: 'agents', note: undefined },
    ]);
  });

  test('desktop: ⌘L with a selection opens the Ask AI box when the editor shows one, staging nothing yet', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    seedSelection('run the build');
    const input = captureActiveTerminalInput();
    let boxes = 0;
    const stopBox = subscribeToAskAiBoxRequests(() => {
      boxes += 1;
      return true;
    });

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    stopBox();
    input.stop();

    expect(boxes).toBe(1);
    expect(input.details).toEqual([]);
    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('false');
  });

  test('selection handoff reads the active document and editing surface after rerender', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    const view = await renderEditorPane();
    const { EditorPane } = await import('./EditorPane');
    seedSelection('old document selection');
    const input = captureActiveTerminalInput();
    try {
      act(() => desk.dispatchMenuAction('toggle-agent-panel'));
      activeDocumentName = 'docs/other';
      publishSelectionContext('docs/other', 'wysiwyg', {
        surface: 'wysiwyg',
        documentPath: 'docs/other',
        markdown: 'wrong surface selection',
        charLen: 23,
        lineCount: 1,
      });
      publishSelectionContext('docs/other', 'source', {
        surface: 'source',
        documentPath: 'docs/other',
        markdown: 'current source selection',
        charLen: 24,
        lineCount: 1,
      });
      act(() => view.rerender(<EditorPane />));
      act(() =>
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            code: 'KeyM',
            key: 'm',
            altKey: true,
            metaKey: true,
            ctrlKey: true,
            bubbles: true,
          }),
        ),
      );
      act(() => desk.dispatchMenuAction('toggle-agent-panel'));
      act(() => window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit())));

      expect(input.details).toHaveLength(3);
      expect(input.details[1]).toMatchObject({ newTab: false, submit: false, target: 'agents' });
      expect(input.details[2]).toMatchObject({ newTab: true, submit: false });
      for (const detail of input.details.slice(1)) {
        expect(detail.text).toContain('current source selection');
        expect(detail.text).not.toContain('old document selection');
        expect(detail.text).not.toContain('wrong surface selection');
        expect(detail.text.endsWith('\n\n')).toBe(true);
      }
    } finally {
      input.stop();
      activeDocumentName = TEST_DOC;
      publishSelectionContext('docs/other', 'wysiwyg', null);
      publishSelectionContext('docs/other', 'source', null);
    }
  });

  test('desktop: ⌘L with no selection still toggles the agents panel', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    const input = captureActiveTerminalInput();

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    input.stop();

    expect(input.texts).toEqual([]);
    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('true');
  });
});

describe('EditorPane pane visibility for the header', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete (window as { okDesktop?: unknown }).okDesktop;
    terminalOpenedCalls.length = 0;
    reportedPlacements = null;
    paneExtents = { ...PANES_WITH_EXTENT };
    clearSelection();
    __resetPaneVisibilityStoreForTests();
  });

  test('web host reports chat and no terminal', async () => {
    await renderEditorPane();

    expect(paneVisibilityStore.getSnapshot()).toEqual({
      editor: null,
      agents: { open: false, onScreen: false },
      terminal: null,
    });
  });

  test('desktop host with a working shell reports both panes', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();

    expect(paneVisibilityStore.getSnapshot()).toEqual({
      editor: null,
      agents: { open: false, onScreen: false },
      terminal: { open: false, onScreen: false },
    });
  });

  test('desktop host without a working shell reports no terminal', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub(undefined, false).stub;
    await renderEditorPane();

    expect(paneVisibilityStore.getSnapshot().terminal).toBeNull();
    expect(paneVisibilityStore.getSnapshot().agents).toEqual({ open: false, onScreen: false });
  });

  test('the snapshot follows the other show and hide paths', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    const seen: string[] = [];
    const stop = paneVisibilityStore.subscribe(() => {
      const { agents, terminal } = paneVisibilityStore.getSnapshot();
      seen.push(`agents=${agents?.open} terminal=${terminal?.open}`);
    });

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    act(() => desk.dispatchMenuAction('toggle-terminal'));
    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    stop();

    expect(seen).toEqual([
      'agents=true terminal=false',
      'agents=true terminal=true',
      'agents=false terminal=true',
    ]);
    expect(paneVisibilityStore.getSnapshot().terminal).toEqual({ open: true, onScreen: true });
  });

  test('a pending extent report reads visibility after the parent rerenders', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    const pendingReport = reportPaneExtentChange;
    expect(pendingReport).toBeDefined();

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    expect(paneVisibilityStore.getSnapshot().agents).toEqual({ open: true, onScreen: true });

    paneExtents = { ...paneExtents, agents: false };
    act(() => pendingReport?.());
    expect(paneVisibilityStore.getSnapshot().agents).toEqual({ open: true, onScreen: false });
  });

  test('an open pane the layout collapses to zero size reads open but not on screen, at once', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub(async () => ({
      terminalVisible: true,
      agentPanelVisible: true,
    })).stub;
    await renderEditorPane();
    expect(paneVisibilityStore.getSnapshot()).toEqual({
      editor: null,
      agents: { open: true, onScreen: true },
      terminal: { open: true, onScreen: true },
    });

    setPaneExtent('agents', false);

    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('true');
    expect(paneVisibilityStore.getSnapshot()).toEqual({
      editor: null,
      agents: { open: true, onScreen: false },
      terminal: { open: true, onScreen: true },
    });

    setPaneExtent('agents', true);
    expect(paneVisibilityStore.getSnapshot().agents).toEqual({ open: true, onScreen: true });
  });

  test('a hidden pane reads off even while the layout still gives it size', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();

    expect(paneVisibilityStore.getSnapshot()).toEqual({
      editor: null,
      agents: { open: false, onScreen: false },
      terminal: { open: false, onScreen: false },
    });
  });

  test('desktop: a header request shows and hides the terminal and publishes the level to the view menu', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    const terminal = () => screen.getByTestId('terminal-dock').getAttribute('data-visible');

    act(() => paneVisibilityStore.request('terminal', true));
    expect(terminal()).toBe('true');
    expect(desk.viewMenuPushes.at(-1)).toEqual({
      terminalVisible: true,
      wideIntent: { terminalVisible: true },
    });

    act(() => paneVisibilityStore.request('terminal', false));
    expect(terminal()).toBe('false');
    expect(desk.viewMenuPushes.at(-1)).toEqual({
      terminalVisible: false,
      wideIntent: { terminalVisible: false },
    });

    act(() => paneVisibilityStore.request('agents', true));
    expect(desk.viewMenuPushes.at(-1)).toEqual({
      agentPanelVisible: true,
      wideIntent: { agentPanelVisible: true },
    });
  });

  test('with text selected a header request opens chat and stages nothing, while the chat shortcut still stages it', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();
    seedSelection('run the build');
    const agents = () => screen.getByTestId('agents-panel').getAttribute('data-visible');
    const input = captureActiveTerminalInput();

    act(() => paneVisibilityStore.request('agents', true));
    expect(agents()).toBe('true');
    expect(input.texts).toEqual([]);

    act(() => paneVisibilityStore.request('agents', false));
    expect(agents()).toBe('false');
    expect(input.texts).toEqual([]);

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    input.stop();
    expect(agents()).toBe('false');
    expect(input.details).toHaveLength(1);
    expect(input.details[0]?.target).toBe('agents');
    expect(input.details[0]?.text).toContain('run the build');
  });

  test('in a narrow window showing Agents, ⇧⌘J opens a plain new session and stages no selection', async () => {
    await page.viewport(600, 800);
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    await renderEditorPane();
    seedSelection('run the build');
    act(() => paneVisibilityStore.request('agents', true));
    expect(editorShown()).toBe('false');
    const input = captureActiveTerminalInput();
    const preferred = capturePreferredSessionRequests();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', shiftJKeydownInit()));
    });
    input.stop();
    preferred.stop();

    expect(input.texts).toEqual([]);
    expect(preferred.count).toBe(1);
  });

  test('in a narrow window showing Agents, a pane giving up focus hands it to the header Editor button', async () => {
    await page.viewport(600, 800);
    const editorRegion = document.createElement('div');
    editorRegion.tabIndex = -1;
    const editorButton = document.createElement('button');
    editorButton.setAttribute('data-header-pane-button', 'editor');
    document.body.append(editorRegion, editorButton);
    onTestFinished(() => {
      editorRegion.remove();
      editorButton.remove();
    });
    reportedPlacements = {
      terminal: { container: null, isShowing: false },
      agents: { container: document.createElement('div'), isShowing: true },
      editorRegion,
    };
    await renderEditorPane();
    act(() => paneVisibilityStore.request('agents', true));
    expect(editorShown()).toBe('false');

    act(() => sessionsHostFocusRequests.at(-1)?.());

    expect(document.activeElement).toBe(editorButton);
  });

  test('in a narrow window showing Agents, view in source shows the editor before it jumps', async () => {
    await page.viewport(600, 800);
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    const markdown = '# Title\n\nfirst paragraph\n\ntarget paragraph';
    const ydoc = new Y.Doc();
    ydoc.getText('source').insert(0, markdown);
    activeProvider = { document: ydoc, on: () => {}, off: () => {} };
    const doc = getSchema(sharedExtensions).nodeFromJSON(
      new MarkdownManager({ extensions: sharedExtensions }).parse(markdown),
    );
    const editor = {
      isDestroyed: false,
      editorView: { state: { doc, selection: { from: doc.child(0).nodeSize + 1 } } },
    } as unknown as Editor;
    registerEditor(TEST_DOC, editor);
    const shownAtJump: Array<string | null> = [];
    const onJump = () => shownAtJump.push(editorShown());
    window.addEventListener(VIEW_IN_SOURCE_EVENT, onJump);
    onTestFinished(() => {
      window.removeEventListener(VIEW_IN_SOURCE_EVENT, onJump);
      unregisterEditor(TEST_DOC, editor);
      activeProvider = null;
    });
    await renderEditorPane();
    act(() => paneVisibilityStore.request('agents', true));
    expect(editorShown()).toBe('false');

    act(() => desk.dispatchMenuAction('toggle-source'));

    expect(shownAtJump).toEqual(['true']);
  });

  test('a retained selection stages no text while narrow Agents covers the editor, and does once the editor is back', async () => {
    const originalMatchMedia = window.matchMedia;
    const narrowQuery = originalMatchMedia('(width < 48rem)');
    Object.defineProperty(narrowQuery, 'matches', { configurable: true, value: true });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) =>
        query === '(width < 48rem)' ? narrowQuery : originalMatchMedia(query),
    });
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    try {
      await renderEditorPane();
      seedSelection('run the build');
      act(() => paneVisibilityStore.request('agents', true));
      expect(editorShown()).toBe('false');
      const input = captureActiveTerminalInput();

      act(() => desk.dispatchMenuAction('toggle-agent-panel'));
      input.stop();

      expect(input.texts).toEqual([]);
      expect(editorShown()).toBe('true');
      expect(desk.viewMenuPushes).toContainEqual({ hasEditorSelection: false });

      const inputOverEditor = captureActiveTerminalInput();
      act(() => desk.dispatchMenuAction('toggle-agent-panel'));
      inputOverEditor.stop();
      expect(inputOverEditor.details).toHaveLength(1);
      expect(inputOverEditor.details[0]?.text).toContain('run the build');
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });
});

describe('EditorPane with a dock saved while the editor was hidden', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete (window as { okDesktop?: unknown }).okDesktop;
    __resetPaneVisibilityStoreForTests();
  });

  test('desktop: opens with the editor shown', async () => {
    const saved = { terminalVisible: false, agentPanelVisible: true, editorVisible: false };
    const desk = makeOkDesktopStub(async () => saved);
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    await renderEditorPane();

    expect(screen.getByTestId('agents-panel').getAttribute('data-visible')).toBe('true');
    expect(editorShown()).toBe('true');
  });
});

describe('EditorPane keeps each brain its own dock arrangement', () => {
  beforeEach(() => {
    drawnDockTrees = [];
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
  });

  afterEach(() => {
    cleanup();
    delete (window as { okDesktop?: unknown }).okDesktop;
    localStorage.clear();
    workspaceContentDir = '/tmp/project';
    workspaceKnown = true;
    drawnDockTrees = [];
    setBrowserBrainId(null);
  });

  const shape = (node: DockNode): unknown =>
    isDockLeaf(node) ? node.pane : { [node.direction]: node.items.map((item) => shape(item.node)) };

  test('a request to move Agents to the left edge docks it along the start, saves that, and shows it', async () => {
    await renderEditorPane();
    expect(screen.getByTestId('editor-area').getAttribute('data-agents-visible')).toBe('false');

    act(() => requestDockPaneMove({ pane: 'agents', side: 'left' }));
    await act(async () => {});

    const drawn = drawnDockTrees.at(-1);
    if (drawn === undefined) throw new Error('the editor area never drew');
    expect(shape(drawn)).toEqual({ row: ['agents', { column: ['editor', 'terminal'] }] });
    const saved = readShownDockArrangement();
    expect(saved === null ? null : shape(saved.tree)).toEqual(shape(drawn));
    expect(screen.getByTestId('editor-area').getAttribute('data-agents-visible')).toBe('true');
  });
});

describe('EditorPane on a Slidev deck shown as source, with the stored mode Visual', () => {
  const DECK = 'decks/orbit';

  beforeEach(() => {
    publishOpenPaths(new Set([DECK]));
  });

  function providerWith(source: string) {
    const document = new Y.Doc();
    document.getText('source').insert(0, source);
    return { document, on: () => {}, off: () => {} };
  }

  function lastCanViewInSource(pushes: Array<{ canViewInSource?: boolean }>) {
    return pushes.filter((push) => push.canViewInSource !== undefined).at(-1)?.canViewInSource;
  }

  afterEach(() => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    delete (window as { okDesktop?: unknown }).okDesktop;
    publishSelectionContext(DECK, 'wysiwyg', null);
    publishSelectionContext(DECK, 'source', null);
    clearSelection();
    activeProvider = null;
    activeDocumentName = TEST_DOC;
  });

  test('a plain markdown document offers View in source Markdown', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    activeProvider = providerWith('# Orbit\n\nThe orbit of the moon.\n');
    await renderEditorPane();
    expect(lastCanViewInSource(desk.viewMenuPushes)).toBe(true);
  });

  test('the deck, already shown as source, does not offer View in source Markdown', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    activeDocumentName = DECK;
    activeProvider = providerWith('---\nslides: true\n---\n\n# Orbit\n');
    await renderEditorPane();
    expect(lastCanViewInSource(desk.viewMenuPushes)).toBe(false);
  });

  test('an editable text document, edited as source, does not offer View in source Markdown', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    activeDocumentName = 'scripts/orbit.ts';
    activeProvider = providerWith('export const orbit = 1;\n');
    await renderEditorPane();
    expect(lastCanViewInSource(desk.viewMenuPushes)).toBe(false);
  });

  test('the visual selection of a plain markdown document reaches the agents panel and the View menu', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    activeProvider = providerWith('# Orbit\n\nThe orbit of the moon.\n');
    await renderEditorPane();
    act(() =>
      publishSelectionContext(TEST_DOC, 'wysiwyg', {
        surface: 'wysiwyg',
        documentPath: TEST_DOC,
        markdown: 'The orbit of the moon.',
        charLen: 22,
        lineCount: 1,
      }),
    );
    const input = captureActiveTerminalInput();

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    input.stop();

    expect(desk.viewMenuPushes).toContainEqual({ hasEditorSelection: true });
    expect(input.details).toHaveLength(1);
    expect(input.details[0]?.target).toBe('agents');
    expect(input.details[0]?.text).toContain('The orbit of the moon.');
  });

  function pressToggleSourceView() {
    act(() =>
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          code: 'KeyM',
          key: 'µ',
          altKey: true,
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  }

  function shownEditorMode() {
    return screen.getByTestId('editor-area').dataset.editorMode;
  }

  test('Toggle source view on a plain markdown document switches the window mode to source', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    activeProvider = providerWith('# Orbit\n\nThe orbit of the moon.\n');
    await renderEditorPane();
    expect(shownEditorMode()).toBe('wysiwyg');

    pressToggleSourceView();

    expect(shownEditorMode()).toBe('source');
  });

  test('Toggle source view on the deck leaves the window mode Visual', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    activeDocumentName = DECK;
    activeProvider = providerWith('---\nslides: true\n---\n\n# Orbit\n');
    await renderEditorPane();

    pressToggleSourceView();

    expect(shownEditorMode()).toBe('wysiwyg');
  });

  test('a note window header keeps a live deck in Markdown without changing the stored mode', async () => {
    (window as { okDesktop?: unknown }).okDesktop = {
      ...makeOkDesktopStub().stub,
      windowKind: 'note',
    };
    activeDocumentName = DECK;
    activeProvider = {
      ...providerWith('---\nslides: true\n---\n\n# Orbit\n'),
      isSynced: true,
      configuration: { name: DECK, websocketProvider: { status: 'connected' } },
    } as { document: Y.Doc };
    const { EditorPane } = await import('./EditorPane');
    renderWithI18n(
      <TooltipProvider>
        <EditorPane />
      </TooltipProvider>,
    );
    await act(async () => {});
    persistEditorMode.mockClear();

    const header = within(screen.getByTestId('editor-header'));
    const toggle = header.getByRole('button', { name: 'Markdown editor' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAccessibleDescription('Slidev decks are edited as Markdown source.');

    toggle.focus();
    expect(toggle).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(toggle, { force: true });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');

    expect(persistEditorMode).not.toHaveBeenCalled();
    expect(shownEditorMode()).toBe('wysiwyg');
  });

  test('Toggle source view on an editable text document leaves the window mode Visual', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    activeDocumentName = 'scripts/orbit.ts';
    activeProvider = providerWith('export const orbit = 1;\n');
    await renderEditorPane();

    pressToggleSourceView();

    expect(shownEditorMode()).toBe('wysiwyg');
  });

  test('the selection the deck source editor publishes reaches the agents panel and the View menu', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    activeDocumentName = DECK;
    activeProvider = providerWith('---\nslides: true\n---\n\n# Orbit\n');
    await renderEditorPane();
    act(() =>
      publishSelectionContext(DECK, 'source', {
        surface: 'source',
        documentPath: DECK,
        markdown: 'The orbit of the moon.',
        charLen: 22,
        lineCount: 1,
      }),
    );
    const input = captureActiveTerminalInput();

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    input.stop();

    expect(desk.viewMenuPushes).toContainEqual({ hasEditorSelection: true });
    expect(input.details).toHaveLength(1);
    expect(input.details[0]?.target).toBe('agents');
    expect(input.details[0]?.text).toContain('The orbit of the moon.');
  });

  function typeDeckMarkerOff(document: Y.Doc) {
    const source = document.getText('source');
    const at = source.toString().indexOf('true');
    for (const offset of [3, 2, 1, 0]) act(() => source.delete(at + offset, 1));
    for (const [offset, key] of [...'false'].entries()) act(() => source.insert(at + offset, key));
    expect(source.toString()).toBe('---\nslides: false\n---\n\n# Orbit\n');
  }

  test('after the deck marker is typed off, the selection the source editor publishes still reaches the agents panel', async () => {
    const desk = makeOkDesktopStub();
    (window as { okDesktop?: unknown }).okDesktop = desk.stub;
    activeDocumentName = DECK;
    const deck = providerWith('---\nslides: true\n---\n\n# Orbit\n');
    activeProvider = deck;
    await renderEditorPane();

    typeDeckMarkerOff(deck.document);
    act(() =>
      publishSelectionContext(DECK, 'source', {
        surface: 'source',
        documentPath: DECK,
        markdown: 'The orbit of the moon.',
        charLen: 22,
        lineCount: 1,
      }),
    );
    const input = captureActiveTerminalInput();

    act(() => desk.dispatchMenuAction('toggle-agent-panel'));
    input.stop();

    expect(input.details).toHaveLength(1);
    expect(input.details[0]?.target).toBe('agents');
    expect(input.details[0]?.text).toContain('The orbit of the moon.');
  });

  test('after the deck marker is typed off, a note window header keeps Markdown source selected and offers Visual, and the stored mode stays Visual', async () => {
    (window as { okDesktop?: unknown }).okDesktop = {
      ...makeOkDesktopStub().stub,
      windowKind: 'note',
    };
    activeDocumentName = DECK;
    const deck = providerWith('---\nslides: true\n---\n\n# Orbit\n');
    activeProvider = {
      ...deck,
      isSynced: true,
      configuration: { name: DECK, websocketProvider: { status: 'connected' } },
    } as { document: Y.Doc };
    const { EditorPane } = await import('./EditorPane');
    renderWithI18n(
      <TooltipProvider>
        <EditorPane />
      </TooltipProvider>,
    );
    await act(async () => {});
    persistEditorMode.mockClear();
    const header = within(screen.getByTestId('editor-header'));
    expect(
      header.getByRole('button', { name: 'Markdown editor' }).getAttribute('aria-pressed'),
    ).toBe('true');

    typeDeckMarkerOff(deck.document);

    expect
      .soft(header.getByRole('button', { name: 'Markdown editor' }).getAttribute('aria-pressed'))
      .toBe('true');
    expect
      .soft(header.getByRole('button', { name: 'Markdown editor' }).getAttribute('aria-disabled'))
      .not.toBe('true');
    expect.soft(persistEditorMode).not.toHaveBeenCalled();
    expect.soft(shownEditorMode()).toBe('wysiwyg');
  });

  test('after the deck marker is typed off, Toggle source view shows the page in Visual and keeps the stored mode Visual', async () => {
    (window as { okDesktop?: unknown }).okDesktop = {
      ...makeOkDesktopStub().stub,
      windowKind: 'note',
    };
    activeDocumentName = DECK;
    const deck = providerWith('---\nslides: true\n---\n\n# Orbit\n');
    activeProvider = {
      ...deck,
      isSynced: true,
      configuration: { name: DECK, websocketProvider: { status: 'connected' } },
    } as { document: Y.Doc };
    const { EditorPane } = await import('./EditorPane');
    renderWithI18n(
      <TooltipProvider>
        <EditorPane />
      </TooltipProvider>,
    );
    await act(async () => {});
    const header = within(screen.getByTestId('editor-header'));
    typeDeckMarkerOff(deck.document);
    expect(
      header.getByRole('button', { name: 'Markdown editor' }).getAttribute('aria-pressed'),
    ).toBe('true');
    persistEditorMode.mockClear();
    promotePreviewTabMock.mockClear();

    pressToggleSourceView();

    expect(header.getByRole('button', { name: 'Markdown editor' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(persistEditorMode).not.toHaveBeenCalledWith('source');
    expect(shownEditorMode()).toBe('wysiwyg');
    expect(promotePreviewTabMock).toHaveBeenCalledWith(DECK);
  });

  test('typing the deck marker off in a main window leaves the stored window mode Visual', async () => {
    (window as { okDesktop?: unknown }).okDesktop = makeOkDesktopStub().stub;
    activeDocumentName = DECK;
    const deck = providerWith('---\nslides: true\n---\n\n# Orbit\n');
    activeProvider = deck;
    await renderEditorPane();
    persistEditorMode.mockClear();

    typeDeckMarkerOff(deck.document);

    expect(persistEditorMode).not.toHaveBeenCalled();
    expect(shownEditorMode()).toBe('wysiwyg');
  });
});
