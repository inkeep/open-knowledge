import { afterEach, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { queryClient } from '../query-client';
import { loadResource } from '../resource';
import { agentCatalog } from './agent-catalog';

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
  delete window.okDesktop;
  setBrainRuntime(false);
});

test('a single file the Cloud desktop app gives no agent host has no in-app agents and sends no catalog request', async () => {
  const endpoint = vi.fn(async () => ({ brainId: null, endpoint: null }));
  window.okDesktop = {
    config: {
      mcpLauncher: 'cloud',
      projectPath: '/Users/me/notes',
      singleFile: true,
    },
    agents: { endpoint },
  } as unknown as OkDesktopBridge;
  setBrainRuntime(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        { title: 'This endpoint was removed; update Open Knowledge', status: 410 },
        { status: 410 },
      ),
    ),
  );

  await expect(loadResource(agentCatalog, {})).resolves.toEqual({
    agents: [],
    stale: false,
    registryUnreachable: false,
    maxThreads: 8,
    unavailable: true,
  });
  expect(endpoint).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});
