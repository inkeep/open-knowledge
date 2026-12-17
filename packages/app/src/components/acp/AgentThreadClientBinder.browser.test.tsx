import type {
  ThreadEvent,
  ThreadInfo,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  agentHostUnavailable,
  desktopHostsAgents,
  retryAgentHost,
  windowReportTaken,
} from '@/lib/acp/agent-host';
import { agentSessionBannerSubject } from '@/lib/acp/agent-session-banners';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopNotificationShowRequest } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { AgentThreadClientBinder } from './AgentThreadClientBinder';

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

class ThreadServerStandIn {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static readonly opened: ThreadServerStandIn[] = [];

  readyState = ThreadServerStandIn.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    ThreadServerStandIn.opened.push(this);
    queueMicrotask(() => {
      this.readyState = ThreadServerStandIn.OPEN;
      this.onopen?.();
    });
  }

  send(): void {}

  close(): void {
    this.readyState = ThreadServerStandIn.CLOSED;
  }

  deliver(frame: ThreadServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function openedUrls(): string[] {
  return ThreadServerStandIn.opened.map((socket) => socket.url);
}

function showFolderBrain(): void {
  if (BRAIN_ID === undefined) return;
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:4242',
    name: 'opened-folder',
    folder: '/tmp/opened-folder',
  });
}

function installThreadServerStandIn(): void {
  ThreadServerStandIn.opened.length = 0;
  vi.stubGlobal('WebSocket', ThreadServerStandIn);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

afterEach(() => {
  act(() => {
    getAgentThreadClient().setUrl(null);
  });
  Reflect.deleteProperty(window, 'okDesktop');
  setBrainRuntime(false);
  __resetServerCapabilitiesStoreForTests();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a Cloud folder window whose desktop agent host has no endpoint for it', () => {
  const HOST = {
    threadUrl: `ws://agent-host.test/${BRAIN_ID}/thread`,
    apiBase: 'http://agent-host.test',
    token: 'host-token',
  };
  let hostEndpoint: typeof HOST | null = null;

  function cloudFolderWindow(): void {
    hostEndpoint = null;
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        config: { mcpLauncher: 'cloud' },
        agents: { endpoint: async () => ({ brainId: BRAIN_ID, endpoint: hostEndpoint }) },
      },
    });
    setBrainRuntime(true);
    showFolderBrain();
  }

  test.each([
    { agentThreads: true, server: 'runs agents' },
    { agentThreads: false, server: 'runs no agents' },
  ])(
    'reports the agent host unavailable without opening chat when the folder server $server',
    async ({ agentThreads }) => {
      installThreadServerStandIn();
      cloudFolderWindow();
      setAdvertisedServerCapabilities({ agentThreads });
      expect(agentHostUnavailable()).toBe(false);

      render(<AgentThreadClientBinder />);
      expect(desktopHostsAgents()).toBe(true);
      await waitFor(() => expect(agentHostUnavailable()).toBe(true));

      expect(openedUrls()).toEqual([]);
      expect(getAgentThreadClient().getConnectionStatus()).toBe('idle');
    },
  );

  test('a retry connects in-app chat to the agent host once it has an endpoint', async () => {
    installThreadServerStandIn();
    cloudFolderWindow();

    render(<AgentThreadClientBinder />);
    await waitFor(() => expect(agentHostUnavailable()).toBe(true));
    hostEndpoint = HOST;
    act(() => retryAgentHost());

    await waitFor(() => expect(openedUrls()).toEqual([HOST.threadUrl]));
    expect(agentHostUnavailable()).toBe(false);
  });
});

