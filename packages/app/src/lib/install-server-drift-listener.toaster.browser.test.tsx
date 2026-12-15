import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import type { OkDesktopBridge, OkServerRestartOutcome } from '@/lib/desktop-bridge-types';
import {
  restartFailureMessage,
  restartServerWithAppVersion,
} from '@/lib/install-server-drift-listener';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

function quicklyFailingBridge(delayMs: number) {
  const restartServer = vi.fn(
    (_brainPath: string) =>
      new Promise<OkServerRestartOutcome>((resolve) => {
        setTimeout(() => resolve({ ok: false, reason: 'other' }), delayMs);
      }),
  );
  return {
    bridge: { config: { projectPath: '/tmp/proj' }, restartServer } as unknown as Pick<
      OkDesktopBridge,
      'restartServer' | 'config'
    >,
    restartServer,
  };
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

afterEach(() => {
  toast.clearAll();
  cleanup();
  vi.useRealTimers();
});

test.each([0, 3, 20])(
  'a restart that fails %i ms after it starts still shows its failure toast half a second later',
  async (delayMs) => {
    renderWithI18n(<BaseToaster />);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { bridge, restartServer } = quicklyFailingBridge(delayMs);

    const restart = restartServerWithAppVersion(bridge);
    await advance(500);
    await restart;

    expect(restartServer).toHaveBeenCalledOnce();
    expect(screen.getAllByText(restartFailureMessage({ ok: false, reason: 'other' }))).toHaveLength(
      1,
    );
    expect(screen.queryByText('Restarting the server…')).toBeNull();
  },
);

test('a second quick failure replaces the first failure toast in place', async () => {
  renderWithI18n(<BaseToaster />);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { bridge, restartServer } = quicklyFailingBridge(3);

  const first = restartServerWithAppVersion(bridge);
  await advance(500);
  await first;
  const second = restartServerWithAppVersion(bridge);
  await advance(500);
  await second;

  expect(restartServer).toHaveBeenCalledTimes(2);
  expect(screen.getAllByText(restartFailureMessage({ ok: false, reason: 'other' }))).toHaveLength(
    1,
  );
});
