import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useState, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ChatLaunches } from '@/lib/acp/chat-launch';
import { passageAttachment } from '@/lib/acp/passage-attachment';
import type { RegisteredAgent } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import type { OkDesktopBridge, OkTerminalDockState } from '@/lib/desktop-bridge-types';
import { toast } from '@/lib/toast';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { requestActiveTerminalInput } from './handoff/terminal-input-events';
import type { AgentThreadLaunchDetail } from './handoff/thread-launch-events';
import { tabTitles } from './sessions-host-tabs.test-helper';

vi.doMock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activePath: null, activeTarget: null, systemProvider: null }),
}));

const composers = { ready: true, listeners: new Set<() => void>() };

function setComposersReady(ready: boolean): void {
  composers.ready = ready;
  for (const listener of composers.listeners) listener();
}

function subscribeComposers(listener: () => void): () => void {
  composers.listeners.add(listener);
  return () => composers.listeners.delete(listener);
}

vi.doMock('@/components/acp/ThreadView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/ThreadView')>();
  return {
    ...actual,
    ThreadView: ({ info, active }: { info: ThreadInfo; active: boolean }) => {
      const composerReady = useSyncExternalStore(subscribeComposers, () => composers.ready);
      if (launchRosterIsHeld && info.archived !== true)
        return <actual.ThreadView info={info} active={active} />;
      return (
        <div
          data-testid="thread-view"
          data-thread-id={info.threadId}
          data-archived={String(info.archived === true)}
          data-active={String(active)}
        >
          {composerReady ? <textarea data-testid="agent-thread-composer" /> : null}
        </div>
      );
    },
  };
});

const ACME = { source: 'registry', id: 'acme-agent', name: 'Acme' } as const;
let registeredAgents: readonly RegisteredAgent[] = [ACME];

vi.doMock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    useRegisteredAgents: () => registeredAgents,
    useDefaultRegisteredAgent: () => null,
    getDefaultRegisteredAgent: () => null,
    registerAgent: () => {},
    hydrateRegisteredAgentMeta: () => {},
  };
});

const launchAgentThread = vi.fn<typeof import('@/lib/acp/launch-agent-thread').launchAgentThread>(
  async () => 'started',
);
let launchRosterIsHeld = false;
vi.doMock('@/lib/acp/launch-agent-thread', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/launch-agent-thread')>();
  return {
    ...actual,
    launchAgentThread,
    hasInflightThreadLaunch: () => launchRosterIsHeld && launchAgentThread.mock.calls.length > 0,
  };
});

vi.doMock('@/lib/data/resource', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/data/resource')>();
  return {
    ...actual,
    useResourceQuery: () => ({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      refetch: () => Promise.resolve(),
    }),
  };
});

vi.doMock('@/lib/restore-settle-timeout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/restore-settle-timeout')>();
  return { ...actual, RESTORE_SETTLE_TIMEOUT_MS: 60_000 };
});

const { SessionsHost } = await import('./SessionsHost');
const { createChatLaunches } = await import('@/lib/acp/chat-launch');
const { createThreadLaunchQueue } = await import('@/lib/acp/thread-launch-queue');

type SavedAgentsOrder = NonNullable<OkTerminalDockState['agents']>;
type DockWrite = {
  surface: string;
  order?: string[];
  activeKey?: string | null;
  split?: { first: string; second: string };
};

const realWebSocket = globalThis.WebSocket;
let sentFrames: Array<Record<string, unknown>> = [];

class FakeThreadSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: unknown = null;
  onclose: unknown = null;
  onerror: unknown = null;
  constructor() {
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string): void {
    sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
}

function archivedChat(threadId: string, title: string, createdAt: number): ThreadInfo {
  return {
    threadId,
    agent: { id: 'acme-agent', name: 'Acme', source: 'registry' },
    title,
    status: 'exited',
    createdAt,
    lastActivityAt: createdAt,
    lastSeq: 4,
    modes: null,
    configOptions: null,
    archived: true,
  };
}

