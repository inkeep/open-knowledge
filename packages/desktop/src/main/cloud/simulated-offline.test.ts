import { describe, expect, test, vi } from 'vitest';
import { createSimulatedOfflineSwitch, simulateOfflineAvailable } from './simulated-offline.ts';

describe('where Simulate Offline is offered', () => {
  test('every unpackaged build offers it', () => {
    expect(simulateOfflineAvailable({ packaged: false, env: {}, builtIn: false })).toBe(true);
  });

  test('a packaged build hides it unless the build or the launch opts in', () => {
    expect(simulateOfflineAvailable({ packaged: true, env: {}, builtIn: false })).toBe(false);
    expect(simulateOfflineAvailable({ packaged: true, env: {}, builtIn: true })).toBe(true);
    expect(
      simulateOfflineAvailable({
        packaged: true,
        env: { OK_DESKTOP_SIMULATE_OFFLINE: '1' },
        builtIn: false,
      }),
    ).toBe(true);
    expect(
      simulateOfflineAvailable({
        packaged: true,
        env: { OK_DESKTOP_SIMULATE_OFFLINE: 'true' },
        builtIn: false,
      }),
    ).toBe(false);
  });

  test('a packaged build made without the flag hides it', () => {
    expect(simulateOfflineAvailable({ packaged: true, env: {} })).toBe(false);
  });
});

function backgroundProcess(initial: boolean) {
  let value = initial;
  const requests: { kind: string; params: { enabled?: boolean } }[] = [];
  return {
    requests,
    value: () => value,
    ask: async (kind: string, params: { enabled?: boolean }) => {
      requests.push({ kind, params });
      if (params.enabled !== undefined) value = params.enabled;
      return { answered: true as const, reply: { enabled: value } };
    },
  };
}

describe('Simulate Offline through the background process', () => {
  test("reads the background process's value, and turns it on and off there", async () => {
    const host = backgroundProcess(true);
    const offline = createSimulatedOfflineSwitch({ ask: host.ask, logger: { warn: vi.fn() } });
    expect(offline.enabled).toBe(false);
    await offline.refresh();
    expect(offline.enabled).toBe(true);
    await offline.setEnabled(false);
    expect(offline.enabled).toBe(false);
    expect(host.value()).toBe(false);
    expect(host.requests).toEqual([
      { kind: 'simulated-offline', params: {} },
      { kind: 'simulated-offline', params: { enabled: false } },
    ]);
  });

  test.each([
    ['does not answer', async () => ({ answered: false as const })],
    [
      'refuses the request',
      async () => {
        throw new Error('simulated-offline is not a request this background process answers');
      },
    ],
  ])('when the background process %s, the value it last gave stays', async (_name, failing) => {
    const host = backgroundProcess(true);
    let ask = host.ask;
    const warn = vi.fn();
    const offline = createSimulatedOfflineSwitch({
      ask: (kind, params) => ask(kind, params),
      logger: { warn },
    });
    await offline.refresh();
    ask = failing;
    await offline.setEnabled(false);
    expect(offline.enabled).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
