import type {
  NewChatSettingsDocument,
  ResolvedNewChatSettings,
} from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, type RenderResult, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  liveTerminalPaneAnswers,
  trackedTerminalPaneAnswers,
} from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { subscribeToSignInTerminalExits } from '@/components/handoff/sign-in-terminal-events';
import {
  requestTerminalCommandLaunch,
  requestTerminalLaunch,
} from '@/components/handoff/terminal-launch-events';
import { requestAgentThreadLaunch } from '@/components/handoff/thread-launch-events';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { _resetAppliedWindowView } from '@/lib/applied-window-report';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import { saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { __resetViewMenuStateForTests } from '@/lib/view-menu-state-store';
import { renderWithI18n } from '../../../../tests/foundation/render-with-i18n.test-helper';
import {
  type DesktopWindowFake,
  HOME_PLACES,
  installDesktopWindowBridge,
  MAIN_VIEWS,
} from './home-agents-dock-bridge.test-helper';

vi.doMock('@/components/acp/AgentThreadClientBinder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/AgentThreadClientBinder')>();
  return { ...actual, AgentThreadClientBinder: () => null };
});

vi.doMock('@/components/acp/ThreadView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/ThreadView')>();
  return {
    ...actual,
    ThreadView: ({ info }: { info: ThreadInfo }) => (
      // biome-ignore lint/a11y/useSemanticElements: stands in for the rich text composer
      <div
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        tabIndex={0}
        aria-label={`Composer ${info.threadId}`}
      />
    ),
  };
});

const ACME = { source: 'registry', id: 'acme-agent', name: 'Acme' } as const;
let registeredAgents: (typeof ACME)[] = [ACME];
const agentListeners = new Set<() => void>();

vi.doMock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    useRegisteredAgents: () => registeredAgents,
    getRegisteredAgentOptions: () => registeredAgents,
    subscribeToRegisteredAgents: (listener: () => void) => {
      agentListeners.add(listener);
      return () => agentListeners.delete(listener);
    },
    useDefaultRegisteredAgent: () => registeredAgents[0] ?? null,
    getDefaultRegisteredAgent: () => registeredAgents[0] ?? null,
    registerAgent: () => {},
    hydrateRegisteredAgentMeta: () => {},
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

const savedNewChats = vi.hoisted((): { read: (() => Promise<NewChatSettingsDocument>) | null } => ({
  read: null,
}));

vi.mock('@/settings/root/setting-reader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/settings/root/setting-reader')>();
  const readSettingValue: typeof actual.readSettingValue = (name, subject, signal) => {
    const read = name === 'agents.newChats' ? savedNewChats.read : null;
    return read === null
      ? actual.readSettingValue(name, subject, signal)
      : (read() as ReturnType<typeof actual.readSettingValue>);
  };
  return { ...actual, readSettingValue };
});

let openedSettingsPages: string[] | null = null;

vi.doMock('@/components/settings/settings-page-opener', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/settings/settings-page-opener')>();
  return {
    ...actual,
    useSettingsPageOpener: () => {
      const real = actual.useSettingsPageOpener();
      const recorded = openedSettingsPages;
      return recorded === null
        ? real
        : async (page: string) => {
            recorded.push(page);
          };
    },
  };
});

const terminalOpenedCalls: true[] = [];

vi.doMock('@/lib/terminal-telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/terminal-telemetry')>();
  return { ...actual, recordTerminalOpened: () => terminalOpenedCalls.push(true) };
});

const { HomeAgentChatPage } = await import('./HomeAgentChatPage');
const { LazySessionsHost } = await import('@/components/AgentsPanel');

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

function liveChat(threadId: string): ThreadInfo {
  return {
    threadId,
    agent: { id: ACME.id, name: ACME.name, source: ACME.source },
    title: ACME.name,
    status: 'spawning',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    archived: false,
  };
}

function receive(frame: Record<string, unknown>): void {
  act(() => {
    getAgentThreadClient().receiveServerFrame(JSON.stringify(frame));
  });
}

function homePage(mount: number, home: keyof typeof HOME_PLACES = 'home') {
  return (
    <TooltipProvider>
      <div key={mount} style={{ height: 800, width: 1200, display: 'flex' }}>
        <HomeAgentChatPage home={HOME_PLACES[home]}>
          <h1>Home</h1>
        </HomeAgentChatPage>
      </div>
    </TooltipProvider>
  );
}

async function openHome(threads: ThreadInfo[]): Promise<RenderResult> {
  const view = renderWithI18n(homePage(0));
  await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
  receive({ op: 'threads', threads });
  await answerHomeThenHostDockReads();
  return view;
}

async function answerHomeThenHostDockReads(): Promise<void> {
  await desktop.answerDockReads();
  await act(async () => {
    await LazySessionsHost.preload();
  });
  await desktop.answerDockReads();
}

function ready(info: ThreadInfo): ThreadInfo {
  return { ...info, status: 'ready', lastActivityAt: 5 };
}

function agentsPanel(): HTMLElement {
  const panel = document.querySelector<HTMLElement>('[data-agents-panel-mount]');
  if (panel === null) throw new Error('no agents panel mount');
  return panel;
}

async function expectChatPanelShown(threadId: string, moment: string): Promise<void> {
  await waitFor(() => expect(agentsPanel().inert, `agents panel inert ${moment}`).toBe(false));
  await expect
    .element(await screen.findByRole('textbox', { name: `Composer ${threadId}` }))
    .toBeVisible();
}

function chatTabs(): Array<{ chat: string | undefined; selected: boolean }> {
  return [...agentsPanel().querySelectorAll<HTMLElement>('[role="tab"][data-tab-id]')].map(
    (tab) => ({ chat: tab.dataset.tabId, selected: tab.getAttribute('aria-selected') === 'true' }),
  );
}

function loadPageAgain(): void {
  cleanup();
  getAgentThreadClient().setUrl(null);
  sentFrames = [];
  getAgentThreadClient().setUrl('ws://home-agents-dock.test/collab/thread');
}

function homeThreadClient() {
  return getAgentThreadClient(null, MAIN_VIEWS.home);
}

async function visitHomeWithChats(chats: ThreadInfo[]): Promise<RenderResult> {
  const visit = renderWithI18n(homePage(0));
  await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
  receive({ op: 'threads', threads: chats });
  await waitFor(() =>
    expect(chatTabs().map((tab) => tab.chat)).toEqual(chats.map((chat) => chat.threadId)),
  );
  await desktop.answerDockReads();
  return visit;
}

async function openHomePastRestoreDeadline(mount: number): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    renderWithI18n(homePage(mount));
    await act(async () => {
      vi.advanceTimersByTime(RESTORE_SETTLE_TIMEOUT_MS);
    });
    expect(
      warnSpy.mock.calls.some((call) =>
        String(call[0]).includes('[dock] Home dock-state restore exceeded'),
      ),
      'the Home restore deadline passed',
    ).toBe(true);
  } finally {
    vi.useRealTimers();
    warnSpy.mockRestore();
  }
}

let desktop: DesktopWindowFake;

function pressNewSessionShortcut(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'j',
    shiftKey: true,
    metaKey: isMacOS(),
    ctrlKey: !isMacOS(),
    cancelable: true,
    bubbles: true,
  });
  act(() => {
    document.body.dispatchEvent(event);
  });
  return event;
}