function deliverRoster(threads: ThreadInfo[]): void {
  act(() => {
    getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'threads', threads }));
  });
}

function relaunchedBridge(dockState: () => Promise<Partial<OkTerminalDockState>>) {
  const setDockState = vi.fn((_write: DockWrite) => ({ ok: true as const }));
  const bridge = {
    terminal: {
      getDockState: () =>
        dockState().then((state) => ({
          terminalVisible: false,
          agentPanelVisible: true,
          ...state,
        })),
      setDockState,
    },
    editor: { notifyViewMenuStateChanged: () => {} },
  } as unknown as OkDesktopBridge;
  return { bridge, setDockState };
}

function AgentsPanel({
  bridge,
  initialVisible = true,
  threadLaunch = null,
  chatLaunches: givenLaunches,
}: {
  bridge: OkDesktopBridge | null;
  initialVisible?: boolean;
  threadLaunch?: AgentThreadLaunchDetail | null;
  chatLaunches?: ChatLaunches;
}) {
  const [chatLaunches] = useState(() => {
    const launches =
      givenLaunches ?? createChatLaunches({ queue: createThreadLaunchQueue(() => undefined) });
    if (threadLaunch !== null) launches.request(threadLaunch);
    return launches;
  });
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(initialVisible);
  return (
    <TooltipProvider>
      <div ref={setContainer} style={{ width: 420, height: 900, display: 'flex' }} />
      <SessionsHost
        surface="agents-panel"
        bridge={bridge}
        visible={visible}
        chatLaunches={chatLaunches}
        agentsVisibilityRestoreSettled
        onVisibleChange={setVisible}
        installedClis={{}}
        container={container}
        isShowing={container != null}
        onRequestEditorFocus={() => {}}
      />
    </TooltipProvider>
  );
}

