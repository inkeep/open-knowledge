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

test('gives up on an agent host address the desktop never hands over, as a transport failure, without sending', async () => {
  const endpoint = vi.fn(() => new Promise<never>(() => {}));
  window.okDesktop = {
    config: { mcpLauncher: 'cloud', projectKind: 'cloud' },
    agents: { endpoint },
  } as unknown as OkDesktopBridge;
  setBrainRuntime(true);
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  vi.stubGlobal('fetch', vi.fn());

  const pending = loadResource(agentCatalog, {}).then(
    () => expect.unreachable('the load resolved'),
    (reason: unknown) => reason,
  );
  await vi.waitFor(() => expect(endpoint).toHaveBeenCalledTimes(1));
  deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  const error = await pending;

  expect(error).toBeInstanceOf(ResourceError);
  expect(error).toMatchObject({
    message: "The server didn't respond in time.",
    source: 'transport',
    transient: true,
  });
  expect(fetch).not.toHaveBeenCalled();
});