describe('Home agents dock in a desktop window', () => {
  beforeEach(() => {
    sentFrames = [];
    localStorage.clear();
    __resetLocalMenuActionBusForTests();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    desktop = installDesktopWindowBridge();
    getAgentThreadClient().setUrl('ws://home-agents-dock.test/collab/thread');
  });

  afterEach(() => {
    cleanup();
    homeThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
    vi.unstubAllGlobals();
    _resetAppliedWindowView();
    __resetLocalMenuActionBusForTests();
  });

  test('a Home chat panel closed while its chat is still open stays closed when the page loads again', async () => {
    await openHome([]);
    await desktop.answerDockReads();
    receive({ op: 'threads', threads: [liveChat('kept-chat')] });
    receive({ op: 'threads', threads: [ready(liveChat('kept-chat'))] });
    await expectChatPanelShown('kept-chat', 'before it is closed');
    act(() => emitLocalMenuAction('toggle-agent-panel'));
    await waitFor(() =>
      expect(agentsPanel().inert, 'agents panel inert after it is closed').toBe(true),
    );

    loadPageAgain();
    await openHome([ready(liveChat('kept-chat'))]);
    expect(getAgentThreadClient().getInitialRosterThreadIds()).toEqual(new Set(['kept-chat']));
    await desktop.answerDockReads();

    expect(agentsPanel().inert, 'agents panel inert after the page loads again').toBe(true);
    receive({ op: 'threads', threads: [ready(liveChat('kept-chat')), liveChat('new-chat')] });
    await expectChatPanelShown('new-chat', 'after a new chat starts');
  });

  test('a Home opened from a brain shows the level Home kept, not the brain level, once main shows Home', async () => {
    desktop.dockMemory.home.agentPanelVisible = true;
    desktop.dockMemory.brain.agentPanelVisible = false;
    desktop.reportView('brain');
    renderWithI18n(homePage(0));
    await desktop.answerDockReads();

    desktop.reportView('home');
    receive({ op: 'threads', threads: [ready(liveChat('kept-chat'))] });
    await desktop.answerDockReads();

    await waitFor(() =>
      expect(agentsPanel().inert, 'agents panel inert once main shows Home').toBe(false),
    );
    expect(desktop.dockMemory.brain.agentPanelVisible, 'the brain panel level').toBe(false);
  });

  test.each([
    { from: 'home', to: 'workspaceHome', fromName: 'This Mac Home', toName: 'a workspace Home' },
    { from: 'workspaceHome', to: 'home', fromName: 'a workspace Home', toName: 'This Mac Home' },
    {
      from: 'workspaceHome',
      to: 'otherWorkspaceHome',
      fromName: 'a workspace Home',
      toName: 'another workspace Home',
    },
  ] as const)(
    '$toName opened from $fromName shows its own kept level once main shows it, not the level $fromName kept',
    async ({ from, to }) => {
      desktop.dockMemory[to].agentPanelVisible = true;
      desktop.reportView(from);
      const firstVisit = renderWithI18n(homePage(0, from));
      await desktop.answerDockReads();
      expect(agentsPanel().inert, `agents panel inert on ${from}`).toBe(true);

      firstVisit.unmount();
      renderWithI18n(homePage(1, to));
      await desktop.answerDockReads();
      desktop.reportView(to);
      await desktop.answerDockReads();

      await waitFor(() =>
        expect(agentsPanel().inert, `agents panel inert once main shows ${to}`).toBe(false),
      );
      expect(desktop.dockMemory[from].agentPanelVisible, `the level ${from} kept`).not.toBe(true);
      expect(desktop.dockMemory[to].agentPanelVisible, `the level ${to} kept`).toBe(true);
    },
  );

  test('a Home returned to from settings selects the chat Home kept, and Home keeps it', async () => {
    const keptChats = { order: ['first-chat', 'second-chat'], activeKey: 'first-chat' };
    const keptTabs = [
      { chat: 'first-chat', selected: true },
      { chat: 'second-chat', selected: false },
    ];
    desktop.dockMemory.home.agentPanelVisible = true;
    desktop.dockMemory.home.agents = { ...keptChats, order: [...keptChats.order] };
    const firstVisit = renderWithI18n(homePage(0));
    await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
    receive({
      op: 'threads',
      threads: [ready(liveChat('first-chat')), ready(liveChat('second-chat'))],
    });
    await waitFor(() =>
      expect(chatTabs().map((tab) => tab.chat)).toEqual(['first-chat', 'second-chat']),
    );
    await desktop.answerDockReads();
    await waitFor(() => expect(chatTabs(), 'chat tabs before settings').toEqual(keptTabs));

    firstVisit.unmount();
    desktop.reportView('settings');
    renderWithI18n(homePage(1));
    await desktop.answerDockReads();
    desktop.reportView('home');
    await desktop.answerDockReads();

    await waitFor(() =>
      expect(agentsPanel().inert, 'agents panel inert once main shows Home').toBe(false),
    );
    await waitFor(() => expect(chatTabs(), 'chat tabs once main shows Home').toEqual(keptTabs));
    expect(desktop.dockMemory.home.agents, 'the chats Home kept').toEqual(keptChats);
  });

  test('a dock read that outlasts its bound leaves the panel closed and the kept level in place for the next load', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      desktop.dockMemory.home.agentPanelVisible = true;
      renderWithI18n(homePage(0));
      await vi.waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
      receive({ op: 'threads', threads: [ready(liveChat('kept-chat'))] });

      await act(async () => {
        vi.advanceTimersByTime(RESTORE_SETTLE_TIMEOUT_MS);
      });
      vi.useRealTimers();
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('[dock] Home dock-state restore exceeded'),
        ),
      ).toBe(true);
      await desktop.answerDockReads();

      expect(agentsPanel().inert, 'agents panel inert after the late read').toBe(true);
      expect(desktop.dockMemory.home.agentPanelVisible, 'the level Home kept').toBe(true);
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }

    loadPageAgain();
    await openHome([ready(liveChat('kept-chat'))]);

    await expectChatPanelShown('kept-chat', 'after the next load');
  });

  test('a panel opened on Home before main shows Home is kept for Home and out of the brain level', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      desktop.dockMemory.brain.agentPanelVisible = false;
      desktop.reportView('brain');
      renderWithI18n(homePage(0));
      await act(async () => {
        vi.advanceTimersByTime(RESTORE_SETTLE_TIMEOUT_MS);
      });
      vi.useRealTimers();

      act(() => emitLocalMenuAction('toggle-agent-panel'));
      await waitFor(() => expect(agentsPanel().inert).toBe(false));
      expect(desktop.dockMemory.brain.agentPanelVisible, 'the brain panel level').toBe(false);

      desktop.reportView('home');
      await desktop.answerDockReads();

      expect(agentsPanel().inert, 'agents panel inert once main shows Home').toBe(false);
      expect(desktop.dockMemory.home.agentPanelVisible, 'the level kept for Home').toBe(true);
      expect(desktop.dockMemory.brain.agentPanelVisible, 'the brain panel level').toBe(false);
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });

  test('a Home that main still does not show at the restore deadline lists its chats and leaves the settings chats alone', async () => {
    const chats = [ready(liveChat('first-chat')), ready(liveChat('second-chat'))];
    const settingsChats = { order: ['settings-chat'], activeKey: 'settings-chat' };
    desktop.dockMemory.settings.agents = { ...settingsChats, order: [...settingsChats.order] };
    const firstVisit = await visitHomeWithChats(chats);

    firstVisit.unmount();
    desktop.reportView('settings');
    const settingsThreadClient = getAgentThreadClient();
    onTestFinished(() => settingsThreadClient.setUrl(null));
    sentFrames = [];
    settingsThreadClient.setUrl('ws://home-agents-dock.test/collab/thread');
    await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
    receive({ op: 'threads', threads: chats });
    await openHomePastRestoreDeadline(1);
    await desktop.answerDockReads();
    act(() => emitLocalMenuAction('toggle-agent-panel'));

    await waitFor(() =>
      expect(agentsPanel().inert, 'agents panel inert after it is opened').toBe(false),
    );
    await waitFor(() =>
      expect(
        chatTabs()
          .map((tab) => tab.chat)
          .sort(),
        'chats listed after the deadline',
      ).toEqual(['first-chat', 'second-chat']),
    );
    expect(desktop.dockMemory.settings.agents, 'the settings chats').toEqual(settingsChats);
  });

  test('a Home that main shows only after the restore deadline selects the chat Home kept, and Home keeps it', async () => {
    const keptChats = { order: ['first-chat', 'second-chat'], activeKey: 'first-chat' };
    const keptTabs = [
      { chat: 'first-chat', selected: true },
      { chat: 'second-chat', selected: false },
    ];
    desktop.dockMemory.home.agentPanelVisible = true;
    desktop.dockMemory.home.agents = { ...keptChats, order: [...keptChats.order] };
    desktop.dockMemory.settings.agents = { order: ['second-chat'], activeKey: 'second-chat' };
    const firstVisit = await visitHomeWithChats([
      ready(liveChat('first-chat')),
      ready(liveChat('second-chat')),
    ]);
    await waitFor(() => expect(chatTabs(), 'chat tabs before settings').toEqual(keptTabs));

    firstVisit.unmount();
    desktop.reportView('settings');
    await openHomePastRestoreDeadline(1);
    await desktop.answerDockReads();
    desktop.reportView('home');
    await desktop.answerDockReads();

    await waitFor(() => expect(chatTabs(), 'chat tabs once main shows Home').toEqual(keptTabs));
    expect(desktop.dockMemory.home.agents, 'the chats Home kept').toEqual(keptChats);
  });

  test('a panel opened and closed while the dock read is in flight stays closed, and Home keeps it closed', async () => {
    desktop.dockMemory.home.agentPanelVisible = true;
    renderWithI18n(homePage(0));
    await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
    receive({ op: 'threads', threads: [ready(liveChat('kept-chat'))] });
    expect(agentsPanel().inert, 'agents panel inert before the read lands').toBe(true);

    act(() => emitLocalMenuAction('toggle-agent-panel'));
    await waitFor(() =>
      expect(agentsPanel().inert, 'agents panel inert after it is opened').toBe(false),
    );
    act(() => emitLocalMenuAction('toggle-agent-panel'));
    await waitFor(() =>
      expect(agentsPanel().inert, 'agents panel inert after it is closed').toBe(true),
    );
    expect(desktop.dockMemory.home.agentPanelVisible, 'the level Home kept so far').toBe(true);

    await desktop.answerDockReads();

    expect(agentsPanel().inert, 'agents panel inert after the read lands').toBe(true);
    expect(desktop.dockMemory.home.agentPanelVisible, 'the level kept for Home').toBe(false);
  });

  test('a Home that loads with its panel kept open and no chat open starts one chat and shows its composer', async () => {
    desktop.dockMemory.home.agentPanelVisible = true;
    await openHome([]);
    const createFrames = () => sentFrames.filter((frame) => frame.op === 'create');

    await expect.poll(() => createFrames().length, 'chats started by the load').toBe(1);
    expect(createFrames()[0]).toMatchObject({ agent: { source: ACME.source, id: ACME.id } });
    receive({ op: 'created', reqId: createFrames()[0]?.reqId, info: liveChat('loaded-chat') });
    await expectChatPanelShown('loaded-chat', 'after the load');
    expect(createFrames(), 'chats started once the chat is shown').toHaveLength(1);
  });

  test('a load whose dock read fails keeps the shown level for the next load', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      desktop.dockMemory.home.agentPanelVisible = true;
      renderWithI18n(homePage(0));
      await waitFor(() => expect(sentFrames.some((frame) => frame.op === 'list')).toBe(true));
      receive({ op: 'threads', threads: [ready(liveChat('kept-chat'))] });
      await desktop.failDockReads();
      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[0]).includes('[dock] Home dock-state restore failed'),
        ),
      ).toBe(true);
      expect(agentsPanel().inert, 'agents panel inert after the failed read').toBe(true);

      loadPageAgain();
      await openHome([ready(liveChat('kept-chat'))]);

      await expectChatPanelShown('kept-chat', 'after the next load');
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('Home agents dock', () => {
  beforeEach(() => {
    sentFrames = [];
    localStorage.clear();
    __resetLocalMenuActionBusForTests();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    desktop = installDesktopWindowBridge();
    getAgentThreadClient().setUrl('ws://home-agents-dock.test/collab/thread');
  });

  afterEach(() => {
    cleanup();
    homeThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
    vi.unstubAllGlobals();
    _resetAppliedWindowView();
    __resetLocalMenuActionBusForTests();
  });

  test('the View menu toggle on a Home with no chat open starts one chat with the default agent and shows its composer', async () => {
    await openHome([]);
    const createFrames = () => sentFrames.filter((frame) => frame.op === 'create');
    expect(agentsPanel().inert, 'agents panel inert before the toggle').toBe(true);

    act(() => emitLocalMenuAction('toggle-agent-panel'));

    await waitFor(() =>
      expect(agentsPanel().inert, 'agents panel inert after the toggle').toBe(false),
    );
    await expect.poll(() => createFrames().length, 'chats started by the toggle').toBe(1);
    expect(createFrames()[0]).toMatchObject({ agent: { source: ACME.source, id: ACME.id } });
    receive({ op: 'created', reqId: createFrames()[0]?.reqId, info: liveChat('opened-chat') });
    await expectChatPanelShown('opened-chat', 'after the toggle');
    await expect.element(await screen.findByRole('button', { name: 'Chat history' })).toBeVisible();
    expect(createFrames(), 'chats started once the chat is shown').toHaveLength(1);
  });

  test('the View menu toggle on a Home with a chat open shows that chat and starts no other', async () => {
    await openHome([ready(liveChat('open-chat'))]);

    act(() => emitLocalMenuAction('toggle-agent-panel'));

    await expectChatPanelShown('open-chat', 'after the toggle');
    expect(sentFrames.filter((frame) => frame.op === 'create')).toEqual([]);
  });

  test('a chat sent from Home opens the agents panel and starts there', async () => {
    await openHome([]);
    const panel = document.querySelector<HTMLElement>('[data-agents-panel-mount]');
    if (panel === null) throw new Error('no agents panel mount');

    act(() =>
      requestAgentThreadLaunch({
        agent: { source: ACME.source, id: ACME.id },
        prompt: 'Sort my downloads',
        documentPath: null,
        titleHint: null,
        attachments: null,
      }),
    );

    await waitFor(() => expect(panel.inert).toBe(false));
    const createFrames = () => sentFrames.filter((frame) => frame.op === 'create');
    await waitFor(() =>
      expect(createFrames()[0]).toMatchObject({
        agent: { source: ACME.source, id: ACME.id },
        prompt: 'Sort my downloads',
      }),
    );
    receive({ op: 'created', reqId: createFrames()[0]?.reqId, info: liveChat('sent-chat') });
    await expectChatPanelShown('sent-chat', 'after the chat starts');
    expect(createFrames(), 'chats started once the sent chat is shown').toHaveLength(1);
  });

  function recordedLaunches() {
    const outcomes: string[] = [];
    return {
      outcomes,
      createFrames: () => sentFrames.filter((frame) => frame.op === 'create'),
      createdPrompts: () =>
        sentFrames.filter((frame) => frame.op === 'create').map((frame) => frame.prompt),
      send: (
        prompt: string,
        agent: ChatAgentRef | null = ACME,
        newChatSettings?: ResolvedNewChatSettings,
      ): void =>
        requestAgentThreadLaunch({
          agent: agent === null ? null : { source: agent.source, id: agent.id },
          prompt,
          documentPath: null,
          titleHint: null,
          attachments: null,
          ...(newChatSettings === undefined ? {} : { newChatSettings }),
          onSettled: (started) => outcomes.push(`${prompt}: ${String(started)}`),
        }),
    };
  }

  function agentIsSetUp(home: RenderResult): void {
    registeredAgents = [ACME];
    act(() => {
      for (const listener of agentListeners) listener();
    });
    home.rerender(homePage(0));
  }

  function noAgentIsSetUp(): string[] {
    const settingsPages: string[] = [];
    registeredAgents = [];
    openedSettingsPages = settingsPages;
    onTestFinished(() => {
      registeredAgents = [ACME];
      openedSettingsPages = null;
    });
    return settingsPages;
  }

  test('two chats sent from Home back to back both start, in order, and each sender hears its outcome once', async () => {
    await openHome([]);
    const { send, outcomes, createFrames, createdPrompts } = recordedLaunches();

    act(() => {
      send('Sort my downloads');
      send('Name the largest file');
    });

    await waitFor(() => expect(createdPrompts()).toEqual(['Sort my downloads']));
    receive({ op: 'created', reqId: createFrames()[0]?.reqId, info: liveChat('first-chat') });
    await waitFor(() =>
      expect(createdPrompts()).toEqual(['Sort my downloads', 'Name the largest file']),
    );
    receive({ op: 'created', reqId: createFrames()[1]?.reqId, info: liveChat('second-chat') });

    await waitFor(() =>
      expect(outcomes).toEqual(['Sort my downloads: true', 'Name the largest file: true']),
    );
    await waitFor(() =>
      expect(chatTabs().map((tab) => tab.chat)).toEqual(['first-chat', 'second-chat']),
    );
    expect(outcomes).toHaveLength(2);
  });

  test('a chat that failed to start and is tried again from the empty panel tells its sender both outcomes', async () => {
    await openHome([]);
    const { send, outcomes, createFrames } = recordedLaunches();
    act(() => send('Sort my downloads'));
    await waitFor(() => expect(createFrames()).toHaveLength(1));
    receive({
      op: 'error',
      code: 'capacity',
      message: 'maximum of 8 concurrent agent threads',
      reqId: createFrames()[0]?.reqId,
    });
    await waitFor(() => expect(outcomes).toEqual(['Sort my downloads: false']));

    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(createFrames()).toHaveLength(2));
    receive({ op: 'created', reqId: createFrames()[1]?.reqId, info: liveChat('second-try') });

    await waitFor(() =>
      expect(outcomes).toEqual(['Sort my downloads: false', 'Sort my downloads: true']),
    );
  });

  test('a chat sent with no agent set up lets a later chat that names its agent start, and starts itself after an agent is set up', async () => {
    noAgentIsSetUp();
    await openHome([]);
    const { send, outcomes, createFrames, createdPrompts } = recordedLaunches();

    act(() => send('Sort my downloads', null));
    act(() => send('Name the largest file'));
    await waitFor(() => expect(createdPrompts()).toEqual(['Name the largest file']));

    registeredAgents = [ACME];
    receive({
      op: 'created',
      reqId: createFrames()[0]?.reqId,
      info: liveChat('named-agent-chat'),
    });
    await waitFor(() =>
      expect(createdPrompts()).toEqual(['Name the largest file', 'Sort my downloads']),
    );
    receive({
      op: 'created',
      reqId: createFrames()[1]?.reqId,
      info: liveChat('waited-for-agent'),
    });

    await waitFor(() =>
      expect(outcomes).toEqual(['Name the largest file: true', 'Sort my downloads: true']),
    );
  });

  test('a chat that waited for an agent keeps its turn while it starts, and a chat sent meanwhile starts after it', async () => {
    const settingsPages = noAgentIsSetUp();
    const home = await openHome([]);
    const { send, outcomes, createFrames, createdPrompts } = recordedLaunches();
    act(() => send('Sort my downloads', null));
    await waitFor(() => expect(settingsPages).toEqual(['agent-connections']));
    expect(createFrames()).toEqual([]);

    agentIsSetUp(home);
    await waitFor(() => expect(createdPrompts()).toEqual(['Sort my downloads']));
    act(() => send('Name the largest file', ACME, { configOptions: { model: 'small' } }));
    expect(createdPrompts()).toEqual(['Sort my downloads']);
    receive({
      op: 'created',
      reqId: createFrames()[0]?.reqId,
      info: liveChat('waited-for-agent'),
    });
    await waitFor(() =>
      expect(createdPrompts()).toEqual(['Sort my downloads', 'Name the largest file']),
    );
    receive({ op: 'created', reqId: createFrames()[1]?.reqId, info: liveChat('sent-meanwhile') });

    await waitFor(() =>
      expect(outcomes).toEqual(['Sort my downloads: true', 'Name the largest file: true']),
    );
  });

  test('two chats that wait for an agent each open the agent settings one time, also after a named chat started and they came back', async () => {
    const settingsPages = noAgentIsSetUp();
    const home = await openHome([]);
    const { send, outcomes, createFrames, createdPrompts } = recordedLaunches();

    act(() => send('Sort my downloads', null));
    await waitFor(() => expect(settingsPages).toEqual(['agent-connections']));
    act(() => send('Name the largest file', null));
    await waitFor(() => expect(settingsPages).toEqual(['agent-connections', 'agent-connections']));
    act(() => send('Count the folders'));
    await waitFor(() => expect(createdPrompts()).toEqual(['Count the folders']));
    receive({ op: 'created', reqId: createFrames()[0]?.reqId, info: liveChat('named-chat') });
    await waitFor(() => expect(outcomes).toEqual(['Count the folders: true']));
    await act(async () => {});
    expect(settingsPages).toEqual(['agent-connections', 'agent-connections']);

    agentIsSetUp(home);
    await waitFor(() =>
      expect(createdPrompts()).toEqual(['Count the folders', 'Sort my downloads']),
    );
    expect(settingsPages).toEqual(['agent-connections', 'agent-connections']);
  });

  test('a chat whose saved settings are still being read starts after that read, with what it returned, and reads them one time', async () => {
    const firstRead = Promise.withResolvers<NewChatSettingsDocument>();
    let reads = 0;
    savedNewChats.read = () => {
      reads += 1;
      return reads === 1
        ? firstRead.promise
        : Promise.resolve({ [ACME.id]: { configOptions: { model: 'large' } } });
    };
    onTestFinished(() => {
      savedNewChats.read = null;
      firstRead.resolve({});
    });
    await openHome([]);
    const { send, outcomes, createFrames } = recordedLaunches();

    act(() => send('Sort my downloads'));
    await waitFor(() => expect(reads).toBe(1));
    expect((await screen.findByTestId('sessions-dock-loading')).textContent).toContain(
      'Starting the agent…',
    );
    expect(createFrames()).toEqual([]);
    firstRead.resolve({ [ACME.id]: { configOptions: { model: 'small' } } });

    await waitFor(() => expect(createFrames()).toHaveLength(1));
    expect(createFrames()[0]).toMatchObject({
      prompt: 'Sort my downloads',
      newChatSettings: { configOptions: { model: 'small' } },
    });
    receive({ op: 'created', reqId: createFrames()[0]?.reqId, info: liveChat('settings-chat') });
    await waitFor(() => expect(outcomes).toEqual(['Sort my downloads: true']));
    expect(reads).toBe(1);
  });

  async function failedChatThenAChatThatWaitsForItsSettings() {
    await openHome([]);
    const launches = recordedLaunches();
    act(() => launches.send('Sort my downloads'));
    await waitFor(() => expect(launches.createFrames()).toHaveLength(1));
    receive({
      op: 'error',
      code: 'capacity',
      message: 'maximum of 8 concurrent agent threads',
      reqId: launches.createFrames()[0]?.reqId,
    });
    await waitFor(() => expect(launches.outcomes).toEqual(['Sort my downloads: false']));
    await screen.findByRole('button', { name: 'Try again' });

    const settingsRead = Promise.withResolvers<NewChatSettingsDocument>();
    let reads = 0;
    savedNewChats.read = () => {
      reads += 1;
      return reads === 1 ? settingsRead.promise : Promise.resolve({});
    };
    onTestFinished(() => {
      savedNewChats.read = null;
      settingsRead.resolve({});
    });
    act(() => launches.send('Name the largest file'));
    await waitFor(() => expect(reads).toBe(1));
    return { ...launches, settingsRead };
  }

  test('a chat that failed to start keeps its Try again button while the next chat waits for its settings', async () => {
    const { outcomes, createFrames, createdPrompts, settingsRead } =
      await failedChatThenAChatThatWaitsForItsSettings();
    await act(async () => {});

    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(screen.queryByText('Starting the agent…')).toBeNull();
    settingsRead.resolve({});
    await waitFor(() =>
      expect(createdPrompts()).toEqual(['Sort my downloads', 'Name the largest file']),
    );
    receive({ op: 'created', reqId: createFrames()[1]?.reqId, info: liveChat('next-chat') });
    await waitFor(() =>
      expect(outcomes).toEqual(['Sort my downloads: false', 'Name the largest file: true']),
    );
  });

  test('a chat tried again while the next chat for the same agent waits for its settings starts first, and the next chat starts after it', async () => {
    const { outcomes, createFrames, createdPrompts, settingsRead } =
      await failedChatThenAChatThatWaitsForItsSettings();

    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(createFrames()).toHaveLength(2));
    settingsRead.resolve({ [ACME.id]: { configOptions: { model: 'small' } } });
    await act(async () => {});
    receive({ op: 'created', reqId: createFrames()[1]?.reqId, info: liveChat('second-try') });

    await waitFor(() =>
      expect(createdPrompts()).toEqual([
        'Sort my downloads',
        'Sort my downloads',
        'Name the largest file',
      ]),
    );
    expect(createFrames()[2]).toMatchObject({
      newChatSettings: { configOptions: { model: 'small' } },
    });
    receive({ op: 'created', reqId: createFrames()[2]?.reqId, info: liveChat('next-chat') });
    await waitFor(() =>
      expect(outcomes).toEqual([
        'Sort my downloads: false',
        'Sort my downloads: true',
        'Name the largest file: true',
      ]),
    );
  });

  test('a sender inside the Home page goes away with its dock when the page changes to another Home', async () => {
    const lifetimes: string[] = [];
    function Sender({ name }: { name: string }) {
      useEffect(() => {
        lifetimes.push(`${name} mounted`);
        return () => {
          lifetimes.push(`${name} unmounted`);
        };
      }, [name]);
      return <p>{name}</p>;
    }
    const page = (home: keyof typeof HOME_PLACES) => (
      <TooltipProvider>
        <div style={{ height: 800, width: 1200, display: 'flex' }}>
          <HomeAgentChatPage home={HOME_PLACES[home]}>
            <Sender name="sender" />
          </HomeAgentChatPage>
        </div>
      </TooltipProvider>
    );
    const view = renderWithI18n(page('workspaceHome'));
    await waitFor(() => expect(lifetimes).toEqual(['sender mounted']));

    view.rerender(page('otherWorkspaceHome'));

    await waitFor(() =>
      expect(lifetimes).toEqual(['sender mounted', 'sender unmounted', 'sender mounted']),
    );
  });

  test('the new-session shortcut on Home opens the agents panel and starts a chat', async () => {
    await openHome([]);
    await act(async () => {
      await LazySessionsHost.preload();
    });
    expect(agentsPanel().inert).toBe(true);

    expect(pressNewSessionShortcut().defaultPrevented, 'chord kept from the page').toBe(true);

    await waitFor(() => expect(agentsPanel().inert).toBe(false));
    const createFrames = () => sentFrames.filter((frame) => frame.op === 'create');
    await expect.poll(() => createFrames().length).toBe(1);
    receive({ op: 'created', reqId: createFrames()[0]?.reqId, info: liveChat('shortcut-chat') });
    await expectChatPanelShown('shortcut-chat', 'after the shortcut');
    expect(createFrames(), 'chats started once the chat is shown').toHaveLength(1);
  });

  test('closing the last Home chat moves focus to the Home page', async () => {
    await openHome([liveChat('only-chat')]);
    act(() => emitLocalMenuAction('toggle-agent-panel'));
    const composer = await screen.findByRole('textbox', { name: 'Composer only-chat' });
    composer.focus();

    await userEvent.click(screen.getByRole('button', { name: /^Close / }));
    const panel = document.querySelector<HTMLElement>('[data-agents-panel-mount]');
    await waitFor(() => expect(panel?.inert).toBe(true));

    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('main')));
  });

  test('a showing Home chat panel is shown again when the page loads again with its chat still open', async () => {
    await openHome([]);
    receive({ op: 'threads', threads: [liveChat('kept-chat')] });
    receive({ op: 'threads', threads: [ready(liveChat('kept-chat'))] });
    await expectChatPanelShown('kept-chat', 'before the page loads again');

    loadPageAgain();
    await openHome([ready(liveChat('kept-chat'))]);
    expect(getAgentThreadClient().getInitialRosterThreadIds()).toEqual(new Set(['kept-chat']));

    await expectChatPanelShown('kept-chat', 'after the page loads again');
  });

  test('a showing Home chat panel stays shown when an account change remounts Home with its chat still open', async () => {
    const view = await openHome([ready(liveChat('earlier-chat'))]);
    expect(getAgentThreadClient().getInitialRosterThreadIds()).toEqual(new Set(['earlier-chat']));
    act(() => emitLocalMenuAction('toggle-agent-panel'));
    await expectChatPanelShown('earlier-chat', 'before the remount');

    view.rerender(homePage(1));
    await desktop.answerDockReads();

    await expectChatPanelShown('earlier-chat', 'after the remount');
  });
});