describe('SessionsHost — launch notices', () => {
  const ALREADY_STARTING = 'Already starting a chat with this agent — try again in a moment.';
  const LAUNCH_INTENT: AgentThreadLaunchDetail = {
    agent: { source: 'registry', id: 'claude-acp' },
    prompt: 'the words I just typed',
    documentPath: null,
    titleHint: null,
    attachments: null,
  };
  const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;

  beforeEach(() => {
    sentFrames = [];
    launchRosterIsHeld = true;
    launchAgentThread.mockReset().mockResolvedValue('started');
    localStorage.clear();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    getAgentThreadClient().setUrl('ws://relaunch.test/collab/thread');
    renderWithI18n(<BaseToaster />);
  });

  afterEach(() => {
    launchRosterIsHeld = false;
    act(() => toast.clearAll());
    cleanup();
    getAgentThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
    registeredAgents = [ACME];
  });

  async function mountLaunchPanel({
    initialVisible = true,
    threadLaunch = null,
  }: {
    initialVisible?: boolean;
    threadLaunch?: AgentThreadLaunchDetail | null;
  } = {}) {
    renderWithI18n(
      <AgentsPanel bridge={null} initialVisible={initialVisible} threadLaunch={threadLaunch} />,
    );
    await act(async () => {});
    deliverRoster([]);
  }

  async function expectLaunchError() {
    await waitFor(() =>
      expect(shownNotices().filter(({ type }) => type === 'error')).toEqual([
        { type: 'error', title: ALREADY_STARTING, description: null },
      ]),
    );
  }

  function expectRetryForCollision() {
    expect(screen.queryByText("Couldn't start the agent thread.")).toBeNull();
    expect(screen.queryByText('Starting the agent…')).toBeNull();
    const warning = within(screen.getByTestId('sessions-dock-launch-deduped'));
    expect(warning.getByText(ALREADY_STARTING)).toBeVisible();
    return warning.getByRole('button', { name: 'Try again' });
  }

  test('a deduped Ask AI launch reports that the prompt was not sent', async () => {
    launchAgentThread.mockResolvedValue('deduped');
    await mountLaunchPanel({ initialVisible: false });

    await act(async () => {
      requestActiveTerminalInput('fix this lint error', { submit: true, target: 'agents' });
    });

    await expectLaunchError();
    expect(expectRetryForCollision()).toBeVisible();
  });

  test('Send from the Ask AI box with no chat open starts one carrying the passage card, and Add to draft stages it instead', async () => {
    const card = passageAttachment(
      {
        surface: 'wysiwyg',
        documentPath: 'guides/setup.md',
        markdown: 'Install the CLI first.',
        charLen: 22,
        lineCount: 1,
      },
      { text: 'Why first?', mentions: [] },
    );
    await mountLaunchPanel();
    await waitFor(() =>
      expect(launchAgentThread).toHaveBeenCalledWith(
        expect.objectContaining({ entryPoint: 'seed' }),
      ),
    );
    launchAgentThread.mockClear();

    await act(async () => {
      requestActiveTerminalInput('fallback paste', {
        submit: true,
        target: 'agents',
        passage: card,
      });
    });
    await act(async () => {
      requestActiveTerminalInput('fallback paste', {
        submit: false,
        target: 'agents',
        passage: card,
      });
    });

    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(2));
    const [sent, staged] = launchAgentThread.mock.calls.map(([request]) => request);
    expect(sent).toMatchObject({ attachments: [card] });
    expect(sent?.prompt).toBeUndefined();
    expect(sent?.stageDraft).toBeUndefined();
    expect(staged).toMatchObject({ stageDraft: { attachments: [card] } });
    expect(staged?.attachments).toBeUndefined();
  });

  test('a deduped launch does not hide the tracked launch failure', async () => {
    const tracked = Promise.withResolvers<'failed'>();
    onTestFinished(() => tracked.resolve('failed'));
    launchAgentThread
      .mockImplementationOnce(() => tracked.promise)
      .mockResolvedValueOnce('deduped');
    await mountLaunchPanel();
    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));

    await act(async () => {
      requestActiveTerminalInput('fix this lint error', { submit: true, target: 'agents' });
    });

    await expectLaunchError();
    expect(screen.getByText('Starting the agent…')).toBeVisible();
    await act(async () => tracked.resolve('failed'));

    expect(await screen.findByText("Couldn't start the agent thread.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  test('reports a collision rather than eating the typed prompt', async () => {
    registeredAgents = [CLAUDE];
    launchAgentThread.mockResolvedValue('deduped');
    await mountLaunchPanel({ threadLaunch: LAUNCH_INTENT });

    await expectLaunchError();
  });

  test('a launch that starts says nothing', async () => {
    registeredAgents = [CLAUDE];
    const read = recordLiveRegions();
    const writes = () =>
      read().flatMap(({ kind, element, state }) =>
        kind === 'write' && element.matches('[data-slot="toast-viewport"]') && state.text
          ? [state.text]
          : [],
      );
    const title = 'Known launch error';
    const id = toast.show({ title, tone: 'error' });
    await waitFor(() => expect(writes()).toEqual([title]));
    act(() => toast.clear(id));
    await waitFor(() => expect(shownNotices()).toEqual([]));

    await mountLaunchPanel({ threadLaunch: LAUNCH_INTENT });

    expect(launchAgentThread).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([title]);
  });

  test('a chat sent while an empty panel waits for an agent starts alone once an agent is set up', async () => {
    registeredAgents = [];
    const pending = Promise.withResolvers<'started'>();
    onTestFinished(() => pending.resolve('started'));
    launchAgentThread.mockImplementation(() => pending.promise);
    const launches = createChatLaunches({ queue: createThreadLaunchQueue(() => undefined) });
    const panel = () => <AgentsPanel bridge={null} chatLaunches={launches} />;
    const view = renderWithI18n(panel());
    await act(async () => {});
    deliverRoster([]);
    await act(async () => {});
    expect(launchAgentThread).not.toHaveBeenCalled();

    act(() => launches.request(LAUNCH_INTENT));
    expect(launchAgentThread).toHaveBeenCalledTimes(1);
    registeredAgents = [CLAUDE];
    view.rerender(panel());
    await act(async () => {});

    expect(launchAgentThread.mock.calls.map(([request]) => request.prompt)).toEqual([
      'the words I just typed',
    ]);
  });

  test('a failed automatic launch offers a retry', async () => {
    registeredAgents = [CLAUDE];
    launchAgentThread.mockResolvedValueOnce('failed').mockResolvedValueOnce('deduped');
    await mountLaunchPanel();

    expect(await screen.findByText("Couldn't start the agent thread.")).toBeVisible();
    await page.getByRole('button', { name: 'Try again' }).click();

    await expectLaunchError();
    const retry = expectRetryForCollision();
    await waitFor(() => expect(document.activeElement).toBe(retry));
  });
});

