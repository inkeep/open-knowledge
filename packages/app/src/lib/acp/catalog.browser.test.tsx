import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { __resetBrainRuntimeForTests, setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import type { AgentCatalog } from './catalog';
import {
  useAgentCatalogEnabled,
  useAgentCatalogQuery,
  useHydrateRegisteredAgentMeta,
} from './catalog';
import {
  getDefaultRegisteredAgent,
  registerAgent,
  reloadRegisteredAgentsFromStorage,
} from './registered-agents';

const catalog: AgentCatalog = {
  agents: [
    {
      id: 'claude-acp',
      name: 'Claude',
      version: '1',
      description: null,
      license: null,
      website: null,
      harness: null,
      source: 'registry',
      supported: true,
      featured: true,
      iconUrl: 'https://registry.example/claude.svg',
    },
  ],
  stale: false,
  registryUnreachable: false,
  maxThreads: 8,
};

beforeEach(() => {
  setBrainRuntime(false);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

afterEach(async () => {
  cleanup();
  await queryClient.cancelQueries();
  queryClient.clear();
  vi.unstubAllGlobals();
  __resetServerCapabilitiesStoreForTests();
  __resetBrainRuntimeForTests();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('useAgentCatalogQuery', () => {
  test('a failed catalog read is logged once however many instances observe the shared query', async ({
    onTestFinished,
  }) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }));

    const { result } = renderHook(() => ({
      fetchingObserver: useAgentCatalogQuery(),
      passiveObserver: useAgentCatalogQuery(false),
    }));

    await waitFor(() => {
      const { fetchingObserver, passiveObserver } = result.current;
      expect(fetchingObserver.error).toBeInstanceOf(Error);
      expect(passiveObserver.error).toBe(fetchingObserver.error);
    });
    expect(
      consoleError.mock.calls.filter(
        ([message]) => message === '[acp-catalog] agent catalog request failed',
      ),
    ).toHaveLength(1);
  });
});

describe('useHydrateRegisteredAgentMeta', () => {
  test('fills a seeded agent brand icon from the catalog on mount', async () => {
    vi.stubGlobal('fetch', async () => Response.json(catalog));
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude' });
    expect(getDefaultRegisteredAgent()?.iconUrl).toBeUndefined();

    renderHook(useHydrateRegisteredAgentMeta);

    await waitFor(() =>
      expect(getDefaultRegisteredAgent()?.iconUrl).toBe('https://registry.example/claude.svg'),
    );
  });
});

describe('useAgentCatalogEnabled', () => {
  function installDesktop(mcpLauncher: 'cloud'): void {
    vi.stubGlobal('okDesktop', {
      config: { mcpLauncher },
      agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    });
  }

  test('a local project fetches the catalog', () => {
    expect(renderHook(() => useAgentCatalogEnabled()).result.current).toBe(true);
  });

  test('a cloud project in the Cloud desktop app fetches the catalog with no lab choice', () => {
    installDesktop('cloud');
    setBrainRuntime(true);
    expect(renderHook(() => useAgentCatalogEnabled()).result.current).toBe(true);
  });

  test('a store-backed folder whose server runs agents fetches the catalog', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: true });
    expect(renderHook(() => useAgentCatalogEnabled()).result.current).toBe(true);
  });

  test('a standard server that runs no agents does not fetch the catalog', () => {
    setBrainRuntime(false);
    setAdvertisedServerCapabilities({ agentThreads: false });
    expect(renderHook(() => useAgentCatalogEnabled()).result.current).toBe(false);
  });

  test('a cloud project in the browser does not fetch the catalog', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: false });
    expect(renderHook(() => useAgentCatalogEnabled()).result.current).toBe(false);
  });
});
