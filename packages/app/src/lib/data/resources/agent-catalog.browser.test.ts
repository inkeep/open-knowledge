import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { queryClient } from '../query-client';
import { loadResource } from '../resource';
import { ResourceError } from '../resource-error';
import { agentCatalog } from './agent-catalog';

const AGENT_HOST_CATALOG = 'http://127.0.0.1:4000/api/acp/catalog?token=t';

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
  maxThreads: 4,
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

  test('fails a refusal with its status, problem title and Retry-After', async () => {
    replyWith(() =>
      Response.json(
        { type: 'urn:openknowledge:error:forbidden', title: 'Origin not allowed.', status: 403 },
        { status: 403, headers: { 'Retry-After': '7' } },
      ),
    );

    const error = await failureOf(loadResource(agentCatalog, {}));

    expect(error).toMatchObject({
      message: 'Origin not allowed.',
      status: 403,
      source: 'api',
      retryAfterMs: 7_000,
      transient: false,
    });
    expect(sent).toHaveLength(1);
  });

  test('fails a body that is not JSON at once, as a client failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    replyWith(() => new Response('<html>proxy error</html>', { status: 200 }));

    const error = await failureOf(loadResource(agentCatalog, {}));

    expect(error).toMatchObject({ status: null, source: 'client', transient: false });
    expect(sent).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith('[resources] public API response this build cannot read', {
      procedure: 'GET /api/acp/catalog',
      status: 200,
      fields: [],
    });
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
      message: 'Connection dropped',
      status: null,
      source: 'transport',
      transient: true,
    });
    expect(sent).toHaveLength(2);
  });

  test('gives up on a request the agent host never answers, as a transport failure', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (url: URL | string, init: RequestInit = {}) =>
          new Promise<Response>((_, reject) => {
            sent.push(String(url));
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      ),
    );

    const pending = failureOf(loadResource(agentCatalog, {}));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    const error = await pending;

    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(error).toMatchObject({
      message: "The server didn't respond in time.",
      status: null,
      source: 'transport',
      transient: true,
    });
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
