import type {
  OkAgentHostAnswer,
  OkDesktopWindowKind,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  loneFileDigest,
  parseCloudServer,
  parseDeviceBrainId,
  placeKey,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { setBrainRuntime } from '@/lib/runtime-profile';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  setBrainRuntime(false);
});

async function showLocalBrain(
  id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  name = 'notes',
): Promise<void> {
  const { enterListedBrain } = await import('@/lib/shown-brain-listing.test-helper');
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(id) ?? expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4310',
    name,
    folder: `/Users/me/${name}`,
  });
}

async function showLoneFile(): Promise<void> {
  const { enterLoneFile } = await import('@/lib/brain-scope');
  enterLoneFile(
    {
      origin: 'http://127.0.0.1:4311',
      documentName: 'notes',
      fileName: 'notes.md',
      path: '/Users/me/notes.md',
    },
    await loneFileDigest('/Users/me/notes.md'),
  );
}

async function brainIdShown(): Promise<string | null> {
  const { getShownBrain } = await import('@/lib/brain-scope');
  const shown = getShownBrain();
  return shown === null || shown.kind === 'lone-file' ? null : shown.brain.brainId;
}

async function shownBrain() {
  const { getShownBrain } = await import('@/lib/brain-scope');
  return getShownBrain();
}

function stubDesktop(mcpLauncher: 'cloud' | 'standard', windowKind?: OkDesktopWindowKind) {
  const endpoint = vi.fn(
    async (): Promise<OkAgentHostAnswer> => ({
      brainId: await brainIdShown(),
      endpoint: {
        threadUrl: 'ws://127.0.0.1:4000/collab/thread?project=p&token=t',
        apiBase: 'http://127.0.0.1:4000',
        token: 't',
      },
    }),
  );
  vi.stubGlobal('window', {
    okDesktop: { windowKind, config: { mcpLauncher }, agents: { endpoint } },
  });
  return endpoint;
}

