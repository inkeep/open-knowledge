import { cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { setBrainRuntime } from '@/lib/runtime-profile';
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

const backing = new Map<string, string>();
if (typeof globalThis.localStorage === 'undefined') {
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => void backing.set(key, value),
    removeItem: (key: string) => void backing.delete(key),
    clear: () => backing.clear(),
  };
}

const catalog: AgentCatalog = {
  agents: [
    {
      id: 'claude-acp',
      name: 'Claude',
      version: '1',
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

function Harness() {
  useHydrateRegisteredAgentMeta();
  return null;
}

function CatalogObserver({ enabled }: { enabled: boolean }) {
  useAgentCatalogQuery(enabled);
  return null;
}

beforeEach(() => {
  setBrainRuntime(false);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  globalThis.fetch = vi.fn(async () => Response.json(catalog)) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  delete (window as { okDesktop?: unknown }).okDesktop;
  __resetServerCapabilitiesStoreForTests();
});

describe('useAgentCatalogQuery', () => {
  test('a failed catalog read is logged once however many instances observe the shared query', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.fetch = vi.fn(
      async () => new Response('{}', { status: 500 }),
    ) as unknown as typeof fetch;

    render(
      <>
        <CatalogObserver enabled />
        <CatalogObserver enabled={false} />
      </>,
    );

    await waitFor(() => expect(consoleError).toHaveBeenCalled());
    expect(
      consoleError.mock.calls.filter(
        ([message]) => message === '[acp-catalog] agent catalog request failed',
      ),
    ).toHaveLength(1);
    consoleError.mockRestore();
  });
});

describe('useHydrateRegisteredAgentMeta', () => {
  test('fills a seeded agent brand icon from the catalog on mount', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude' });
    expect(getDefaultRegisteredAgent()?.iconUrl).toBeUndefined();

    render(<Harness />);

    await waitFor(() =>
      expect(getDefaultRegisteredAgent()?.iconUrl).toBe('https://registry.example/claude.svg'),
    );
  });
});

describe('useAgentCatalogEnabled', () => {
  function installDesktop(mcpLauncher: 'cloud'): void {
    (window as { okDesktop?: unknown }).okDesktop = {
      config: { mcpLauncher },
      agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    };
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