function threadViews(): Array<{ threadId: string; archived: string; active: string }> {
  return screen.queryAllByTestId('thread-view').map((node) => ({
    threadId: node.getAttribute('data-thread-id') ?? '',
    archived: node.getAttribute('data-archived') ?? '',
    active: node.getAttribute('data-active') ?? '',
  }));
}

function shownChatIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[role="tabpanel"][data-session-id]')]
    .filter((panel) => !panel.hidden && !panel.inert)
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
    .map((panel) => panel.dataset.sessionId ?? '');
}

function selectedTabTitle(): string {
  const tab = screen.getByRole('tab', { selected: true });
  return tab.querySelector('[data-tab-title]')?.textContent ?? tab.textContent ?? '';
}

function composerOf(threadId: string): HTMLElement {
  const composer = document.querySelector<HTMLElement>(
    `[role="tabpanel"][data-session-id="${threadId}"] [data-testid="agent-thread-composer"]`,
  );
  if (composer === null) throw new Error(`no composer for ${threadId}`);
  return composer;
}

function agentsWrites(setDockState: { mock: { calls: Array<[DockWrite]> } }): DockWrite[] {
  return setDockState.mock.calls.map(([call]) => call).filter((call) => call.surface === 'agents');
}

function lastAgentsWrite(setDockState: { mock: { calls: Array<[DockWrite]> } }): DockWrite {
  const write = setDockState.mock.calls
    .map(([call]) => call)
    .filter((call) => call.surface === 'agents')
    .at(-1);
  if (write === undefined) throw new Error('the agents panel saved nothing');
  return write;
}

function subscribedThreadIds(): unknown[] {
  return sentFrames.filter((frame) => frame.op === 'subscribe').map((frame) => frame.threadId);
}

const liveChat = (threadId: string, title: string, createdAt: number): ThreadInfo => ({
  ...archivedChat(threadId, title, createdAt),
  status: 'ready',
  archived: false,
});

const ALPHA = archivedChat('thread-alpha', 'Alpha', 1);
const BETA = archivedChat('thread-beta', 'Beta', 2);
const CLOSED_BEFORE_QUIT = archivedChat('thread-closed', 'Closed before quit', 3);
const SAVED: SavedAgentsOrder = {
  order: ['thread-beta', 'thread-deleted', 'thread-alpha'],
  activeKey: 'thread-alpha',
};