describe('agent host routing', () => {
  test.each([
    ['Cloud', 'cloud'],
    ['Stable', 'standard'],
  ] as const)('the %s app sends agent requests to the desktop agent host', async (_, launcher) => {
    const endpoint = stubDesktop(launcher);
    const mod = await import('./agent-host');
    const { setBrainRuntime: setFreshBrainRuntime } = await import('@/lib/runtime-profile');
    setFreshBrainRuntime(true);
    expect(mod.desktopHostsAgents()).toBe(true);
    const fetched = vi.fn(async (_url: URL | string, _init?: RequestInit) =>
      Response.json({ agents: [], stale: false, registryUnreachable: false, maxThreads: 8 }),
    );
    vi.stubGlobal('fetch', fetched);
    const api = await mod.connectAgentHostApi({ validation: 'except-outputs' });
    await api?.agents.catalog.get();
    const [url, init] = fetched.mock.calls[0] ?? [];
    expect(String(url)).toBe('http://127.0.0.1:4000/v1/local/agents/catalog');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer t');
    await mod.connectAgentHostApi({ validation: 'except-outputs' });
    expect(endpoint).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['Cloud', 'cloud'],
    ['Stable', 'standard'],
  ] as const)(
    'a folder opened in the %s app sends agent requests to the desktop agent host',
    async (_, launcher) => {
      stubDesktop(launcher, 'main');
      const mod = await import('./agent-host');
      await showLocalBrain();
      expect(mod.desktopHostsAgents()).toBe(true);
      expect((await mod.agentHostEndpoint(await shownBrain()))?.apiBase).toBe(
        'http://127.0.0.1:4000',
      );
    },
  );

  test.each([
    ['Cloud', 'cloud'],
    ['Stable', 'standard'],
  ] as const)(
    'a note window in the %s app sends agent requests to the desktop agent host',
    async (_app, launcher) => {
      stubDesktop(launcher, 'note');
      const mod = await import('./agent-host');
      await showLocalBrain();
      expect(mod.desktopHostsAgents()).toBe(true);
    },
  );

  test("a window that switches brains asks for the new brain's agent host", async () => {
    const endpoint = stubDesktop('cloud', 'main');
    endpoint
      .mockResolvedValueOnce({
        brainId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
        endpoint: { threadUrl: 'ws://a/thread', apiBase: 'http://a', token: 'a' },
      })
      .mockResolvedValueOnce({
        brainId: '9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77',
        endpoint: { threadUrl: 'ws://b/thread', apiBase: 'http://b', token: 'b' },
      });
    const mod = await import('./agent-host');
    const { switchBrainScope, getBrainScope } = await import('@/lib/brain-scope');
    await showLocalBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'first');
    expect((await mod.agentHostEndpoint(await shownBrain()))?.threadUrl).toBe('ws://a/thread');
    switchBrainScope(getBrainScope());
    await showLocalBrain('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77', 'second');
    expect((await mod.agentHostEndpoint(await shownBrain()))?.threadUrl).toBe('ws://b/thread');
    expect(endpoint).toHaveBeenCalledTimes(2);
  });

  test("a window whose main process still shows the previous brain is not handed that brain's agent host", async () => {
    const first = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const second = '9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77';
    const hostA = { threadUrl: 'ws://a/thread', apiBase: 'http://a', token: 'a' };
    const hostB = { threadUrl: 'ws://b/thread', apiBase: 'http://b', token: 'b' };
    const endpoint = stubDesktop('cloud', 'main');
    endpoint
      .mockResolvedValueOnce({ brainId: first, endpoint: hostA })
      .mockResolvedValueOnce({ brainId: first, endpoint: hostA })
      .mockResolvedValueOnce({ brainId: second, endpoint: hostB });
    const mod = await import('./agent-host');
    const { switchBrainScope, getBrainScope } = await import('@/lib/brain-scope');
    await showLocalBrain(first, 'first');
    await mod.agentHostEndpoint(await shownBrain());
    switchBrainScope(getBrainScope());
    await showLocalBrain(second, 'second');
    expect(await mod.agentHostEndpoint(await shownBrain())).toBeNull();
    expect((await mod.agentHostEndpoint(await shownBrain()))?.threadUrl).toBe('ws://b/thread');
    expect(endpoint).toHaveBeenCalledTimes(3);
  });

  test('a window asks main again once main takes its window report', async () => {
    const first = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const second = '9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77';
    const endpoint = stubDesktop('cloud', 'main');
    const beforeReportAnswer = Promise.withResolvers<OkAgentHostAnswer>();
    endpoint
      .mockImplementationOnce(() => beforeReportAnswer.promise)
      .mockResolvedValueOnce({
        brainId: second,
        endpoint: { threadUrl: 'ws://b/thread', apiBase: 'http://b', token: 'b' },
      });
    const mod = await import('./agent-host');
    await showLocalBrain(second, 'second');
    const beforeReport = mod.agentHostEndpoint(await shownBrain());
    mod.windowReportTaken();
    const afterReport = mod.agentHostEndpoint(await shownBrain());
    beforeReportAnswer.resolve({
      brainId: first,
      endpoint: { threadUrl: 'ws://a/thread', apiBase: 'http://a', token: 'a' },
    });
    expect(await beforeReport).toBeNull();
    expect((await afterReport)?.threadUrl).toBe('ws://b/thread');
  });

  test("a Home window is not handed another Home place's agent host", async () => {
    const server = parseCloudServer('https://cloud.example') ?? expect.unreachable('it parses');
    const account = { server, accountId: 'account-1' };
    const shownHome = { host: 'cloud', account, workspaceId: 'workspace-a' } as const;
    const otherHome = { host: 'cloud', account, workspaceId: 'workspace-b' } as const;
    const endpoint = stubDesktop('cloud', 'main');
    endpoint
      .mockResolvedValueOnce({
        brainId: null,
        homePlace: placeKey(otherHome),
        endpoint: { threadUrl: 'ws://b/thread', apiBase: 'http://b', token: 'b' },
      })
      .mockResolvedValueOnce({
        brainId: null,
        homePlace: placeKey(shownHome),
        endpoint: { threadUrl: 'ws://a/thread', apiBase: 'http://a', token: 'a' },
      });
    const mod = await import('./agent-host');
    const { noteAppliedReport } = await import('@/lib/applied-window-report');
    noteAppliedReport({ kind: 'home', place: shownHome });
    expect(await mod.agentHostEndpoint(null)).toBeNull();
    expect((await mod.agentHostEndpoint(null))?.threadUrl).toBe('ws://a/thread');
  });

  test('a Cloud app main window that shows no brain hosts agents for Home', async () => {
    stubDesktop('cloud', 'main');
    const mod = await import('./agent-host');
    expect(mod.desktopHostsAgents()).toBe(true);
  });

  test.each([
    ['Cloud', 'cloud'],
    ['Stable', 'standard'],
  ] as const)(
    'a file opened on its own in the %s app hosts no agents, even before its server answers',
    async (_app, launcher) => {
      stubDesktop(launcher, 'lone-file');
      const mod = await import('./agent-host');
      const { setAdvertisedServerCapabilities } = await import('@/lib/server-capabilities-store');
      await showLoneFile();
      expect(mod.hostsAgentChats()).toBe(false);
      setAdvertisedServerCapabilities({ agentThreads: false });
      expect(mod.desktopHostsAgents()).toBe(false);
      expect(mod.hostsAgentChats()).toBe(false);
    },
  );

  test('a folder opened in the local app offers agent chats before its server answers', async () => {
    stubDesktop('standard', 'main');
    const mod = await import('./agent-host');
    await showLocalBrain();
    expect(mod.hostsAgentChats()).toBe(true);
  });

  test('a terminal window in the Cloud app hosts no agents of its own', async () => {
    stubDesktop('cloud', 'terminal');
    const mod = await import('./agent-host');
    expect(mod.desktopHostsAgents()).toBe(false);
  });

  test('a browser window keeps talking to its brain server', async () => {
    const mod = await import('./agent-host');
    const { setBrainRuntime: setFreshBrainRuntime } = await import('@/lib/runtime-profile');
    setFreshBrainRuntime(true);
    expect(mod.desktopHostsAgents()).toBe(false);
    expect(await mod.connectAgentHostApi({ validation: 'except-outputs' })).toBeUndefined();
  });
});

describe('an endpoint read that fails', () => {
  test('a request that is not chat fails with the cause and leaves the agent host marked up', async () => {
    const endpoint = stubDesktop('cloud', 'main');
    const failure = new Error('ipc closed');
    endpoint.mockRejectedValueOnce(failure);
    await showLocalBrain();
    const mod = await import('./agent-host');
    const { setBrainRuntime: setFreshBrainRuntime } = await import('@/lib/runtime-profile');
    setFreshBrainRuntime(true);
    await expect(mod.connectAgentHostApi({ validation: 'except-outputs' })).rejects.toBe(failure);
    expect(mod.agentHostUnavailable()).toBe(false);
  });
});
