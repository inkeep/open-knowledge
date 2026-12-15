import { beforeAll, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge, OkServerRestartOutcome } from '@/lib/desktop-bridge-types';
import type { Notice } from '@/lib/toast';

const toastShow = vi.fn<(notice: Notice) => void>();
vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        toastShow(notice);
        return actual.toast.show(notice);
      },
    },
  };
});
const shownErrors = () =>
  toastShow.mock.calls.flatMap(([notice]) => (notice.tone === 'error' ? [notice] : []));

type DriftModule = typeof import('@/lib/install-server-drift-listener');
let installServerDriftListener: DriftModule['installServerDriftListener'];
let restartDisruptionWarning: DriftModule['restartDisruptionWarning'];
let restartFailureMessage: DriftModule['restartFailureMessage'];
let restartSuccessMessage: DriftModule['restartSuccessMessage'];
let serverWithoutBrainApiToastBody: DriftModule['serverWithoutBrainApiToastBody'];
beforeAll(async () => {
  ({
    installServerDriftListener,
    restartDisruptionWarning,
    restartFailureMessage,
    restartSuccessMessage,
    serverWithoutBrainApiToastBody,
  } = await import('@/lib/install-server-drift-listener'));
});

function makeBridge(opts?: { restartOutcome?: OkServerRestartOutcome; restartReject?: boolean }): {
  bridge: OkDesktopBridge;
  fireRestarted: (appRuntime: string) => void;
  restartServer: ReturnType<typeof vi.fn>;
  unsubRestarted: ReturnType<typeof vi.fn>;
} {
  let restartedCb: ((info: { appRuntime: string }) => void) | null = null;
  const unsubRestarted = vi.fn(() => {});
  const restartServer = vi.fn(async () => {
    if (opts?.restartReject) throw new Error('channel closed');
    return opts?.restartOutcome ?? { ok: true };
  });
  const bridge = {
    config: { projectPath: '/tmp/proj' },
    onServerRestarted: (cb: (info: { appRuntime: string }) => void) => {
      restartedCb = cb;
      return unsubRestarted;
    },
    restartServer,
  } as unknown as OkDesktopBridge;
  return {
    bridge,
    fireRestarted: (appRuntime) => restartedCb?.({ appRuntime }),
    restartServer,
    unsubRestarted,
  };
}

