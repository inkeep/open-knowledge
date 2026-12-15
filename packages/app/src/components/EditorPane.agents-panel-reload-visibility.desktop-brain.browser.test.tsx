import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let openThreads: ThreadInfo[] = [];
let connectionStatus: 'idle' | 'connecting' | 'open' | 'closed' = 'open';
let rosterThreadIds: ReadonlySet<string> | null = null;
const storeListeners = new Set<() => void>();
let attachSessionHosts = false;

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

vi.doMock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  return {
    ...actual,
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
  };
});

vi.doMock('@/components/acp/ThreadView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/ThreadView')>();
  return {
    ...actual,
    ThreadView: ({ info }: { info: ThreadInfo }) => (
      <div data-testid="thread-view" data-thread-id={info.threadId} />
    ),
  };
});

const registerAgent = vi.fn((_agent: unknown) => {});

const { pickEffectiveDefaultAgent } = await vi.importActual<
  typeof import('@/lib/acp/registered-agents')
>('@/lib/acp/registered-agents');

vi.doMock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    useRegisteredAgents: () => [],
    useDefaultRegisteredAgent: () => null,
    getDefaultRegisteredAgent: () => null,
    registerAgent,
    pickEffectiveDefaultAgent,
    hydrateRegisteredAgentMeta: () => {},
  };
});

vi.doMock('@/lib/acp/launch-agent-thread', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/launch-agent-thread')>();
  return {
    ...actual,
    launchAgentThread: vi.fn(() => Promise.resolve('started' as const)),
    hasInflightThreadLaunch: () => false,
  };
});

vi.doMock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: () => ({ data: undefined, isLoading: false, isError: false }),
  };
});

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

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }) };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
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
  };
});

vi.doMock('@/editor/preview-tab-promotion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/preview-tab-promotion')>();
  return { ...actual, requestPreviewTabPromotion: () => {} };
});

vi.doMock('@/editor/use-editor-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/use-editor-mode')>();
  return {
    ...actual,
    useEditorMode: () => ['wysiwyg', () => {}],
  };
});

vi.doMock('./EditorHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorHeader')>();
  return {
    ...actual,
    EditorHeader: ({ children }: { children?: ReactNode }) => (
      <div data-testid="editor-header">{children}</div>
    ),
  };
});

vi.doMock('./EditorArea', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorArea')>();
  return {
    ...actual,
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
      useEffect(() => {
        if (!attachSessionHosts) return;
        document.body.append(agentsContainer, terminalContainer);
        return () => {
          agentsContainer.remove();
          terminalContainer.remove();
        };
      }, [agentsContainer, terminalContainer]);
      return agentsVisible ? <div data-testid="agents-column" /> : null;
    },
  };
});

vi.doMock('./acp/AgentThreadClientBinder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./acp/AgentThreadClientBinder')>();
  return { ...actual, AgentThreadClientBinder: () => null };
});

vi.doMock('@/lib/terminal-telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/terminal-telemetry')>();
  return { ...actual, recordTerminalOpened: () => {} };
});

vi.doMock('@/editor/components/TagDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/components/TagDialog')>();
  return { ...actual, TagDialog: () => <div data-testid="tag-dialog" /> };
});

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

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

