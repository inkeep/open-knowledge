import { beforeEach, describe, expect, test, vi } from 'vitest';
import { detectAgentsForRegistry } from '../../src/main/agent-registry-probes.ts';
import { createEditorPresenceProbe, detectProtocol } from '../../src/main/ipc-handlers.ts';

const handler = { name: 'Example Editor', path: '/Applications/Example Editor.app' };

function heldUntilAbort(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
}

function setup(
  scheme: string,
  lookup: (signal: AbortSignal) => Promise<typeof handler | null>,
  fallback = async () => false,
  readCli = async () => ({}),
  copilotHomePresent = () => false,
) {
  const deps = {
    platform: 'darwin' as const,
    timeoutMs: 2000,
    getApplicationInfoForProtocol: (url: string, signal: AbortSignal) =>
      url === `${scheme}://` ? lookup(signal) : Promise.resolve(handler),
    runMacOsProbe: fallback,
  };
  return {
    presence: createEditorPresenceProbe(deps, readCli, () => null, copilotHomePresent),
    handoff: () => detectProtocol(deps, scheme),
  };
}

describe('editor presence', () => {
  beforeEach(({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  });

  test.each(['handoff', 'presence'] as const)(
    'retries a timed-out LM Studio lookup when %s starts first',
    async (first) => {
      const lookup = vi.fn<(signal: AbortSignal) => Promise<typeof handler | null>>(heldUntilAbort);
      const probes = setup('lmstudio', lookup);
      const direct = first === 'handoff' ? probes.handoff() : undefined;
      const pendingPresence = probes.presence();
      const pendingHandoff = direct ?? probes.handoff();
      await vi.advanceTimersByTimeAsync(2000);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0]?.[0].aborted).toBe(true);
      expect(await pendingHandoff).toEqual({ installed: false });
      expect((await pendingPresence).schemeHandler['lm-studio']).toBe(false);

      lookup.mockImplementation(() => Promise.resolve(handler));
      expect((await probes.presence()).schemeHandler['lm-studio']).toBe(true);
    },
  );

  test('caches a confirmed LM Studio absence until the presence TTL expires', async () => {
    const lookup = vi.fn<() => Promise<typeof handler | null>>().mockResolvedValue(null);
    const probes = setup('lmstudio', lookup);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(false);
    expect(lookup).toHaveBeenCalledOnce();

    lookup.mockResolvedValue(handler);
    await vi.advanceTimersByTimeAsync(59_999);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(true);
  });

  test.each([
    { vscode: true, copilotHome: true, found: true, lookups: 1 },
    { vscode: true, copilotHome: false, found: false, lookups: 0 },
    { vscode: false, copilotHome: true, found: false, lookups: 1 },
  ])(
    'VS Code finds GitHub Copilot only when Copilot has a home folder to connect to (VS Code $vscode, ~/.copilot $copilotHome)',
    async ({ vscode, copilotHome, found, lookups }) => {
      const lookup = vi.fn(async () => (vscode ? handler : null));
      const probes = setup('vscode', lookup, undefined, undefined, () => copilotHome);
      const snapshot = await detectAgentsForRegistry(probes.presence);
      expect(snapshot.probed).toBe(true);
      expect(snapshot.detected).toContain('cursor');
      expect(snapshot.detected.includes('copilot')).toBe(found);
      expect(lookup).toHaveBeenCalledTimes(lookups);
    },
  );

  test('caches a positive known-agent fallback after a deadline', async () => {
    const fallback = vi.fn(async () => true);
    const lookup = vi.fn(heldUntilAbort);
    const probes = setup('cursor', lookup, fallback);
    const first = probes.presence();
    await vi.advanceTimersByTimeAsync(2000);
    expect(lookup.mock.calls[0]?.[0].aborted).toBe(true);
    expect((await first).schemeHandler.cursor).toBe(true);

    fallback.mockResolvedValue(false);
    lookup.mockResolvedValue(null);
    expect((await probes.presence()).schemeHandler.cursor).toBe(true);
  });

  test('keeps the newer presence result when an older timed-out check finishes', async () => {
    const firstCli = Promise.withResolvers<Record<string, boolean>>();
    const readCli = vi.fn(async () => ({})).mockReturnValueOnce(firstCli.promise);
    const lookup = vi
      .fn<(signal: AbortSignal) => Promise<typeof handler | null>>()
      .mockImplementationOnce(heldUntilAbort)
      .mockResolvedValue(handler);
    const probes = setup('lmstudio', lookup, undefined, readCli);
    const older = probes.presence();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lookup.mock.calls[0]?.[0].aborted).toBe(true);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(true);

    firstCli.resolve({});
    expect((await older).schemeHandler['lm-studio']).toBe(false);
    lookup.mockResolvedValue(null);
    expect((await probes.presence()).schemeHandler['lm-studio']).toBe(true);
  });
});