describe('a Cloud window that switches brains before main takes its window report', () => {
  const SECOND_BRAIN_ID = parseDeviceBrainId('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77');
  if (SECOND_BRAIN_ID === undefined) throw new Error('the second fixture brain id was refused');
  const hostOf = (brainId: string) => ({
    threadUrl: `ws://agent-host.test/${brainId}/thread`,
    apiBase: 'http://agent-host.test',
    token: brainId,
  });

  test('binds in-app chat to the new brain only once main shows it', async () => {
    installThreadServerStandIn();
    let shownByMain: string = BRAIN_ID;
    const endpoint = vi.fn(async () => ({ brainId: shownByMain, endpoint: hostOf(shownByMain) }));
    const agentHostSockets = () =>
      openedUrls().filter((url) => url.startsWith('ws://agent-host.test/'));
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        config: { mcpLauncher: 'cloud' },
        agents: { endpoint },
      },
    });
    setBrainRuntime(true);
    showFolderBrain();

    render(<AgentThreadClientBinder />);
    await waitFor(() => expect(agentHostSockets()).toEqual([hostOf(BRAIN_ID).threadUrl]));

    act(() => {
      switchBrainScope(getBrainScope());
      enterListedBrain({
        brain: { host: 'device', brainId: SECOND_BRAIN_ID },
        server: 'http://127.0.0.1:4343',
        name: 'second-folder',
        folder: '/tmp/second-folder',
      });
    });
    await waitFor(() => expect(endpoint).toHaveBeenCalledTimes(2));

    expect(openedUrls()).toEqual([hostOf(BRAIN_ID).threadUrl]);

    shownByMain = SECOND_BRAIN_ID;
    act(() => windowReportTaken());

    await waitFor(() =>
      expect(agentHostSockets()).toEqual([
        hostOf(BRAIN_ID).threadUrl,
        hostOf(SECOND_BRAIN_ID).threadUrl,
      ]),
    );
  });
  test('a dropped background connection retries its saved address without asking main', async () => {
    installThreadServerStandIn();
    let reported = BRAIN_ID;
    const endpoint = vi.fn(async () => ({ brainId: reported, endpoint: hostOf(reported) }));
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { config: { mcpLauncher: 'cloud' }, agents: { endpoint } },
    });
    setBrainRuntime(true);
    showFolderBrain();
    const page = render(<AgentThreadClientBinder />);
    onTestFinished(() => page.unmount());
    const pClient = getAgentThreadClient();
    await waitFor(() => expect(openedUrls()).toEqual([hostOf(BRAIN_ID).threadUrl]));
    const socket = ThreadServerStandIn.opened[0];
    const info: ThreadInfo = {
      threadId: 'ongoing',
      agent: { source: 'custom', id: 'held', name: 'Held' },
      title: 'Ongoing',
      status: 'running',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: -1,
    };
    act(() => socket.deliver({ op: 'threads', threads: [info] }));
    reported = SECOND_BRAIN_ID;
    act(() => {
      switchBrainScope(getBrainScope());
      enterListedBrain({
        brain: { host: 'device', brainId: SECOND_BRAIN_ID },
        server: 'http://127.0.0.1:4343',
        folder: '/tmp/second-folder',
        name: 'second-folder',
      });
    });
    await waitFor(() =>
      expect(getAgentThreadClient().getThreadScope()).toBe(hostOf(SECOND_BRAIN_ID).threadUrl),
    );
    const asks = endpoint.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      socket.close();
      act(() => socket.onclose?.({ code: 1006 }));
      expect(pClient.getConnectionStatus()).toBe('closed');
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersToNextTimerAsync();
      const recovered = ThreadServerStandIn.opened.at(-1) ?? expect.unreachable();
      expect(openedUrls()).toEqual([
        hostOf(BRAIN_ID).threadUrl,
        hostOf(SECOND_BRAIN_ID).threadUrl,
        hostOf(BRAIN_ID).threadUrl,
      ]);
      expect(endpoint).toHaveBeenCalledTimes(asks);
      act(() =>
        recovered.deliver({
          op: 'threads',
          threads: [{ ...info, status: 'ready', lastActivityAt: 2 }],
        }),
      );
      expect(recovered.readyState).toBe(ThreadServerStandIn.CLOSED);
    } finally {
      pClient.setUrl(null);
      vi.useRealTimers();
    }
  });

  test('a returning folder switches its kept client to a different address confirmed by main', async () => {
    installThreadServerStandIn();
    const earlier = { ...hostOf(BRAIN_ID), threadUrl: `ws://agent-host.test/${BRAIN_ID}/earlier` };
    let answer = { brainId: BRAIN_ID as string, endpoint: earlier };
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { config: { mcpLauncher: 'cloud' }, agents: { endpoint: async () => answer } },
    });
    setBrainRuntime(true);
    showFolderBrain();
    const page = render(<AgentThreadClientBinder />);
    onTestFinished(() => page.unmount());
    await waitFor(() => expect(openedUrls()).toEqual([earlier.threadUrl]));
    const client = getAgentThreadClient();
    const first = ThreadServerStandIn.opened[0];
    const running: ThreadInfo = {
      threadId: 'folder-chat',
      agent: { source: 'custom', id: 'held', name: 'Held' },
      title: 'Folder chat',
      status: 'running',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: -1,
    };
    act(() => first.deliver({ op: 'threads', threads: [running] }));
    answer = { brainId: SECOND_BRAIN_ID, endpoint: hostOf(SECOND_BRAIN_ID) };
    act(() => {
      switchBrainScope(getBrainScope());
      enterListedBrain({
        brain: { host: 'device', brainId: SECOND_BRAIN_ID },
        server: 'http://127.0.0.1:4343',
        folder: '/tmp/second-folder',
        name: 'second-folder',
      });
    });
    await waitFor(() =>
      expect(getAgentThreadClient().getThreadScope()).toBe(hostOf(SECOND_BRAIN_ID).threadUrl),
    );
    expect(first.readyState).toBe(ThreadServerStandIn.OPEN);
    await act(async () => {
      switchBrainScope(getBrainScope());
      showFolderBrain();
    });
    expect(getAgentThreadClient()).toBe(client);
    expect(client.getThread('folder-chat')?.info.status).toBe('running');
    expect(openedUrls()).toEqual([earlier.threadUrl, hostOf(SECOND_BRAIN_ID).threadUrl]);

    answer = { brainId: BRAIN_ID, endpoint: hostOf(BRAIN_ID) };
    await act(async () => windowReportTaken());
    expect(client.getThreadScope()).toBe(hostOf(BRAIN_ID).threadUrl);
    expect(first.readyState).toBe(ThreadServerStandIn.CLOSED);
    expect(client.getOpenTabs()).toEqual([]);
    expect(openedUrls()).toEqual([
      earlier.threadUrl,
      hostOf(SECOND_BRAIN_ID).threadUrl,
      hostOf(BRAIN_ID).threadUrl,
    ]);
  });
});

