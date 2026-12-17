import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { queryClient } from '../query-client';
import { loadResource } from '../resource';
import { ResourceError } from '../resource-error';
import { agentCatalog } from './agent-catalog';

const AGENT_HOST_CATALOG = 'http://127.0.0.1:4000/v1/local/agents/catalog';

const CATALOG = {
  agents: [
    {
      id: 'claude-acp',
      name: 'Claude',
      version: '1',
      source: 'registry',
      supported: true,
      featured: true,
    },
  ],
  stale: false,
  registryUnreachable: false,
  maxThreads: 4,
};

const NO_IN_APP_AGENTS = {
  agents: [],
  stale: false,
  registryUnreachable: false,
  maxThreads: 8,
  unavailable: true,
};

let sent: string[];

function replyWith(...replies: (() => Response | Promise<Response>)[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string) => {
      sent.push(String(url));
      const reply = replies[Math.min(sent.length, replies.length) - 1];
      if (reply === undefined) throw new Error('no reply');
      return reply();
    }),
  );
}

async function failureOf(load: Promise<unknown>): Promise<ResourceError> {
  const error = await load.then(
    () => expect.unreachable('the load resolved'),
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ResourceError);
  return error as ResourceError;
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

beforeEach(() => {
  sent = [];
  window.okDesktop = {
    config: { mcpLauncher: 'cloud' },
    agents: {
      endpoint: async () => ({
        brainId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
        endpoint: {
          threadUrl: 'ws://127.0.0.1:4000/collab/thread?token=t',
          apiBase: 'http://127.0.0.1:4000',
          token: 't',
        },
      }),
    },
  } as unknown as OkDesktopBridge;
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://ok.example.com')), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    name: 'Notes',
  });
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  delete window.okDesktop;
  setBrainRuntime(false);
  __resetServerCapabilitiesStoreForTests();
});

describe('a desktop window that shows no brain', () => {
  test('reports no in-app agents and sends no catalog request', async () => {
    switchBrainScope({ brainPath: null });
    replyWith(() => new Response(null, { status: 404 }));

    expect(await loadResource(agentCatalog, {})).toMatchObject({ agents: [], unavailable: true });
    expect(sent).toEqual([]);
  });
});

