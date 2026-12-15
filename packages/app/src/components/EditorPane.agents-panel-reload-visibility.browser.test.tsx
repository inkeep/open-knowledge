import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { OkDesktopBridge, OkDesktopConfig } from '@/lib/desktop-bridge-types';
import {
  readWebDockSessionOrder,
  writeAgentsPanelLevel,
  writeDockSessionOrder,
} from '@/lib/dock-session-persistence';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

let openThreads: ThreadInfo[] = [];
let connectionStatus: 'idle' | 'connecting' | 'open' | 'closed' = 'open';
let rosterThreadIds: ReadonlySet<string> | null = null;
const storeListeners = new Set<() => void>();

function notifyStore() {
  for (const listener of storeListeners) listener();
}

function setOpenThreads(next: ThreadInfo[]) {
  openThreads = next;
  notifyStore();
}

function deliverRosterThreads(next: ThreadInfo[]) {
  if (rosterThreadIds === null) {
    rosterThreadIds = new Set(next.map((info) => info.threadId));
  }
  setOpenThreads(next);
}

function pushLiveThreads(next: ThreadInfo[]) {
  setOpenThreads(next);
}

function subscribeStore(callback: () => void) {
  storeListeners.add(callback);
  return () => storeListeners.delete(callback);
}

vi.doMock('@/lib/acp/thread-client', () => ({
  useAgentThreads: () =>
    useSyncExternalStore(
      subscribeStore,
      () => openThreads,
      () => openThreads,
    ),
  useOpenAgentThreadTabs: () =>
    useSyncExternalStore(
      subscribeStore,
      () => openThreads,
      () => openThreads,
    ),
  useAgentThreadListStatus: () => 'loaded',
  useInitialRosterThreadIds: () => rosterThreadIds,
  useAgentChatHost: () => null,
  useAgentThreadConnection: () =>
    useSyncExternalStore(
      subscribeStore,
      () => connectionStatus,
      () => connectionStatus,
    ),
  useAgentThreadScope: () => null,
  useAgentThreadUnread: () => false,
  useAgentThreadStoppedWaiting: () => false,
  getAgentThreadClient: () => ({
    closeThread: vi.fn(),
    renameThread: vi.fn(),
    openArchivedThread: vi.fn(),
    deleteThread: vi.fn(),
    markThreadViewed: () => {},
  }),
  ThreadChannelUnavailableError: class ThreadChannelUnavailableError extends Error {},
}));

vi.doMock('@/components/acp/ThreadView', () => ({
  ThreadView: ({ info }: { info: ThreadInfo }) => (
    <div data-testid="thread-view" data-thread-id={info.threadId} />
  ),
}));

const registerAgent = vi.fn((_agent: unknown) => {});

const { pickEffectiveDefaultAgent } = await vi.importActual<
  typeof import('@/lib/acp/registered-agents')
>('@/lib/acp/registered-agents');

vi.doMock('@/lib/acp/registered-agents', () => ({
  useRegisteredAgents: () => [],
  getRegisteredAgentOptions: () => [],
  subscribeToRegisteredAgents: () => () => {},
  useDefaultRegisteredAgent: () => null,
  getDefaultRegisteredAgent: () => null,
  registerAgent,
  pickEffectiveDefaultAgent,
  hydrateRegisteredAgentMeta: () => {},
}));

vi.doMock('@/lib/acp/launch-agent-thread', () => ({
  launchAgentThread: vi.fn(() => Promise.resolve('started' as const)),
  hasInflightThreadLaunch: () => false,
}));

vi.doMock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: () => ({ data: undefined, isLoading: false, isError: false }),
}));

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

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({
    projectConfig: null,
    projectLocalConfig: null,
    projectLocalSynced: false,
    projectSynced: false,
  }),
}));

vi.doMock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeDocName: 'docs/notes',
    collabUrl: 'ws://test',
    activeProvider: null,
  }),
  useOptionalDocumentContext: () => ({
    activeDocName: 'docs/notes',
    collabUrl: 'ws://test',
    activeProvider: null,
  }),
  isBlobRunnerNewTabId: () => false,
}));

vi.doMock('@/editor/preview-tab-promotion', () => ({
  requestPreviewTabPromotion: () => {},
}));

vi.doMock('@/editor/use-editor-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/use-editor-mode')>()),
  useEditorMode: () => ['wysiwyg', () => {}],
}));

vi.doMock('./EditorHeader', () => ({
  EditorHeader: ({ children }: { children?: ReactNode }) => (
    <div data-testid="editor-header">{children}</div>
  ),
}));