describe('restart copy', () => {
  test('disruption warning names MCP and the agent remedy', () => {
    expect(restartDisruptionWarning()).toContain('MCP');
    expect(restartDisruptionWarning().toLowerCase()).toContain('restart the agent');
    expect(restartDisruptionWarning()).toContain('Claude Code');
  });

  test('success message names the running version', () => {
    expect(restartSuccessMessage('0.8.2')).toContain('0.8.2');
  });

  test('the older-server prompt names what stops working and does not say previews are unavailable', () => {
    const body = serverWithoutBrainApiToastBody();
    for (const consequence of ['page contents', 'comments', 'tags', 'excerpts']) {
      expect(body).toContain(consequence);
    }
    expect(body).not.toContain('preview links');
  });

  test('other failure suggests `openknowledge stop all`', () => {
    expect(restartFailureMessage({ ok: false, reason: 'other' })).toBe(
      "Couldn't restart the server automatically. Try running `openknowledge stop all` in a terminal, then reopen this brain — or restart your computer if it persists.",
    );
  });

  test('other failure in a Beta window suggests `openknowledge-beta stop all`', () => {
    vi.stubGlobal('window', { okDesktop: { cliCommandName: 'openknowledge-beta' } });
    try {
      expect(restartFailureMessage({ ok: false, reason: 'other' })).toContain(
        'Try running `openknowledge-beta stop all` in a terminal',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('a stop still in progress says to wait for it before restarting again', () => {
    expect(restartFailureMessage({ ok: false, reason: 'still-stopping' })).toBe(
      'The server is still shutting down and saving this brain. Wait for it to finish, then restart it again.',
    );
  });

  test.each(['eperm', 'unverified'])(
    'a %s reason from another Desktop version shows the generic restart failure',
    (reason) => {
      expect(restartFailureMessage({ ok: false, reason })).toBe(
        "Couldn't restart the server automatically. Try running `openknowledge stop all` in a terminal, then reopen this brain — or restart your computer if it persists.",
      );
    },
  );

  test("another channel's server is left running and never offered `openknowledge stop all`", () => {
    expect(
      restartFailureMessage({ ok: false, reason: 'other-channel', holderChannel: 'stable' }),
    ).toBe(
      "OpenKnowledge (Stable) is serving this brain, so this app won't stop it. Close this window and open the brain again to stop OpenKnowledge (Stable)'s server and open the brain here.",
    );
  });
});

describe('installServerDriftListener', () => {
  test('no-op without a bridge (web / CLI)', () => {
    expect(installServerDriftListener({ bridge: undefined })).toBeUndefined();
  });

  test('unsubscribes from the restarted event on teardown', () => {
    const h = makeBridge();
    const cleanup = installServerDriftListener({ bridge: h.bridge });
    expect(cleanup).toBeDefined();
    cleanup?.();
    expect(h.unsubRestarted).toHaveBeenCalledTimes(1);
  });

  test('repeated failed restarts replace one failure toast instead of stacking them', async () => {
    vi.resetModules();
    const drift = await import('@/lib/install-server-drift-listener');
    toastShow.mockClear();
    const h = makeBridge({ restartOutcome: { ok: false, reason: 'other' } });

    await drift.restartServerWithAppVersion(h.bridge);
    await drift.restartServerWithAppVersion(h.bridge);

    expect(h.restartServer).toHaveBeenCalledTimes(2);
    const ids = shownErrors().map(({ id }) => id);
    expect(ids).toEqual([expect.any(String), ids[0]]);
  });

  test('a restart failure with a reason this app does not know still shows the generic failure toast', async () => {
    vi.resetModules();
    const drift = await import('@/lib/install-server-drift-listener');
    toastShow.mockClear();
    const h = makeBridge();
    h.restartServer.mockResolvedValueOnce({ ok: false, reason: 'eperm' });

    await drift.restartServerWithAppVersion(h.bridge);

    expect(shownErrors().map(({ title }) => title)).toEqual([
      "Couldn't restart the server automatically. Try running `openknowledge stop all` in a terminal, then reopen this brain — or restart your computer if it persists.",
    ]);
  });

  test('restarted event shows a success toast', () => {
    toastShow.mockClear();
    const h = makeBridge();
    installServerDriftListener({ bridge: h.bridge });
    h.fireRestarted('0.8.2');
    expect(toastShow).toHaveBeenCalledExactlyOnceWith({
      title: restartSuccessMessage('0.8.2'),
      tone: 'success',
    });
  });

  test("a brain switch withdraws the previous brain's restart offer and the next outdated brain gets its own", async () => {
    vi.resetModules();
    const drift = await import('@/lib/install-server-drift-listener');
    const support = await import('@/lib/brain-api-support');
    const scope = await import('@/lib/brain-scope');
    const cleanup = drift.installServerDriftListener({ bridge: makeBridge().bridge });
    const outdated = { procedure: 'search', source: 'gateway', status: 404 } as const;
    support.reportServerWithoutBrainApi(outdated);
    expect(drift.serverRestartOffer.getSnapshot()?.body).toBe(drift.serverWithoutBrainApiMessage);
    scope.switchBrainScope({ brainPath: null });
    expect(drift.serverRestartOffer.getSnapshot()).toBeNull();
    support.reportServerWithoutBrainApi(outdated);
    expect(drift.serverRestartOffer.getSnapshot()?.body).toBe(drift.serverWithoutBrainApiMessage);
    cleanup?.();
  });

  test('a dismissed restart offer stays dismissed for the same brain', async () => {
    vi.resetModules();
    const drift = await import('@/lib/install-server-drift-listener');
    const support = await import('@/lib/brain-api-support');
    const cleanup = drift.installServerDriftListener({ bridge: makeBridge().bridge });
    const outdated = { procedure: 'search', source: 'gateway', status: 404 } as const;
    support.reportServerWithoutBrainApi(outdated);
    drift.serverRestartOffer.getSnapshot()?.onDismiss();
    support.reportServerWithoutBrainApi(outdated);
    expect(drift.serverRestartOffer.getSnapshot()).toBeNull();
    cleanup?.();
  });
});