describe('SessionsHost: agents panel after a desktop relaunch', () => {
  beforeEach(() => {
    sentFrames = [];
    launchAgentThread.mockReset();
    composers.ready = true;
    localStorage.clear();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    getAgentThreadClient().setUrl('ws://relaunch.test/collab/thread');
  });

  afterEach(() => {
    cleanup();
    getAgentThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
  });

  test('reopens the chats that were open at quit, in their saved order, with the saved active chat', async () => {
    const { bridge } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA, CLOSED_BEFORE_QUIT]);

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    await waitFor(() =>
      expect(threadViews()).toContainEqual({
        threadId: 'thread-alpha',
        archived: 'true',
        active: 'true',
      }),
    );
    expect(new Set(subscribedThreadIds())).toEqual(new Set(['thread-alpha', 'thread-beta']));
    expect(launchAgentThread).not.toHaveBeenCalled();
  });

  test('restores the saved chats when the roster lands before the saved order is read', async () => {
    const savedOrder = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedOrder.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA, CLOSED_BEFORE_QUIT]);
    await act(async () => {
      savedOrder.resolve({ agents: SAVED });
    });

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    expect(launchAgentThread).not.toHaveBeenCalled();
  });

  test('keeps the saved active chat when the roster arrives after the reload hold on the active tab expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bridge } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    deliverRoster([ALPHA, BETA]);
    await act(async () => {});
    await act(async () => {});

    expect(tabTitles()).toEqual(['Beta', 'Alpha']);
    expect(threadViews().filter((view) => view.active === 'true')).toEqual([
      { threadId: 'thread-alpha', archived: 'true', active: 'true' },
    ]);
  });

  test('a restored chat the user closes stays closed when the roster arrives again', async () => {
    const { bridge } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([ALPHA, BETA]);
    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));

    act(() => {
      getAgentThreadClient().closeThread('thread-beta');
    });
    await waitFor(() => expect(tabTitles()).toEqual(['Alpha']));

    deliverRoster([ALPHA, BETA]);
    await act(async () => {});

    expect(tabTitles()).toEqual(['Alpha']);
  });

  test('never saves an empty chat order while the restored chats are still arriving', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    const agentsWrites = setDockState.mock.calls
      .map(([write]) => write)
      .filter((write) => write.surface === 'agents');
    expect(agentsWrites.at(-1)).toEqual({
      surface: 'agents',
      order: ['thread-beta', 'thread-alpha'],
      activeKey: 'thread-alpha',
    });
    expect(agentsWrites.filter((write) => write.order?.length === 0)).toEqual([]);
  });

  test('shows the two chats that were shown together at quit, with the saved one focused', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({
      agents: { ...SAVED, split: { first: 'thread-beta', second: 'thread-alpha' } },
    }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
    await waitFor(() =>
      expect(lastAgentsWrite(setDockState)).toEqual({
        surface: 'agents',
        order: ['thread-beta', 'thread-alpha'],
        activeKey: 'thread-alpha',
        split: { first: 'thread-beta', second: 'thread-alpha' },
      }),
    );
  });

  test('saves the two chats shown together, and forgets them when the split closes', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([ALPHA, BETA]);
    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    expect(shownChatIds()).toEqual(['thread-alpha']);

    await userEvent.click(screen.getByRole('tab', { name: /Beta/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-alpha', 'thread-beta']));
    await waitFor(() =>
      expect(lastAgentsWrite(setDockState).split).toEqual({
        first: 'thread-alpha',
        second: 'thread-beta',
      }),
    );

    await userEvent.click(screen.getByRole('tab', { name: /Beta/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Close split view' }));

    await waitFor(() => expect(shownChatIds()).toHaveLength(1));
    await waitFor(() => expect(lastAgentsWrite(setDockState)).not.toHaveProperty('split'));
  });

  const BETA_LIVE = liveChat('thread-beta', 'Beta', 2);
  const ALPHA_LIVE = liveChat('thread-alpha', 'Alpha', 1);
  const SAVED_PAIR: SavedAgentsOrder = {
    order: ['thread-alpha', 'thread-beta'],
    activeKey: 'thread-alpha',
    split: { first: 'thread-beta', second: 'thread-alpha' },
  };

  test('shows the saved pair, and moves the cursor to the saved chat, when both were open before the layout was read', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta']));
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    await waitFor(() => composerOf('thread-beta'));
    act(() => composerOf('thread-beta').focus());
    expect(document.activeElement).toBe(composerOf('thread-beta'));

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
    await waitFor(() => expect(document.activeElement).toBe(composerOf('thread-alpha')));
  });

  test('keeps the saved pair and moves the cursor when the app had put it in a chat the pair leaves out', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge, setDockState } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE, GAMMA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Gamma'));
    await waitFor(() => composerOf('thread-gamma'));
    act(() => composerOf('thread-gamma').focus());

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
    await waitFor(() => expect(document.activeElement).toBe(composerOf('thread-alpha')));
    await waitFor(() =>
      expect(lastAgentsWrite(setDockState).split).toEqual({
        first: 'thread-beta',
        second: 'thread-alpha',
      }),
    );
  });

  test('keeps a chat the person clicked into in front when the saved pair leaves it out', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE, GAMMA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Gamma'));
    await waitFor(() => composerOf('thread-gamma'));
    await userEvent.click(composerOf('thread-gamma'));

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

    expect(shownChatIds()).toEqual(['thread-gamma']);
    expect(selectedTabTitle()).toBe('Gamma');
    expect(document.activeElement).toBe(composerOf('thread-gamma'));
  });

  test('selects the saved chat once the layout is read when the chats were already open, and moves the cursor there', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    await waitFor(() => composerOf('thread-beta'));
    act(() => composerOf('thread-beta').focus());

    await act(async () => {
      savedLayout.resolve({
        agents: { order: ['thread-alpha', 'thread-beta'], activeKey: 'thread-alpha' },
      });
    });

    await waitFor(() => expect(selectedTabTitle()).toBe('Alpha'));
    await waitFor(() => expect(document.activeElement).toBe(composerOf('thread-alpha')));
  });

  test('keeps a chat the person is typing in front when the saved chat has to be reopened from history', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([ALPHA, BETA, GAMMA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Gamma'));
    await waitFor(() => composerOf('thread-gamma'));
    await userEvent.type(composerOf('thread-gamma'), 'Draft');

    await act(async () => {
      savedLayout.resolve({
        agents: {
          order: ['thread-alpha', 'thread-beta', 'thread-gamma'],
          activeKey: 'thread-alpha',
          split: { first: 'thread-beta', second: 'thread-alpha' },
        },
      });
    });

    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta', 'Gamma']));
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(shownChatIds()).toEqual(['thread-gamma']);
    expect(selectedTabTitle()).toBe('Gamma');
    expect(document.activeElement).toBe(composerOf('thread-gamma'));
  });

  test('keeps the saved pair, with the chat in front, when the person types in one of its chats as the layout is applied', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    await waitFor(() => composerOf('thread-beta'));
    act(() => composerOf('thread-beta').focus());

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
      for (let hop = 0; hop < 50; hop += 1) await Promise.resolve();
      composerOf('thread-beta').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }),
      );
    });

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Beta');
    expect(document.activeElement).toBe(composerOf('thread-beta'));
  });

  test('does not count a modifier press or a Tab out of a chat the app put the cursor in as using it', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    await waitFor(() => composerOf('thread-beta'));
    act(() => composerOf('thread-beta').focus());
    await userEvent.keyboard('{Shift}');
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement?.closest('[role="tabpanel"]') ?? null).toBeNull();

    await act(async () => {
      savedLayout.resolve({
        agents: { order: ['thread-alpha', 'thread-beta'], activeKey: 'thread-alpha' },
      });
    });

    await waitFor(() => expect(selectedTabTitle()).toBe('Alpha'));
  });

  test.each([
    {
      entry: 'moves into it with Tab',
      enter: async () => {
        act(() => screen.getByTestId('agent-thread-history').focus());
        await userEvent.keyboard('{Tab}');
        expect(document.activeElement?.closest('[data-session-id="thread-beta"]')).not.toBeNull();
      },
    },
    {
      entry: 'pastes into it from the app menu',
      enter: async () => {
        act(() => {
          composerOf('thread-beta').dispatchEvent(
            new InputEvent('beforeinput', {
              inputType: 'insertFromPaste',
              bubbles: true,
              cancelable: true,
            }),
          );
        });
      },
    },
  ])(
    'keeps a chat in front when the person $entry before the layout is read',
    async ({ enter }) => {
      const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
      const { bridge } = relaunchedBridge(() => savedLayout.promise);
      renderWithI18n(<AgentsPanel bridge={bridge} />);
      await act(async () => {});
      deliverRoster([BETA_LIVE, ALPHA_LIVE]);
      await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
      await waitFor(() => composerOf('thread-beta'));
      await enter();

      await act(async () => {
        savedLayout.resolve({
          agents: { order: ['thread-alpha', 'thread-beta'], activeKey: 'thread-alpha' },
        });
      });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });

      expect(selectedTabTitle()).toBe('Beta');
    },
  );

  test("moves the cursor to the saved chat when the app had left it on another chat's tab while the chats load", async () => {
    composers.ready = false;
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Beta/ })),
    );

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    act(() => setComposersReady(true));

    await waitFor(() => expect(document.activeElement).toBe(composerOf('thread-alpha')));
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('keeps the saved pair when a chat started while the layout is read is turned down', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    launchAgentThread.mockResolvedValueOnce('failed');
    await userEvent.click(screen.getByTestId('terminal-new-chat'));
    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('selects the saved chat when the chat list arrives after a slow reconnect and its partner is gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bridge } = relaunchedBridge(async () => ({
      agents: {
        order: ['thread-alpha', 'thread-beta'],
        activeKey: 'thread-alpha',
        split: { first: 'thread-deleted', second: 'thread-alpha' },
      },
    }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await act(async () => {});
    await act(async () => {});

    expect(shownChatIds()).toEqual(['thread-alpha']);
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('shows the saved chat on its own when its partner is gone and the chats were open before the layout was read', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));

    await act(async () => {
      savedLayout.resolve({
        agents: {
          order: ['thread-alpha', 'thread-beta'],
          activeKey: 'thread-alpha',
          split: { first: 'thread-deleted', second: 'thread-alpha' },
        },
      });
    });

    await waitFor(() => expect(selectedTabTitle()).toBe('Alpha'));
    expect(shownChatIds()).toEqual(['thread-alpha']);
  });

  test('a chat started while the saved layout is read stays in front', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));

    launchAgentThread.mockImplementationOnce(async (request) => {
      request.onCreated?.(GAMMA_LIVE);
      return 'started';
    });
    await userEvent.click(screen.getByTestId('terminal-new-chat'));
    deliverRoster([BETA_LIVE, ALPHA_LIVE, GAMMA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Gamma'));

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });
    await act(async () => {});

    expect(shownChatIds()).toEqual(['thread-gamma']);
    expect(selectedTabTitle()).toBe('Gamma');
  });

  test('saves a chat started after the saved layout could not be read', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const { bridge, setDockState } = relaunchedBridge(() =>
      Promise.reject(new Error('dock state unreadable')),
    );
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    expect(agentsWrites(setDockState)).toEqual([]);

    launchAgentThread.mockImplementationOnce(async (request) => {
      request.onCreated?.(GAMMA_LIVE);
      return 'started';
    });
    await userEvent.click(screen.getByTestId('terminal-new-chat'));
    deliverRoster([BETA_LIVE, ALPHA_LIVE, GAMMA_LIVE]);

    await waitFor(() =>
      expect(lastAgentsWrite(setDockState)).toEqual({
        surface: 'agents',
        order: ['thread-alpha', 'thread-beta', 'thread-gamma'],
        activeKey: 'thread-gamma',
      }),
    );
  });

  test('shows the saved pair when the chat list arrives after a slow reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bridge } = relaunchedBridge(async () => ({ agents: SAVED_PAIR }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await act(async () => {});
    await act(async () => {});

    expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']);
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('never saves an order that leaves out a chat of the saved pair while it comes back', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({ agents: SAVED_PAIR }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA_LIVE, BETA]);

    await waitFor(() =>
      expect(lastAgentsWrite(setDockState).split).toEqual({
        first: 'thread-beta',
        second: 'thread-alpha',
      }),
    );
    expect(
      agentsWrites(setDockState).filter(
        (write) => !(write.order?.includes('thread-alpha') && write.order.includes('thread-beta')),
      ),
    ).toEqual([]);
  });

  test('a split made while the saved layout is read keeps its chats and focus', async () => {
    const GAMMA = liveChat('thread-gamma', 'Gamma', 3);
    const DELTA = liveChat('thread-delta', 'Delta', 4);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([GAMMA, DELTA, ALPHA]);
    await waitFor(() => expect(tabTitles()).toEqual(['Gamma', 'Delta']));
    await userEvent.click(screen.getByRole('tab', { name: /Gamma/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-delta', 'thread-gamma']));

    await act(async () => {
      savedLayout.resolve({ agents: { order: ['thread-alpha'], activeKey: 'thread-alpha' } });
    });

    await waitFor(() => expect(tabTitles()).toContain('Alpha'));
    await act(async () => {});
    expect(shownChatIds()).toEqual(['thread-delta', 'thread-gamma']);
    expect(selectedTabTitle()).toBe('Gamma');
  });

  test('shows the saved chat on its own when the other chat of its pair is gone, and keeps other chats open', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({
      agents: {
        order: ['thread-beta', 'thread-deleted', 'thread-alpha'],
        activeKey: 'thread-alpha',
        split: { first: 'thread-deleted', second: 'thread-alpha' },
      },
    }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    await waitFor(() =>
      expect(lastAgentsWrite(setDockState)).toEqual({
        surface: 'agents',
        order: ['thread-beta', 'thread-alpha'],
        activeKey: 'thread-alpha',
      }),
    );
    expect(shownChatIds()).toEqual(['thread-alpha']);
  });

  test('a browser shows the pair it saved after the panel reloads', async () => {
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta']));
    await userEvent.click(screen.getByRole('tab', { name: /Alpha/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    await userEvent.click(screen.getByRole('tab', { name: /Beta/ }));
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));

    cleanup();
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Beta');
  });

  test('a browser keeps a closed split closed after the panel reloads', async () => {
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta']));
    await userEvent.click(screen.getByRole('tab', { name: /Alpha/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    await userEvent.click(screen.getByRole('tab', { name: /Alpha/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Close split view' }));
    await waitFor(() => expect(shownChatIds()).toHaveLength(1));
    const shownAtClose = shownChatIds();

    cleanup();
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);

    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta']));
    await act(async () => {});
    expect(shownChatIds()).toEqual(shownAtClose);
  });

  test('a browser shows the two chats it saved together', async () => {
    localStorage.setItem(
      'ok-agent-session-order-v1',
      JSON.stringify({ ...SAVED, split: { first: 'thread-beta', second: 'thread-alpha' } }),
    );
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('a browser reopens the chats saved before its server restarted', async () => {
    localStorage.setItem('ok-agent-session-order-v1', JSON.stringify(SAVED));
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA, CLOSED_BEFORE_QUIT]);

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    expect(launchAgentThread).not.toHaveBeenCalled();
  });

  test('starts a blank chat when no chat was open at quit', async () => {
    const { bridge } = relaunchedBridge(async () => ({}));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));
    expect(screen.queryAllByRole('tab')).toEqual([]);
    expect(subscribedThreadIds()).toEqual([]);
  });

  test('starts a blank chat when every saved chat is gone', async () => {
    const { bridge } = relaunchedBridge(async () => ({
      agents: { order: ['thread-deleted'], activeKey: 'thread-deleted' },
    }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA]);

    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));
    expect(screen.queryAllByRole('tab')).toEqual([]);
  });
});