vi.doMock('./EditorArea', () => ({
  EditorArea: ({
    agentsVisible,
    onSessionPlacements,
  }: {
    agentsVisible?: boolean;
    onSessionPlacements?: (placements: unknown) => void;
  }) => {
    const [agentsContainer] = useState(() => document.createElement('div'));
    const [terminalContainer] = useState(() => document.createElement('div'));
    useEffect(() => {
      onSessionPlacements?.({
        terminal: { container: terminalContainer, isShowing: false },
        agents: { container: agentsContainer, isShowing: agentsVisible === true },
        editorRegion: document.createElement('div'),
      });
    }, [agentsContainer, terminalContainer, agentsVisible, onSessionPlacements]);
    return agentsVisible ? <div data-testid="agents-column" /> : null;
  },
}));

vi.doMock('./acp/AgentThreadClientBinder', () => ({
  AgentThreadClientBinder: () => null,
}));

vi.doMock('@/lib/terminal-telemetry', () => ({
  recordTerminalOpened: () => {},
}));

vi.doMock('@/editor/components/TagDialog', () => ({
  TagDialog: () => <div data-testid="tag-dialog" />,
}));

const { EditorPane } = await import('./EditorPane');

type DockStatePayload = {
  terminalVisible: boolean;
  agentPanelVisible: boolean;
};

function makeThread(overrides: Partial<ThreadInfo> & { threadId: string }): ThreadInfo {
  return {
    agent: { id: 'a', name: 'Agent', source: 'registry' },
    title: overrides.threadId,
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 0,
    archived: false,
    ...overrides,
  };
}

function seedPersistedAgentsPanelLevel(agentPanelVisible: boolean): void {
  writeDockSessionOrder(null, 'agents', { order: ['t1'], activeKey: 't1' });
  writeAgentsPanelLevel(null, agentPanelVisible);
}

function seedLegacyRecordWithoutPanelLevel(): void {
  writeDockSessionOrder(null, 'agents', { order: ['t1'], activeKey: 't1' });
}

function readPersistedAgentsPanelLevel(): boolean | undefined {
  return readWebDockSessionOrder('agents')?.agentPanelVisible;
}

const LOCAL_DESKTOP_CONFIG: OkDesktopConfig = {
  collabUrl: 'ws://127.0.0.1:1/collab',
  apiOrigin: 'http://127.0.0.1:1',
  projectPath: '/project',
  projectName: 'project',
  mode: 'editor',
  e2eSmoke: false,
  singleFile: false,
  initialDoc: null,
  freshlyCreated: false,
  ptyAvailable: true,
  projectKind: 'local',
  capabilities: { localFs: true },
  cloudProject: null,
};

function installDesktopBridge(
  getDockState: () => Promise<DockStatePayload>,
  hooks: { onViewMenuStateChanged?: (state: Record<string, unknown>) => void } = {},
): void {
  (window as { okDesktop?: unknown }).okDesktop = {
    config: LOCAL_DESKTOP_CONFIG,
    platform: 'darwin',
    onMenuAction: () => () => {},
    editor: {
      notifyViewMenuStateChanged: (state: Record<string, unknown>) =>
        hooks.onViewMenuStateChanged?.(state),
    },
    terminal: {
      getDockState,
      setDockState: () => ({ ok: true as const }),
      cliInstalledMap: async () => ({
        claude: true,
        codex: false,
        opencode: false,
        cursor: false,
      }),
    },
  } as unknown as OkDesktopBridge;
}

async function renderPane(expectedStoreSubscribers: number): Promise<void> {
  render(
    <TooltipProvider>
      <EditorPane />
    </TooltipProvider>,
  );
  await act(async () => {});
  await vi.dynamicImportSettled();
  await act(async () => {});
  await waitFor(
    () => expect(storeListeners.size).toBeGreaterThanOrEqual(expectedStoreSubscribers),
    { timeout: 5_000 },
  );
}

