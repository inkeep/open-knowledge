import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

type ProviderHandler = () => void;

interface FakeProvider {
  emitSynced(): void;
  dropConnection(): void;
}

let provider: FakeProvider | null = null;
let refreshServerInfoHook: () => Promise<unknown> = async () => {};

vi.doMock('@hocuspocus/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hocuspocus/provider')>();
  class FakeHocuspocusProvider {
    private readonly handlers = new Map<string, ProviderHandler[]>();
    synced = false;
    awareness = {
      getStates: () => new Map(),
      on: () => {},
      off: () => {},
    };

    constructor() {
      provider = this;
    }

    on(event: string, handler: ProviderHandler) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    }

    emitSynced() {
      this.synced = true;
      for (const handler of this.handlers.get('synced') ?? []) handler();
    }

    dropConnection() {
      this.synced = false;
    }

    connect = async () => {};
    disconnect = () => {};
    destroy() {}
  }

  return { ...actual, HocuspocusProvider: FakeHocuspocusProvider };
});

vi.doMock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainSkills: (operation: string) => fetch(`brain:${operation}`),
}));

vi.doMock('@/lib/managed-collaboration-provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/managed-collaboration-provider')>();
  const { HocuspocusProvider } = await import('@hocuspocus/provider');
  return {
    ...actual,
    createCollaborationProvider: () => new HocuspocusProvider({ name: '__system__' }),
    manageCollaborationProvider: () => {},
  };
});

vi.doMock('@/lib/brain-capabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-capabilities')>();
  return {
    ...actual,
    getBrowserBrainPrincipal: () => null,
    getControlPlane: () => ({ kind: 'local' }),
    isDesktopPage: () => false,
    isShellPage: () => false,
  };
});
vi.doMock('@/lib/brain-session-ended', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-session-ended')>();
  return {
    ...actual,
    reportBrainAccountChanged: () => {},
    registerBrainSessionRestore: () => () => {},
  };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      collabUrl: 'ws://localhost:1/collab',
      collaborationSession: { attach: () => {}, detach: () => {} },
      setSystemProvider: () => {},
      updateServerInstanceId: () => {},
      observeDiskAck: () => {},
      refreshServerInfo: () => refreshServerInfoHook(),
    }),
  };
});

const originalFetch = globalThis.fetch;
let refreshing: Promise<unknown> = Promise.resolve();

interface ServerSkills {
  names: string[];
  revision?: string;
  serverInfo: 'ok' | 'down';
}

function skillsBody(server: ServerSkills) {
  return {
    skills: server.names.map((name) => ({
      scope: 'project',
      name,
      path: `.agents/skills/${name}/SKILL.md`,
      installed: false,
      hosts: [],
    })),
    truncated: false,
    ...(server.revision === undefined ? {} : { revision: server.revision }),
  };
}

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

async function mountTab(server: ServerSkills) {
  const { brainServerReadAnswer } = await import('@/test-utils/brain-server-reads.test-helper');
  const requests: string[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const serverRead = brainServerReadAnswer(url, {
      status: { skillsRevision: server.revision ?? null },
    });
    if (serverRead !== undefined) {
      if (server.serverInfo === 'down') throw new TypeError('Failed to fetch');
      return serverRead;
    }
    if (url === 'brain:list') return jsonResponse(skillsBody(server));
    throw new Error(`unexpected request ${url}`);
  }) as unknown as typeof fetch;

  const { setBrainRuntime } = await import('@/lib/runtime-profile');
  setBrainRuntime(true);
  const { refreshServerInfo } = await import('@/lib/server-info-refresh');
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
    observeDiskAckBatch: () => {},
  } as unknown as Parameters<typeof refreshServerInfo>[0];
  refreshServerInfoHook = () => {
    refreshing = refreshServerInfo(pool);
    return refreshing;
  };
  const { SystemDocSubscriber } = await import('@/components/SystemDocSubscriber');
  const { useSkills } = await import('./use-skills');

  function Probe() {
    const state = useSkills();
    return (
      <div data-testid="skills">
        {state.status === 'ready' ? state.data.map((skill) => skill.name).join(',') : state.status}
      </div>
    );
  }

  render(
    <>
      <SystemDocSubscriber />
      <Probe />
    </>,
  );
  act(() => provider?.emitSynced());
  await settle();
  await waitFor(() =>
    expect(screen.getByTestId('skills').textContent).toBe(server.names.join(',')),
  );

  const count = (path: string) => requests.filter((url) => url.endsWith(path)).length;
  return {
    skillsReads: () => count('brain:list'),
    serverInfoReads: () => count('/server/status'),
    async reconnect() {
      act(() => provider?.dropConnection());
      act(() => provider?.emitSynced());
      await settle();
    },
  };
}

async function settle() {
  await act(async () => {
    await refreshing;
    await vi.advanceTimersByTimeAsync(1_000);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  provider = null;
  refreshServerInfoHook = async () => {};
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

test('reconnects with unchanged skills read the skills list no more', async () => {
  const tab = await mountTab({ names: ['pdf'], revision: 'rev-1', serverInfo: 'ok' });
  const loaded = tab.skillsReads();

  for (let i = 0; i < 5; i++) await tab.reconnect();

  expect(tab.serverInfoReads()).toBe(5);
  expect(tab.skillsReads()).toBe(loaded);
  expect(screen.getByTestId('skills').textContent).toBe('pdf');
});

test('a skill added while the tab was disconnected shows after the reconnect', async () => {
  const server: ServerSkills = { names: ['pdf'], revision: 'rev-1', serverInfo: 'ok' };
  const tab = await mountTab(server);
  const loaded = tab.skillsReads();

  act(() => provider?.dropConnection());
  server.names = ['pdf', 'csv'];
  server.revision = 'rev-2';
  act(() => provider?.emitSynced());
  await settle();

  await waitFor(() => expect(screen.getByTestId('skills').textContent).toBe('pdf,csv'));
  expect(tab.skillsReads()).toBe(loaded + 1);

  await tab.reconnect();
  expect(tab.skillsReads()).toBe(loaded + 1);
});

test('a reconnect rereads skills when the server reports no skills revision', async () => {
  const server: ServerSkills = { names: ['pdf'], serverInfo: 'ok' };
  const tab = await mountTab(server);
  const loaded = tab.skillsReads();

  server.names = ['pdf', 'csv'];
  await tab.reconnect();

  await waitFor(() => expect(screen.getByTestId('skills').textContent).toBe('pdf,csv'));
  expect(tab.skillsReads()).toBe(loaded + 1);
});

test('a reconnect rereads skills when the server info read fails', async () => {
  const server: ServerSkills = { names: ['pdf'], revision: 'rev-1', serverInfo: 'ok' };
  const tab = await mountTab(server);
  const loaded = tab.skillsReads();

  server.serverInfo = 'down';
  server.names = ['pdf', 'csv'];
  server.revision = 'rev-2';
  await tab.reconnect();

  await waitFor(() => expect(screen.getByTestId('skills').textContent).toBe('pdf,csv'));
  expect(tab.skillsReads()).toBe(loaded + 1);
});