function installDesktopBridge(
  getDockState: () => Promise<DockStatePayload>,
  hooks: { onViewMenuStateChanged?: (state: Record<string, unknown>) => void } = {},
): void {
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:4100',
    name: 'project',
    folder: '/project',
  });
  (window as { okDesktop?: unknown }).okDesktop = {
    windowKind: 'main',
    config: { ptyAvailable: true },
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
  renderWithI18n(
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
    attachSessionHosts = false;
    delete (window as { okDesktop?: unknown }).okDesktop;
    switchBrainScope({ brainPath: null });
    __resetPaneVisibilityStoreForTests();
  });

  test.each([
    { action: 'header reveal', reveal: () => paneVisibilityStore.request('agents', true, 'user') },
    { action: 'Agents menu toggle', reveal: () => emitLocalMenuAction('toggle-agent-panel') },
  ])(
    'web: $action moves focus from the Editor header to Chat history without a launcher',
    async ({ reveal }) => {
      attachSessionHosts = true;
      await renderPane(3);
      const header = renderWithI18n(<Button data-header-pane-button="editor">Editor</Button>);
      const editor = header.getByRole('button', { name: 'Editor', exact: true });
      editor.focus();
      expect(editor).toHaveFocus();

      act(reveal);

      await expect.element(page.getByRole('button', { name: 'Chat history' })).toHaveFocus();
      expect(screen.queryByRole('button', { name: 'Start an agent' })).toBeNull();
    },
  );

  test('desktop: a roster snapshot landing while the dock restore is pending does not reveal the closed panel', async () => {
    const pendingDockState = Promise.withResolvers<DockStatePayload>();
    installDesktopBridge(() => pendingDockState.promise);

    await renderPane(6);

    expect(screen.queryByTestId('agents-column')).toBeNull();
    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(false);

    await act(async () => {
      deliverRosterThreads([makeThread({ threadId: 't1' })]);
    });

    expect(screen.queryByTestId('agents-column')).toBeNull();

    await act(async () => {
      pendingDockState.resolve({ terminalVisible: false, agentPanelVisible: false });
    });

    expect(screen.queryByTestId('agents-column')).toBeNull();
  });

  test('desktop: a live thread arriving while the dock restore is pending reveals the panel once the restore settles', async () => {
    const pendingDockState = Promise.withResolvers<DockStatePayload>();
    installDesktopBridge(() => pendingDockState.promise);

    await renderPane(6);

    await act(async () => {
      deliverRosterThreads([makeThread({ threadId: 't1' })]);
    });
    await act(async () => {
      pushLiveThreads([
        makeThread({ threadId: 't1' }),
        makeThread({ threadId: 't2', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });

    expect(screen.queryByTestId('agents-column')).toBeNull();

    await act(async () => {
      pendingDockState.resolve({ terminalVisible: false, agentPanelVisible: false });
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
  });

  test('desktop: a header show during a pending dock restore reads closed first and survives settlement', async () => {
    const pendingDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => pendingDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    await renderPane(6);

    expect(paneVisibilityStore.getSnapshot()).toEqual({
      editor: null,
      agents: { open: false, onScreen: false },
      terminal: { open: false, onScreen: false },
    });

    await act(async () => {
      paneVisibilityStore.request('agents', true);
      paneVisibilityStore.request('terminal', true);
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();

    await act(async () => {
      pendingDockState.resolve({ terminalVisible: false, agentPanelVisible: false });
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
    expect(paneVisibilityStore.getSnapshot().agents?.open).toBe(true);
    expect(paneVisibilityStore.getSnapshot().terminal?.open).toBe(true);
    const levels = (key: string) =>
      viewMenuStates.filter((state) => key in state).map((state) => state[key]);
    expect(levels('agentPanelVisible').at(-1)).toBe(true);
    expect(levels('terminalVisible').at(-1)).toBe(true);
  });

  test('desktop: a toggle during a pending dock restore survives settlement with the toggled level', async () => {
    const pendingDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => pendingDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    await renderPane(6);

    await act(async () => {
      paneVisibilityStore.request('agents', true);
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();

    await act(async () => {
      pendingDockState.resolve({ terminalVisible: false, agentPanelVisible: false });
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();

    const levelPublish = [...viewMenuStates]
      .reverse()
      .find((state) => 'agentPanelVisible' in state);
    expect(levelPublish?.agentPanelVisible).toBe(true);
  });

  test('desktop: a live thread after the dock restore settles reveals the persisted-closed panel', async () => {
    const pendingDockState = Promise.withResolvers<DockStatePayload>();
    installDesktopBridge(() => pendingDockState.promise);

    await renderPane(6);

    await act(async () => {
      deliverRosterThreads([makeThread({ threadId: 't1' })]);
    });
    await act(async () => {
      pendingDockState.resolve({ terminalVisible: false, agentPanelVisible: false });
    });
    await act(async () => {
      pushLiveThreads([
        makeThread({ threadId: 't1' }),
        makeThread({ threadId: 't2', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });

    expect(screen.queryByTestId('agents-column')).not.toBeNull();
  });

  test('desktop: a hung dock-state restore force-settles at the deadline, warns, writes nothing, and a thread arriving afterwards still reveals the panel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hungDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => hungDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      renderWithI18n(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});
      expect(storeListeners.size).toBeGreaterThanOrEqual(6);

      expect(screen.queryByTestId('agents-column')).toBeNull();
      expect(viewMenuStates).not.toContainEqual({
        terminalVisible: false,
        wideIntent: { terminalVisible: false },
      });

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });

      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes(
            'dock-state restore exceeded its 5000ms bound; the agents panel and terminal start closed; a read that still lands reveals nothing; each level still unrestored is withheld from the view menu and the dock record, so a later reveal or toggle still publishes',
          ),
        ),
      ).toBe(true);
      expect(viewMenuStates).not.toContainEqual({
        terminalVisible: false,
        wideIntent: { terminalVisible: false },
      });
      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });

      await act(async () => {
        pushLiveThreads([
          makeThread({ threadId: 't1' }),
          makeThread({ threadId: 't2', createdAt: 2, lastActivityAt: 2 }),
        ]);
      });

      expect(screen.queryByTestId('agents-column')).not.toBeNull();
      expect(viewMenuStates).toContainEqual({
        agentPanelVisible: true,
        wideIntent: { agentPanelVisible: true },
      });
      expect(viewMenuStates).not.toContainEqual({
        terminalVisible: false,
        wideIntent: { terminalVisible: false },
      });

      await act(async () => {
        hungDockState.resolve({ terminalVisible: true, agentPanelVisible: false });
      });

      expect(viewMenuStates).not.toContainEqual({
        terminalVisible: true,
        wideIntent: { terminalVisible: true },
      });
      expect(screen.queryByTestId('agents-column')).not.toBeNull();
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });

  test('desktop: a failed dock-state restore settles without writing the un-restored defaults', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failingDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => failingDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      renderWithI18n(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});

      await act(async () => {
        failingDockState.reject(new Error('dock-state ipc failed'));
      });

      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[0]).includes(
            'dock-state restore failed; the agents panel and terminal start closed without their saved state applied;',
          ),
        ),
      ).toBe(true);
      expect(viewMenuStates).toContainEqual({ terminalPlacement: 'bottom' });
      expect(viewMenuStates).not.toContainEqual({
        terminalVisible: false,
        wideIntent: { terminalVisible: false },
      });
      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });

      await act(async () => {
        paneVisibilityStore.request('agents', true);
      });

      expect(viewMenuStates).toContainEqual({
        agentPanelVisible: true,
        wideIntent: { agentPanelVisible: true },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('desktop: a panel opened and closed before an ABANDONED settle publishes the closed level, and the untouched terminal level stays withheld', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hungDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => hungDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      renderWithI18n(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});

      await act(async () => {
        paneVisibilityStore.request('agents', true);
      });
      await act(async () => {
        paneVisibilityStore.request('agents', false);
      });
      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: true,
        wideIntent: { agentPanelVisible: true },
      });
      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });

      expect(viewMenuStates).toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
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

  test('desktop: a panel opened and closed before a REJECTED read publishes the closed level too', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failingDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => failingDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      renderWithI18n(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});

      await act(async () => {
        paneVisibilityStore.request('agents', true);
      });
      await act(async () => {
        paneVisibilityStore.request('agents', false);
      });
      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });

      await act(async () => {
        failingDockState.reject(new Error('dock-state ipc failed'));
      });

      expect(viewMenuStates).toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });
      expect(viewMenuStates).not.toContainEqual({
        terminalVisible: false,
        wideIntent: { terminalVisible: false },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('desktop: a rejection landing after the force-settle deadline does not re-gate later levels', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const hungDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => hungDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      renderWithI18n(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });

      await act(async () => {
        paneVisibilityStore.request('agents', true);
      });

      expect(viewMenuStates).toContainEqual({
        agentPanelVisible: true,
        wideIntent: { agentPanelVisible: true },
      });

      const lateRejection = new Error('dock-state ipc failed after the deadline');
      await act(async () => {
        hungDockState.reject(lateRejection);
      });

      expect(
        errorSpy.mock.calls.some(
          (call) =>
            String(call[0]).includes('dock-state restore failed') && call[1] === lateRejection,
        ),
      ).toBe(true);

      await act(async () => {
        paneVisibilityStore.request('agents', false);
      });

      expect(viewMenuStates).toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test('desktop: a toggle during a pending dock restore survives the force-settle deadline with the toggled level', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hungDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => hungDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      renderWithI18n(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});

      await act(async () => {
        paneVisibilityStore.request('agents', true);
      });

      expect(screen.queryByTestId('agents-column')).not.toBeNull();
      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: true,
        wideIntent: { agentPanelVisible: true },
      });

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });

      expect(screen.queryByTestId('agents-column')).not.toBeNull();
      expect(viewMenuStates).toContainEqual({
        agentPanelVisible: true,
        wideIntent: { agentPanelVisible: true },
      });
      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });

  test('desktop: a toggle during a pending dock restore survives a restore rejection with the toggled level', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failingDockState = Promise.withResolvers<DockStatePayload>();
    const viewMenuStates: Array<Record<string, unknown>> = [];
    installDesktopBridge(() => failingDockState.promise, {
      onViewMenuStateChanged: (state) => viewMenuStates.push(state),
    });

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      renderWithI18n(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});

      await act(async () => {
        paneVisibilityStore.request('agents', true);
      });

      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: true,
        wideIntent: { agentPanelVisible: true },
      });

      await act(async () => {
        failingDockState.reject(new Error('dock-state ipc failed'));
      });

      expect(screen.queryByTestId('agents-column')).not.toBeNull();
      expect(viewMenuStates).toContainEqual({
        agentPanelVisible: true,
        wideIntent: { agentPanelVisible: true },
      });
      expect(viewMenuStates).not.toContainEqual({
        agentPanelVisible: false,
        wideIntent: { agentPanelVisible: false },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('desktop: an on-time dock restore clears the deadline so no late bound-exceeded warn fires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deferred = Promise.withResolvers<DockStatePayload>();
    installDesktopBridge(() => deferred.promise);

    try {
      await Promise.all([import('./SessionsHost'), import('./acp/AgentThreadClientBinder')]);
      renderWithI18n(
        <TooltipProvider>
          <EditorPane />
        </TooltipProvider>,
      );
      await act(async () => {});
      expect(storeListeners.size).toBeGreaterThanOrEqual(6);

      await act(async () => {
        deferred.resolve({ terminalVisible: false, agentPanelVisible: true });
      });

      expect(screen.queryByTestId('agents-column')).not.toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });

      expect(
        warnSpy.mock.calls.some((call) => String(call[0]).includes('exceeded its 5000ms bound')),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });
});
