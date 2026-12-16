import { afterEach, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { queryClient } from '../query-client';
import { loadResource } from '../resource';
import { agentCatalog } from './agent-catalog';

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

function answer(response: () => Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response()),
  );
}

function refusal(status: number, code: string, defined = false): Response {
  return Response.json({ defined, code, message: 'refused' }, { status });
}

function requestedUrls(): string[] {
  return vi.mocked(fetch).mock.calls.map(([url]) => String(url));
}

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
  delete window.okDesktop;
  setBrainRuntime(false);
  __resetServerCapabilitiesStoreForTests();
});

test('the local server returns its agents and thread limit', async () => {
  answer(() => Response.json(CATALOG));

  await expect(loadResource(agentCatalog, {})).resolves.toEqual(CATALOG);
  expect(requestedUrls()).toEqual([`${window.location.origin}/v1/local/agents/catalog`]);
});

test('a local server that runs no agents means a host without in-app agents, not an error', async () => {
  answer(() => refusal(404, 'NOT_FOUND', true));

  await expect(loadResource(agentCatalog, {})).resolves.toEqual(NO_IN_APP_AGENTS);
});

test('a server without the catalog procedure fails the read rather than reading as no agents', async () => {
  answer(() => Response.json({ code: 'NOT_FOUND', message: 'Route not found' }, { status: 404 }));

  await expect(loadResource(agentCatalog, {})).rejects.toMatchObject({
    status: 404,
    source: 'api',
  });
});

test('a cloud project in the browser has no in-app agents and asks no server', async () => {
  answer(() => Response.json(CATALOG));
  setBrainRuntime(true);
  setAdvertisedServerCapabilities({ agentThreads: false });

  await expect(loadResource(agentCatalog, {})).resolves.toEqual(NO_IN_APP_AGENTS);
  expect(fetch).not.toHaveBeenCalled();
});

test('a store-backed folder whose server runs agents reads their catalog from it', async () => {
  answer(() => Response.json(CATALOG));
  setBrainRuntime(true);
  setAdvertisedServerCapabilities({ agentThreads: true });

  await expect(loadResource(agentCatalog, {})).resolves.toEqual(CATALOG);
  expect(requestedUrls()).toEqual([`${window.location.origin}/v1/local/agents/catalog`]);
});

test('any other refusal fails the catalog read with its status', async () => {
  answer(() => refusal(503, 'SERVICE_UNAVAILABLE'));

  await expect(loadResource(agentCatalog, {})).rejects.toMatchObject({
    status: 503,
    source: 'api',
    transient: true,
  });
});

test('the Cloud desktop app reads the catalog from its agent host', async () => {
  window.okDesktop = {
    config: { mcpLauncher: 'cloud', mode: 'editor', projectKind: 'cloud' },
    agents: {
      endpoint: async () => ({
        brainId: null,
        endpoint: {
          threadUrl: 'ws://127.0.0.1:4000/collab/thread?token=t',
          apiBase: 'http://127.0.0.1:4000',
          token: 't',
        },
      }),
    },
  } as unknown as OkDesktopBridge;
  setBrainRuntime(true);
  answer(() => Response.json(CATALOG));

  await expect(loadResource(agentCatalog, {})).resolves.toEqual(CATALOG);
  expect(requestedUrls()).toEqual(['http://127.0.0.1:4000/v1/local/agents/catalog']);

  queryClient.clear();
  answer(() => refusal(404, 'NOT_FOUND', true));
  await expect(loadResource(agentCatalog, {})).resolves.toEqual(NO_IN_APP_AGENTS);
});