describe("the Cloud desktop app's agent host catalog", () => {
  test('reports the agent host has no in-app agents when the catalog reports a defined 404', async () => {
    replyWith(() =>
      Response.json({ defined: true, code: 'NOT_FOUND', message: 'refused' }, { status: 404 }),
    );

    expect(await loadResource(agentCatalog, {})).toEqual(NO_IN_APP_AGENTS);
    expect(sent).toEqual([AGENT_HOST_CATALOG]);
  });

  test('returns the answer, keeping what a newer agent host added and leaving out agents of a source this app cannot launch', async () => {
    const launchable = { ...CATALOG.agents[0], pinned: true };
    const marketplace = { ...CATALOG.agents[0], id: 'marketplace-agent', source: 'marketplace' };
    replyWith(() => Response.json({ ...CATALOG, agents: [launchable, marketplace], extra: true }));

    expect(await loadResource(agentCatalog, {})).toEqual({
      ...CATALOG,
      agents: [launchable],
      extra: true,
    });
    expect(sent).toEqual([AGENT_HOST_CATALOG]);
  });

  test('fails a refusal with its status and message', async () => {
    replyWith(() =>
      Response.json({ code: 'FORBIDDEN', message: 'Origin not allowed.' }, { status: 403 }),
    );

    const error = await failureOf(loadResource(agentCatalog, {}));

    expect(error).toMatchObject({
      message: 'Origin not allowed.',
      status: 403,
      source: 'api',
      transient: false,
    });
    expect(sent).toHaveLength(1);
  });

  test("waits as long as an unavailable agent host's Retry-After asks before its one retry", async () => {
    const unavailable = () =>
      Response.json(
        { code: 'SERVICE_UNAVAILABLE', message: 'Agent registry unreachable.' },
        { status: 503, headers: { 'retry-after': '0' } },
      );
    replyWith(unavailable, unavailable);

    const error = await failureOf(loadResource(agentCatalog, {}));

    expect(error).toMatchObject({ status: 503, source: 'api', transient: true, retryAfterMs: 0 });
    expect(sent).toHaveLength(2);
  });

  test('gives up on a catalog request the agent host holds open past the one catalog deadline', async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (url: URL | string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            sent.push(String(url));
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );

    const pending = failureOf(loadResource(agentCatalog, {}));
    await vi.waitFor(() => expect(sent).toEqual([AGENT_HOST_CATALOG]));
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));

    expect(await pending).toMatchObject({ status: null, source: 'transport', transient: true });
  });

  test('fails a body that is not JSON at once, as an answer that is not the API', async () => {
    replyWith(() => new Response('<html>proxy error</html>', { status: 200 }));

    const error = await failureOf(loadResource(agentCatalog, {}));

    expect(error).toMatchObject({ status: 200, source: 'gateway', transient: false });
    expect(sent).toHaveLength(1);
  });

  test('retries one answer whose body was cut off, as a transport failure', async () => {
    const cutOff = () =>
      new Response(
        new ReadableStream({
          pull: (controller) => controller.error(new TypeError('network error')),
        }),
        { status: 200 },
      );
    replyWith(cutOff, cutOff);

    const error = await failureOf(loadResource(agentCatalog, {}));

    expect(error).toMatchObject({
      status: null,
      source: 'transport',
      transient: true,
    });
    expect(sent).toHaveLength(2);
  });

  test('gives up on a desktop app that never names its agent host, as a transport failure', async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const endpoint = vi.fn(() => new Promise<never>(() => undefined));
    window.okDesktop = {
      config: { mcpLauncher: 'cloud' },
      agents: { endpoint },
    } as unknown as OkDesktopBridge;

    const pending = failureOf(loadResource(agentCatalog, {}));
    await vi.waitFor(() => expect(endpoint).toHaveBeenCalled());
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));

    expect(await pending).toMatchObject({ status: null, source: 'transport', transient: true });
    expect(sent).toEqual([]);
  });

  test('retries one request that never reached the agent host, as a transport failure', async () => {
    replyWith(
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => Promise.reject(new TypeError('Failed to fetch')),
    );

    const error = await failureOf(loadResource(agentCatalog, {}));

    expect(error).toMatchObject({ status: null, source: 'transport', transient: true });
    expect(error.cause).toBeInstanceOf(TypeError);
    expect(sent).toHaveLength(2);
  });
});

describe('the local server catalog without a desktop agent host', () => {
  beforeEach(() => {
    delete window.okDesktop;
    switchBrainScope({ brainPath: null });
  });

  function refusal(status: number, code: string, defined = false): Response {
    return Response.json({ defined, code, message: 'refused' }, { status });
  }

  test('the local server returns its agents and thread limit', async () => {
    replyWith(() => Response.json(CATALOG));

    await expect(loadResource(agentCatalog, {})).resolves.toEqual(CATALOG);
    expect(sent).toEqual([`${window.location.origin}/v1/local/agents/catalog`]);
  });

  test('a local server that runs no agents means a host without in-app agents, not an error', async () => {
    replyWith(() => refusal(404, 'NOT_FOUND', true));

    await expect(loadResource(agentCatalog, {})).resolves.toEqual(NO_IN_APP_AGENTS);
  });

  test('a server without the catalog procedure fails the read rather than reading as no agents', async () => {
    replyWith(() =>
      Response.json({ code: 'NOT_FOUND', message: 'Route not found' }, { status: 404 }),
    );

    await expect(loadResource(agentCatalog, {})).rejects.toMatchObject({
      status: 404,
      source: 'api',
    });
  });

  test('a cloud project in the browser has no in-app agents and asks no server', async () => {
    replyWith(() => Response.json(CATALOG));
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: false });

    await expect(loadResource(agentCatalog, {})).resolves.toEqual(NO_IN_APP_AGENTS);
    expect(sent).toEqual([]);
  });

  test('a store-backed folder whose server runs agents reads their catalog from it', async () => {
    replyWith(() => Response.json(CATALOG));
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: true });

    await expect(loadResource(agentCatalog, {})).resolves.toEqual(CATALOG);
    expect(sent).toEqual([`${window.location.origin}/v1/local/agents/catalog`]);
  });

  test('any other refusal fails the catalog read with its status', async () => {
    replyWith(() => refusal(503, 'SERVICE_UNAVAILABLE'));

    await expect(loadResource(agentCatalog, {})).rejects.toMatchObject({
      status: 503,
      source: 'api',
      transient: true,
    });
  });
});