describe('Home terminal dock', () => {
  let terminalAnswers: ReturnType<typeof trackedTerminalPaneAnswers>;

  beforeEach(() => {
    sentFrames = [];
    localStorage.clear();
    __resetLocalMenuActionBusForTests();
    __resetViewMenuStateForTests();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    terminalAnswers = trackedTerminalPaneAnswers({ clis: true });
    desktop = installDesktopWindowBridge({ terminal: terminalAnswers.terminal });
    getAgentThreadClient().setUrl('ws://home-agents-dock.test/collab/thread');
    terminalOpenedCalls.length = 0;
  });

  afterEach(() => {
    cleanup();
    homeThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
    vi.unstubAllGlobals();
    _resetAppliedWindowView();
    __resetLocalMenuActionBusForTests();
    __resetViewMenuStateForTests();
  });

  async function answerHomeDockReads(): Promise<void> {
    await act(async () => {
      await LazySessionsHost.preload();
      await import('@/components/TerminalPanel');
    });
    await desktop.answerDockReads();
  }

  async function showHome(home: keyof typeof HOME_PLACES, mount = 0): Promise<RenderResult> {
    desktop.reportView(home);
    const view = renderWithI18n(homePage(mount, home));
    await answerHomeDockReads();
    await expect.element(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
    return view;
  }

  function terminalPane(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-terminal-panel-mount]');
  }

  function terminalTabs(): string[] {
    return [
      ...(terminalPane()?.querySelectorAll<HTMLElement>('[role="tab"][data-tab-id]') ?? []),
    ].map((tab) => tab.dataset.tabId ?? '');
  }

  function launchedClis(): Array<string | null> {
    return terminalAnswers.requests.create.map((request) => request.launchCli ?? null);
  }

  const terminalInput = () => page.getByRole('textbox', { name: 'Terminal input' });

  test.each([
    { home: 'home', where: "This Mac's Home" },
    { home: 'workspaceHome', where: "a workspace's Home" },
  ] as const)(
    "the View menu's terminal toggle opens a terminal on $where beside its page and agents panel, and closes it again",
    async ({ home }) => {
      await showHome(home);
      act(() => emitLocalMenuAction('toggle-agent-panel'));
      await waitFor(() => expect(agentsPanel().inert, 'agents panel inert').toBe(false));

      act(() => emitLocalMenuAction('toggle-terminal'));

      await expect.element(terminalInput()).toBeVisible();
      const shownInput = terminalInput().element();
      expect(terminalTabs()).toHaveLength(1);
      expect(launchedClis()).toEqual([null]);
      await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(true);
      await expect.element(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
      expect(agentsPanel().inert, 'agents panel inert beside the terminal').toBe(false);

      act(() => emitLocalMenuAction('toggle-terminal'));

      await expect.poll(() => terminalPane()?.inert).toBe(true);
      await expect.element(shownInput).not.toBeVisible();
      await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(false);
      expect(agentsPanel().inert, 'agents panel inert once the terminal is hidden').toBe(false);
      expect(launchedClis()).toEqual([null]);
    },
  );

  test('New Terminal on Home opens the dock with a new tab each time, and Kill Terminal closes the active tab', async () => {
    await showHome('home');

    act(() => emitLocalMenuAction('new-terminal'));
    await expect.poll(terminalTabs).toHaveLength(1);
    act(() => emitLocalMenuAction('new-terminal'));
    await expect.poll(terminalTabs).toHaveLength(2);
    await expect.element(terminalInput()).toBeVisible();
    await expect.poll(() => desktop.viewMenu.terminalLive).toBe(true);
    expect(desktop.viewMenu.terminalVisible).toBe(true);

    act(() => emitLocalMenuAction('kill-terminal'));
    await expect.poll(terminalTabs).toHaveLength(1);
    act(() => emitLocalMenuAction('kill-terminal'));

    await expect.poll(terminalTabs).toHaveLength(0);
    await expect.poll(() => desktop.viewMenu.terminalLive).toBe(false);
    await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(false);
    expect(launchedClis()).toEqual([null, null]);
  });

  test("the dock's new-tab menu on Home lists the terminal CLIs not reported missing and starts the one chosen in a new tab", async () => {
    desktop = installDesktopWindowBridge({
      terminal: {
        ...terminalAnswers.terminal,
        cliInstalledMap: async () => ({ claude: true, codex: false }),
      },
    });
    await showHome('home');
    act(() => emitLocalMenuAction('toggle-terminal'));
    await expect.poll(terminalTabs).toHaveLength(1);

    await page.getByRole('button', { name: 'Choose what a new tab starts' }).click();
    const choices = page.getByRole('group', { name: 'Terminal' }).getByRole('menuitem');
    const choiceNames = () =>
      choices.elements().map((item) => item.getAttribute('aria-label') ?? item.textContent);
    await expect.poll(choiceNames).toContain('Claude CLI');
    expect(choiceNames()).not.toContain('Codex CLI');
    expect(choiceNames()).toContain('Terminal');
    await page.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();

    await expect.poll(terminalTabs).toHaveLength(2);
    await expect.poll(launchedClis).toEqual([null, 'claude']);
  });

  const SIGN_IN_COMMAND = { executable: 'claude', args: ['/login'] };

  function signInInTerminal(): void {
    act(() =>
      requestTerminalCommandLaunch({
        command: SIGN_IN_COMMAND,
        label: 'Log in',
        signInThreadId: 'sign-in-chat',
      }),
    );
  }

  function liveShells(): ReturnType<typeof liveTerminalPaneAnswers> {
    const shells = liveTerminalPaneAnswers({ clis: true });
    desktop = installDesktopWindowBridge({ terminal: shells.terminal });
    return shells;
  }

  async function expectTerminalShownAndRunning(): Promise<void> {
    await waitFor(() => {
      expect(terminalPane()?.inert, 'terminal pane inert').toBe(false);
      expect(
        terminalPane()?.querySelector('[data-terminal-status="running"]') ?? null,
        'running terminal',
      ).not.toBeNull();
    });
  }

  function launchTextOf(
    start: ReturnType<typeof liveTerminalPaneAnswers>['requests']['create'][number],
  ): string | undefined {
    const launch = start.launchCommand;
    return typeof launch === 'object' ? launch.args.at(-1) : undefined;
  }

  test.each([
    { home: 'home', where: "This Mac's Home" },
    { home: 'workspaceHome', where: "a workspace's Home" },
  ] as const)(
    "a sign-in command a chat on $where asks for opens Home's terminal and runs in a new tab tied to that chat's sign-in",
    async ({ home }) => {
      const shells = liveShells();
      const signInEnded: string[] = [];
      onTestFinished(subscribeToSignInTerminalExits((threadId) => signInEnded.push(threadId)));
      await showHome(home);

      signInInTerminal();

      await expectTerminalShownAndRunning();
      await expect.poll(terminalTabs).toHaveLength(1);
      await expect
        .poll(() => shells.requests.create.map((request) => request.launchCommand))
        .toEqual([SIGN_IN_COMMAND]);
      await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(true);
      await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);
      expect(signInEnded).toEqual([]);

      act(() => shells.exitShell('live-terminal-1', 0));

      await expect.poll(() => signInEnded).toEqual(['sign-in-chat']);
    },
  );

  test("a terminal CLI asked for on Home starts in a new tab of Home's terminal with the prompt it was given", async () => {
    const shells = liveShells();
    await showHome('home');

    act(() => requestTerminalLaunch('summarize this week', 'claude'));

    await expectTerminalShownAndRunning();
    await expect
      .poll(() => shells.requests.create.map((request) => request.launchCli))
      .toEqual(['claude']);
    const [start] = shells.requests.create;
    if (start === undefined) throw new Error('Nothing started Claude');
    expect(launchTextOf(start)).toContain('summarize this week');
  });

  test('a staged terminal CLI request on Home starts the CLI with no prompt and pastes the text for review once it is ready', async () => {
    const shells = liveShells();
    await showHome('home');
    const draft = 'draft the release notes';

    act(() => requestTerminalLaunch(draft, 'claude', { stage: true }));

    await waitFor(() =>
      expect(shells.requests.create.map((request) => request.launchCli)).toEqual(['claude']),
    );
    const [start] = shells.requests.create;
    if (start === undefined) throw new Error('Nothing started Claude');
    expect(JSON.stringify(start.launchCommand)).not.toContain(draft);
    await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);
    await expectTerminalShownAndRunning();
    act(() => shells.print('live-terminal-1', '\x1b[?2004h'));
    const pasted = () =>
      shells.requests.input.filter(
        ([ptyId, data]) => ptyId === 'live-terminal-1' && data.includes(draft),
      );
    await expect.poll(() => pasted().length, { timeout: 5_000 }).toBe(1);
    expect(pasted()[0]?.[1].endsWith('\r')).toBe(false);
  });

  test("a sign-in command asked for before Home's terminal sessions have loaded runs once they load", async () => {
    const shells = liveShells();
    desktop.reportView('brain');
    renderWithI18n(homePage(0));
    await expect.element(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    signInInTerminal();
    await expect.element(terminalInput()).not.toBeInTheDocument();
    expect(shells.requests.create).toEqual([]);

    desktop.reportView('home');
    await answerHomeDockReads();

    await expectTerminalShownAndRunning();
    await expect
      .poll(() => shells.requests.create.map((request) => request.launchCommand))
      .toEqual([SIGN_IN_COMMAND]);
    await expect.poll(terminalTabs).toHaveLength(1);
  });

  test('a terminal running on Home keeps running while the window shows settings, and Home shows it again on return', async () => {
    const shells = liveShells();
    const firstVisit = await showHome('home');
    act(() => emitLocalMenuAction('toggle-terminal'));
    await expectTerminalShownAndRunning();
    await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);

    firstVisit.unmount();
    desktop.reportView('settings');

    expect(shells.requests.kill, 'shells ended by leaving Home').toEqual([]);

    await showHome('home', 1);

    await expectTerminalShownAndRunning();
    await expect.poll(() => shells.requests.adopt).toEqual(['live-terminal-1']);
    expect(terminalTabs()).toHaveLength(1);
    expect(shells.requests.create, 'shells started').toHaveLength(1);
    expect(shells.requests.kill, 'shells ended by returning to Home').toEqual([]);

    act(() => emitLocalMenuAction('kill-terminal'));

    await expect.poll(() => shells.requests.kill).toEqual(['live-terminal-1']);
  });

  test('a sign-in terminal Home shows again after the window visited settings still tells its chat when the shell exits', async () => {
    const shells = liveShells();
    const signInEnded: string[] = [];
    onTestFinished(subscribeToSignInTerminalExits((threadId) => signInEnded.push(threadId)));
    const firstVisit = await showHome('home');
    signInInTerminal();
    await expectTerminalShownAndRunning();
    await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);

    firstVisit.unmount();
    desktop.reportView('settings');
    await showHome('home', 1);
    await expectTerminalShownAndRunning();
    await expect.poll(() => shells.requests.adopt).toEqual(['live-terminal-1']);
    expect(signInEnded).toEqual([]);

    act(() => shells.exitShell('live-terminal-1', 0));

    await expect.poll(() => signInEnded).toEqual(['sign-in-chat']);
  });

  test('a sign-in shell that exits while Home shows it again tells its chat, and the shell Home starts in its place does not', async () => {
    const shells = liveShells();
    const signInEnded: string[] = [];
    onTestFinished(subscribeToSignInTerminalExits((threadId) => signInEnded.push(threadId)));
    const firstVisit = await showHome('home');
    signInInTerminal();
    await expectTerminalShownAndRunning();
    await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);

    firstVisit.unmount();
    desktop.reportView('settings');
    const releaseAdopt = shells.holdAdopt();
    onTestFinished(releaseAdopt);
    const secondVisit = await showHome('home', 1);
    await expect.poll(() => shells.requests.adopt).toEqual(['live-terminal-1']);

    act(() => shells.exitShell('live-terminal-1', 0));
    releaseAdopt();

    await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1', 'live-terminal-2']);
    await expectTerminalShownAndRunning();
    await expect.poll(() => signInEnded).toEqual(['sign-in-chat']);

    secondVisit.unmount();
    desktop.reportView('settings');
    await showHome('home', 2);
    await expectTerminalShownAndRunning();
    await expect.poll(() => shells.requests.adopt).toEqual(['live-terminal-1', 'live-terminal-2']);

    act(() => shells.exitShell('live-terminal-2', 0));

    await expect
      .poll(() => terminalPane()?.querySelector('[data-terminal-status="exited"]') ?? null)
      .not.toBeNull();
    expect(signInEnded).toEqual(['sign-in-chat']);
  });

  test.each([
    { away: 'settings', opensBrain: false },
    { away: 'a brain', opensBrain: true },
  ] as const)(
    'a terminal running on Home keeps having its output taken while the window shows $away, so the shell is never paused',
    async ({ opensBrain }) => {
      const shells = liveShells();
      const drainedFor = (ptyId: string) =>
        shells.requests.drain
          .filter(([drained]) => drained === ptyId)
          .reduce((total, [, bytes]) => total + bytes, 0);
      const firstVisit = await showHome('home');
      act(() => emitLocalMenuAction('toggle-terminal'));
      await expectTerminalShownAndRunning();
      await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);
      const shownOutput = 'prompt$ ';
      act(() => shells.print('live-terminal-1', shownOutput));
      await expect.poll(() => drainedFor('live-terminal-1')).toBe(shownOutput.length);

      firstVisit.unmount();
      desktop.reportView(opensBrain ? 'brain' : 'settings');
      if (opensBrain) {
        onTestFinished(() => switchBrainScope({ brainPath: null }));
        switchBrainScope({ brainPath: '/brain' });
      }
      const awayOutput = 'build output written while Home is not shown\r\n';
      act(() => shells.print('live-terminal-1', awayOutput));

      await expect
        .poll(() => drainedFor('live-terminal-1'), { message: 'bytes acknowledged to main' })
        .toBe(shownOutput.length + awayOutput.length);
      expect(shells.requests.kill, 'shells ended by leaving Home').toEqual([]);
    },
  );

  test('a terminal Home takes up again after the window visited settings has each later output acknowledged once', async () => {
    const shells = liveShells();
    const drainedFor = (ptyId: string) =>
      shells.requests.drain
        .filter(([drained]) => drained === ptyId)
        .reduce((total, [, bytes]) => total + bytes, 0);
    const firstVisit = await showHome('home');
    act(() => emitLocalMenuAction('toggle-terminal'));
    await expectTerminalShownAndRunning();
    await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);

    firstVisit.unmount();
    desktop.reportView('settings');
    await showHome('home', 1);
    await expectTerminalShownAndRunning();
    await expect.poll(() => shells.requests.adopt).toEqual(['live-terminal-1']);
    const ackedBeforeOutput = drainedFor('live-terminal-1');
    const title = 'output-after-return';
    const output = `build output after returning to Home\r\n\u001b]0;${title}\u0007`;
    act(() => shells.print('live-terminal-1', output));

    await expect
      .poll(() => terminalPane()?.querySelector('[role="tab"]')?.textContent ?? '')
      .toContain(title);
    expect(drainedFor('live-terminal-1') - ackedBeforeOutput, 'bytes acknowledged to main').toBe(
      output.length,
    );
  });

  test.each([
    { left: 'open', shown: true },
    { left: 'closed', shown: false },
  ] as const)(
    'a Home returned to from settings shows its terminal $left, as it was left',
    async ({ shown }) => {
      const firstVisit = await showHome('home');
      act(() => emitLocalMenuAction('toggle-terminal'));
      await expect.element(terminalInput()).toBeVisible();
      await expect.poll(terminalTabs).toHaveLength(1);
      if (!shown) act(() => emitLocalMenuAction('toggle-terminal'));
      await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(shown);

      firstVisit.unmount();
      desktop.reportView('settings');
      await showHome('home', 1);

      await expect.poll(() => terminalPane()?.inert).toBe(!shown);
      await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(shown);
      expect(desktop.dockMemory.home.terminalVisible, 'the level Home kept').toBe(shown);
    },
  );

  test('Ctrl+` on Home toggles its terminal and keeps the chord from the page, and does nothing while an overlay is open', async () => {
    await showHome('home');
    function pressCtrlBacktick(): KeyboardEvent {
      const event = new KeyboardEvent('keydown', {
        key: '`',
        code: 'Backquote',
        ctrlKey: true,
        cancelable: true,
        bubbles: true,
      });
      act(() => {
        document.body.dispatchEvent(event);
      });
      return event;
    }

    expect(pressCtrlBacktick().defaultPrevented, 'chord kept from the page').toBe(true);
    await expect.poll(() => terminalPane()?.inert).toBe(false);
    await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(true);

    pressCtrlBacktick();
    await expect.poll(() => terminalPane()?.inert).toBe(true);
    await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(false);

    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.dataset.state = 'open';
    document.body.append(overlay);
    onTestFinished(() => overlay.remove());
    expect(isOverlayLayerOpen(), 'an overlay is open').toBe(true);

    expect(pressCtrlBacktick().defaultPrevented, 'chord left to the overlay').toBe(false);
    expect(terminalPane()?.inert, 'terminal pane inert under the overlay').toBe(true);
    expect(desktop.viewMenu.terminalVisible).toBe(false);
  });

  test('the new-session shortcut on Home opens its terminal with a new tab of the preferred CLI each time, and does nothing while an overlay is open', async () => {
    saveStickyAgent(terminalCliId('claude'));
    await showHome('home');

    expect(pressNewSessionShortcut().defaultPrevented, 'chord kept from the page').toBe(true);
    await expect.poll(() => terminalPane()?.inert).toBe(false);
    await expect.poll(terminalTabs).toHaveLength(1);
    pressNewSessionShortcut();
    await expect.poll(terminalTabs).toHaveLength(2);
    await expect.poll(launchedClis).toEqual(['claude', 'claude']);

    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.dataset.state = 'open';
    document.body.append(overlay);
    onTestFinished(() => overlay.remove());
    expect(isOverlayLayerOpen(), 'an overlay is open').toBe(true);

    expect(pressNewSessionShortcut().defaultPrevented, 'chord left to the overlay').toBe(false);
    expect(terminalTabs(), 'no tab opened under the overlay').toHaveLength(2);
    overlay.remove();
    pressNewSessionShortcut();
    await expect.poll(terminalTabs).toHaveLength(3);
    await expect.poll(launchedClis).toEqual(['claude', 'claude', 'claude']);
  });

  test("the new-session shortcut pressed before Home's terminal sessions have loaded opens one new tab once they load", async () => {
    saveStickyAgent(terminalCliId('claude'));
    desktop.reportView('brain');
    renderWithI18n(homePage(0));
    await expect.element(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    expect(pressNewSessionShortcut().defaultPrevented, 'chord kept from the page').toBe(true);
    expect(terminalPane()?.inert, 'terminal hidden before its sessions load').not.toBe(false);
    expect(terminalAnswers.requests.create).toEqual([]);

    desktop.reportView('home');
    await answerHomeDockReads();

    await expect.poll(terminalTabs).toHaveLength(1);
    await expect.poll(() => terminalPane()?.inert).toBe(false);
    await expect.poll(launchedClis).toEqual(['claude']);
  });

  test("the new-session shortcut pressed before Home's terminal sessions have loaded keeps its new tab beside a shell still running", async () => {
    terminalAnswers = trackedTerminalPaneAnswers({
      clis: true,
      survivors: [
        {
          ptyId: 'still-running-1',
          customLabel: null,
          ordinal: 1,
          folder: '/brain',
          cwd: '/brain',
        },
      ],
    });
    desktop = installDesktopWindowBridge({ terminal: terminalAnswers.terminal });
    saveStickyAgent(terminalCliId('claude'));
    desktop.reportView('brain');
    renderWithI18n(homePage(0));
    await expect.element(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    expect(pressNewSessionShortcut().defaultPrevented, 'chord kept from the page').toBe(true);

    desktop.reportView('home');
    await answerHomeDockReads();

    await expect.poll(() => terminalAnswers.requests.adopt).toEqual(['still-running-1']);
    await expect.poll(launchedClis).toEqual(['claude']);
    await expect.poll(terminalTabs).toHaveLength(2);
    await expect.poll(() => terminalPane()?.inert).toBe(false);
  });

  test("each open of Home's terminal records a terminal-opened marker, and its mount, close and restore record none", async () => {
    const firstVisit = await showHome('home');
    expect(terminalOpenedCalls, 'markers at mount').toHaveLength(0);

    act(() => emitLocalMenuAction('toggle-terminal'));
    await expect.poll(() => terminalPane()?.inert).toBe(false);
    expect(terminalOpenedCalls, 'markers after opening').toHaveLength(1);

    act(() => emitLocalMenuAction('toggle-terminal'));
    await expect.poll(() => terminalPane()?.inert).toBe(true);
    expect(terminalOpenedCalls, 'markers after closing').toHaveLength(1);

    act(() => emitLocalMenuAction('toggle-terminal'));
    await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(true);
    expect(terminalOpenedCalls, 'markers after opening again').toHaveLength(2);

    firstVisit.unmount();
    desktop.reportView('settings');
    await showHome('home', 1);

    await expect.poll(() => terminalPane()?.inert).toBe(false);
    expect(terminalOpenedCalls, 'markers after Home restored its open terminal').toHaveLength(2);

    act(() => emitLocalMenuAction('toggle-terminal'));
    await expect.poll(() => terminalPane()?.inert).toBe(true);
    expect(terminalOpenedCalls, 'markers after closing the restored terminal').toHaveLength(2);

    act(() => emitLocalMenuAction('toggle-terminal'));
    await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(true);
    expect(terminalOpenedCalls, 'markers after opening it again').toHaveLength(3);
  });

  test('a terminal toggle made on Home before its kept level is read wins over that level', async () => {
    desktop.dockMemory.home.terminalVisible = true;
    desktop.reportView('home');
    renderWithI18n(homePage(0));
    await expect.element(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    act(() => emitLocalMenuAction('toggle-terminal'));
    await expect.poll(() => terminalPane()?.inert).toBe(false);
    act(() => emitLocalMenuAction('toggle-terminal'));
    await desktop.answerDockReads();

    await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(false);
    expect(terminalPane()?.inert).toBe(true);
    expect(desktop.dockMemory.home.terminalVisible, 'the level Home kept').toBe(false);
  });

  test("a load whose dock read fails leaves Home's terminal closed and the level Home kept in place until the terminal is toggled", async () => {
    desktop.dockMemory.home.terminalVisible = true;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => errorSpy.mockRestore());
    renderWithI18n(homePage(0));
    await expect.element(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    await desktop.failDockReads();

    expect(
      errorSpy.mock.calls.some((call) =>
        String(call[0]).includes('[dock] Home dock-state restore failed'),
      ),
      'the Home dock read failed',
    ).toBe(true);
    expect(terminalPane()?.inert, 'terminal pane inert after the failed read').toBe(true);
    expect(
      desktop.viewMenu.terminalVisible,
      'terminal level shown in the View menu',
    ).toBeUndefined();
    expect(desktop.dockMemory.home.terminalVisible, 'the level Home kept').toBe(true);

    act(() => emitLocalMenuAction('toggle-terminal'));

    await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(true);
  });

  test("a dock read that outlasts its bound leaves Home's terminal closed and the level Home kept in place until the terminal is toggled", async () => {
    desktop.dockMemory.home.terminalVisible = true;

    await openHomePastRestoreDeadline(0);
    await desktop.answerDockReads();

    expect(terminalPane()?.inert, 'terminal pane inert after the late read').toBe(true);
    expect(
      desktop.viewMenu.terminalVisible,
      'terminal level shown in the View menu',
    ).toBeUndefined();
    expect(desktop.dockMemory.home.terminalVisible, 'the level Home kept').toBe(true);

    act(() => emitLocalMenuAction('toggle-terminal'));

    await expect.poll(() => desktop.viewMenu.terminalVisible).toBe(true);
  });

  async function showHomeWithNoTerminal(): Promise<void> {
    desktop = installDesktopWindowBridge();
    renderWithI18n(homePage(0));
    await desktop.answerDockReads();
    await expect.element(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  }

  test('with no terminal on this machine, terminal launch requests on Home open nothing', async () => {
    await showHomeWithNoTerminal();

    signInInTerminal();
    act(() => requestTerminalLaunch('summarize this week', 'claude'));
    act(() => emitLocalMenuAction('toggle-agent-panel'));

    await waitFor(() => expect(agentsPanel().inert, 'agents panel inert').toBe(false));
    expect(terminalPane()).toBeNull();
    await expect.element(terminalInput()).not.toBeInTheDocument();
    expect(desktop.viewMenu.terminalVisible).toBeUndefined();
  });

  test('with no terminal on this machine, Home mounts no terminal dock and its terminal menu actions open nothing', async () => {
    await showHomeWithNoTerminal();

    act(() => {
      emitLocalMenuAction('toggle-terminal');
      emitLocalMenuAction('new-terminal');
      emitLocalMenuAction('toggle-agent-panel');
    });

    await waitFor(() => expect(agentsPanel().inert, 'agents panel inert').toBe(false));
    expect(terminalPane()).toBeNull();
    expect(desktop.viewMenu.terminalVisible).toBeUndefined();
  });
});
