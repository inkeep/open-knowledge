import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const originalFetch = globalThis.fetch;
const requests: string[] = [];

beforeEach(() => {
  vi.resetModules();
  requests.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json({
      kind: 'local',
      id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
      name: 'Repo',
      alias: 'repo',
      description: '',
      folder: '/repo',
    });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

async function load() {
  await import('@inkeep/openknowledge-core/public-api');
  const capabilities = await import('./server-capabilities-store');
  const { useBrain } = await import('./use-brain');
  return { capabilities, useProject: useBrain };
}

describe('useProject in a browser', () => {
  test('waits for the server to confirm local files before asking for the local project', async () => {
    const { capabilities, useProject: useBrain } = await load();
    const { result } = renderHook(() => useBrain());
    await act(async () => {});
    expect(requests).toEqual([]);

    act(() =>
      capabilities.setAdvertisedServerCapabilities({
        brainCapabilities: { localFs: true, localGit: false },
      }),
    );
    await waitFor(() =>
      expect(result.current).toEqual({ contentDir: '/repo', pathSeparator: '/' }),
    );
    expect(requests).toEqual([`${window.location.origin}/v1/brains/local`]);
  });

  test('never asks a server without local files for the local project', async () => {
    const { capabilities, useProject: useBrain } = await load();
    const { result } = renderHook(() => useBrain());
    act(() =>
      capabilities.setAdvertisedServerCapabilities({
        brainCapabilities: { localFs: false, localGit: false },
      }),
    );
    await act(async () => {});
    expect(requests).toEqual([]);
    expect(result.current).toBeNull();
  });
});