describe('agent banners in a desktop window', () => {
  function threadInfo(threadId: string): ThreadInfo {
    return {
      threadId,
      agent: { source: 'custom', id: 'quick-agent', name: 'Quick agent' },
      title: threadId,
      status: 'ready',
      createdAt: 0,
      lastActivityAt: 0,
      lastSeq: -1,
      archived: false,
    };
  }

  function runTurn(socket: ThreadServerStandIn, threadId: string): void {
    const events: ThreadEvent[] = [
      { kind: 'turn_started', ts: 1 },
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 2 },
    ];
    act(() => {
      socket.deliver({ op: 'subscribed', threadId, fromSeq: 0, info: threadInfo(threadId) });
      for (const [seq, event] of events.entries())
        socket.deliver({ op: 'event', threadId, seq, event });
    });
  }

  test("a desktop window raises its agents' banners through the bridge only while it is not focused", async () => {
    installThreadServerStandIn();
    const shown: OkDesktopNotificationShowRequest[] = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        config: {},
        notifications: {
          show: async (request: OkDesktopNotificationShowRequest) => {
            shown.push(request);
          },
          withdraw: async () => {},
        },
      },
    });
    setBrainRuntime(true);
    showFolderBrain();
    let focused = false;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);

    render(<AgentThreadClientBinder />);
    const client = getAgentThreadClient();
    await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
    const socket = ThreadServerStandIn.opened.at(-1);
    if (socket === undefined) throw new Error('the window opened no agent channel');
    onTestFinished(() => socket.close());

    runTurn(socket, 'away');
    focused = true;
    runTurn(socket, 'watched');

    expect(shown).toEqual([
      {
        subject: agentSessionBannerSubject('away'),
        content: { kind: 'agent-session', state: 'finished', session: 'away' },
      },
    ]);
  });
});