describe('EditorPane agents-panel reload visibility', () => {
  beforeEach(async () => {
    await page.viewport(1280, 800);
    openThreads = [];
    connectionStatus = 'open';
    rosterThreadIds = null;
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    delete (window as { okDesktop?: unknown }).okDesktop;
    __resetPaneVisibilityStoreForTests();
  });

  test('web: a fresh mount restores a persisted open agents panel', async () => {
    seedPersistedAgentsPanelLevel(true);

    await renderPane(3);

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(true);
  });

  test('web: the reload roster snapshot does not reveal a panel persisted closed', async () => {
    seedPersistedAgentsPanelLevel(false);

    await renderPane(3);

    expect(screen.queryByTestId('agents-column')).toBeNull();
    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(false);

    await act(async () => {
      deliverRosterThreads([makeThread({ threadId: 't1' })]);
    });

    expect(screen.queryByTestId('agents-column')).toBeNull();
  });

  test('web: a thread going live after the reload roster snapshot reveals the persisted-closed panel', async () => {
    seedPersistedAgentsPanelLevel(false);

    await renderPane(3);

    await act(async () => {
      deliverRosterThreads([makeThread({ threadId: 't1' })]);
    });
    await act(async () => {
      pushLiveThreads([
        makeThread({ threadId: 't1' }),
        makeThread({ threadId: 't2', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
  });

  test('web: a thread arriving after an empty reload roster reveals the persisted-closed panel', async () => {
    seedPersistedAgentsPanelLevel(false);

    await renderPane(3);

    await act(async () => {
      deliverRosterThreads([]);
    });
    await act(async () => {
      pushLiveThreads([makeThread({ threadId: 't1' })]);
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
  });

  test('web: a thread arriving after a persisted-open reload is closed reveals the panel', async () => {
    seedPersistedAgentsPanelLevel(true);

    await renderPane(3);

    expect(screen.queryByTestId('agents-column')).not.toBeNull();

    await act(async () => {
      deliverRosterThreads([makeThread({ threadId: 't1' })]);
    });
    await act(async () => {
      paneVisibilityStore.request('agents', false);
    });

    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(false);

    await act(async () => {
      pushLiveThreads([
        makeThread({ threadId: 't1' }),
        makeThread({ threadId: 't2', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
  });

  test('web: a legacy record without the panel level starts closed and the roster does not reveal it', async () => {
    seedLegacyRecordWithoutPanelLevel();

    await renderPane(3);

    expect(screen.queryByTestId('agents-column')).toBeNull();
    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(false);

    await act(async () => {
      deliverRosterThreads([makeThread({ threadId: 't1' })]);
    });

    expect(screen.queryByTestId('agents-column')).toBeNull();
  });

  test('web: the persist write keeps the agents-panel level closed through the reload roster snapshot', async () => {
    seedPersistedAgentsPanelLevel(false);

    await renderPane(3);

    expect(readPersistedAgentsPanelLevel()).toBe(false);

    await act(async () => {
      deliverRosterThreads([makeThread({ threadId: 't1' })]);
    });

    expect(screen.queryByTestId('agents-column')).toBeNull();
    expect(readPersistedAgentsPanelLevel()).toBe(false);
  });

  test('web: a header show and hide persist the agents-panel level', async () => {
    await renderPane(3);

    expect(readPersistedAgentsPanelLevel()).toBe(false);

    await act(async () => {
      paneVisibilityStore.request('agents', true);
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
    expect(readPersistedAgentsPanelLevel()).toBe(true);

    await act(async () => {
      paneVisibilityStore.request('agents', false);
    });

    expect(screen.queryByTestId('agents-column')).toBeNull();
    expect(readPersistedAgentsPanelLevel()).toBe(false);
  });

  test('web: an arrival after the roster collapses to zero reveals the persisted-closed panel', async () => {
    deliverRosterThreads([makeThread({ threadId: 't1' })]);
    seedPersistedAgentsPanelLevel(false);

    await renderPane(3);

    expect(screen.queryByTestId('agents-column')).toBeNull();

    await act(async () => {
      pushLiveThreads([]);
    });

    expect(screen.queryByTestId('agents-column')).toBeNull();

    await act(async () => {
      pushLiveThreads([makeThread({ threadId: 't2', createdAt: 2, lastActivityAt: 2 })]);
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
  });

  test('desktop: a terminal toggle during a pending dock restore survives the force-settle deadline with the toggled level', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hungDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => hungDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      render(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});

      await act(async () => {
        emitLocalMenuAction('toggle-terminal');
      });

      expect(viewMenuStates).not.toContainEqual({
        terminalVisible: true,
        wideIntent: { terminalVisible: true },
      });

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });

      expect(viewMenuStates).toContainEqual({
        terminalVisible: true,
        wideIntent: { terminalVisible: true },
      });
      expect(viewMenuStates).not.toContainEqual({
        terminalVisible: false,
        wideIntent: { terminalVisible: false },
      });
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });
});
