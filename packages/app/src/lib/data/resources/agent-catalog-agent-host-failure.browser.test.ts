import { afterEach, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { queryClient } from '../query-client';
import { loadResource } from '../resource';
import { ResourceError } from '../resource-error';
import { agentCatalog } from './agent-catalog';

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.okDesktop;
  setBrainRuntime(false);
});

test('a failed request for the agent host address fails the catalog as a transport failure, not as no in-app agents', async () => {
  const endpoint = vi.fn(async () => {
    throw new Error('agent host unavailable');
  });
  window.okDesktop = {
    config: { mcpLauncher: 'cloud', projectKind: 'cloud' },
    agents: { endpoint },
  } as unknown as OkDesktopBridge;
  setBrainRuntime(true);
  vi.stubGlobal('fetch', vi.fn());

  const error = await loadResource(agentCatalog, {}).then(
    () => expect.unreachable('the load resolved'),
    (reason: unknown) => reason,
  );

  expect(error).toBeInstanceOf(ResourceError);
  expect(error).toMatchObject({
    message: 'agent host unavailable',
    source: 'transport',
    transient: true,
  });
  expect(endpoint).toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
