import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { useInstalledAgents } from './useInstalledAgents';

function installDesktop(brainKind: 'local' | 'cloud' = 'local') {
  const detectProtocol = vi.fn(async (_scheme: string) => ({ installed: false }));
  (window as { okDesktop?: unknown }).okDesktop = {
    config: { projectKind: brainKind },
    shell: { detectProtocol },
  };
  return detectProtocol;
}

function spyLocalInstalledRequests() {
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({}, { status: 200 }));
  return () =>
    fetchSpy.mock.calls.filter(([input]) =>
      String(input instanceof Request ? input.url : input).includes('/v1/local/agents/installed'),
    );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  setBrainRuntime(false);
  delete (window as { okDesktop?: unknown }).okDesktop;
  __resetServerCapabilitiesStoreForTests();
});

describe('useInstalledAgents install probes', () => {
  test('a local project in the desktop app probes for installed agent apps', async () => {
    const detectProtocol = installDesktop();
    setBrainRuntime(false);
    renderHook(() => useInstalledAgents());
    await waitFor(() => expect(detectProtocol).toHaveBeenCalled());
  });

  test('a store-backed folder whose server runs agents probes for installed agent apps', async () => {
    const detectProtocol = installDesktop();
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ agentThreads: true });
    renderHook(() => useInstalledAgents());
    await waitFor(() => expect(detectProtocol).toHaveBeenCalled());
  });

  test('a single-file window that runs no agent threads still probes, since handoff targets are external apps', async () => {
    const detectProtocol = installDesktop();
    setBrainRuntime(false);
    setAdvertisedServerCapabilities({ agentThreads: false });
    const { result } = renderHook(() => useInstalledAgents());
    await waitFor(() => expect(detectProtocol).toHaveBeenCalled());
    await waitFor(() =>
      expect(Object.values(result.current.states).some((state) => state.installed === false)).toBe(
        true,
      ),
    );
  });

  test('a local page in the browser asks its own server which agent apps are installed', async () => {
    const installedRequests = spyLocalInstalledRequests();
    window.history.replaceState(null, '', '/#/notes/readme');
    renderHook(() => useInstalledAgents());
    await waitFor(() => expect(installedRequests()).toHaveLength(1));
  });

  test('a cloud project in the browser never asks for installed agent apps, since Cloud serves no local API', async () => {
    const installedRequests = spyLocalInstalledRequests();
    window.history.replaceState(null, '', '/projects/p-1/notes/readme');
    renderHook(() => useInstalledAgents());
    await vi.dynamicImportSettled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(installedRequests()).toHaveLength(0);
  });
});
