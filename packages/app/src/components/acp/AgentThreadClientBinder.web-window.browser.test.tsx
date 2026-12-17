import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { desktopHostsAgents } from '@/lib/acp/agent-host';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { AgentThreadClientBinder } from './AgentThreadClientBinder';

vi.mock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: 'ws://127.0.0.1:5173/collab',
    attempts: 1,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

function threadUrlsSet(): () => Array<string | null> {
  const setUrl = vi.spyOn(getAgentThreadClient(), 'setUrl').mockImplementation(() => {});
  return () => setUrl.mock.calls.map(([url]) => url);
}

afterEach(async () => {
  cleanup();
  await vi.dynamicImportSettled();
  vi.restoreAllMocks();
  setBrainRuntime(false);
  __resetServerCapabilitiesStoreForTests();
});

describe('a browser window without a desktop agent host', () => {
  test('a store-backed folder whose server runs agents points the thread client at its own server', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: true });
    const urls = threadUrlsSet();

    render(<AgentThreadClientBinder />);

    expect(desktopHostsAgents()).toBe(false);
    expect(urls()).toEqual(['ws://127.0.0.1:5173/collab/thread']);
  });

  test('a standard server that runs no agents gives the thread client no channel', () => {
    setBrainRuntime(false);
    setAdvertisedServerCapabilities({ agentThreads: false });
    const urls = threadUrlsSet();

    render(<AgentThreadClientBinder />);

    expect(urls()).toEqual([null]);
  });

  test('a cloud project in the browser gives the thread client no channel', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: false });
    const urls = threadUrlsSet();

    render(<AgentThreadClientBinder />);

    expect(urls()).toEqual([null]);
  });
});
