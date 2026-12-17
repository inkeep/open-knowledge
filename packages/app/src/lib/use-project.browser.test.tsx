import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from './server-capabilities-store';
import { useBrain } from './use-brain';

const originalUrl = location.href;
const originalHistoryState: unknown = history.state;
const fetchBrain = vi.fn(async (_input: RequestInfo | URL) =>
  Response.json({
    kind: 'local',
    id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
    name: 'Repo',
    alias: 'repo',
    description: '',
    folder: '/repo',
  }),
);

beforeEach(() => {
  fetchBrain.mockClear();
  history.replaceState(null, '', '/');
  vi.stubGlobal('fetch', fetchBrain);
});

afterEach(() => {
  cleanup();
  __resetServerCapabilitiesStoreForTests();
  vi.unstubAllGlobals();
  history.replaceState(originalHistoryState, '', originalUrl);
});

describe('useProject in a browser', () => {
  test('waits for the server to confirm local files before asking for the local project', async () => {
    const { result } = renderHook(() => useBrain());
    await act(async () => {});
    expect(result.current).toBeNull();
    expect(fetchBrain).not.toHaveBeenCalled();

    act(() => setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } }));
    await waitFor(() =>
      expect(result.current).toEqual({ contentDir: '/repo', pathSeparator: '/' }),
    );
    expect(fetchBrain.mock.calls.map(([input]) => String(input))).toEqual([
      `${window.location.origin}/v1/brains/local`,
    ]);
  });

  test('never asks a server without local files for the local project', async () => {
    const { result } = renderHook(() => useBrain());
    await act(async () =>
      setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false } }),
    );

    expect(fetchBrain).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
  });
});
