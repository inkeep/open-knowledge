import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { reportServerWithoutBrainApi, resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import type { OkDesktopBridge, OkServerRestartOutcome } from '@/lib/desktop-bridge-types';
import {
  installServerDriftListener,
  restartDisruptionWarning,
  serverRestartOffer,
} from '@/lib/install-server-drift-listener';
import { restartCollabServer } from '@/lib/restart-collab-server';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BannerToaster, closeBannerToasts } from './header-banner-toast.test-helper';
import { OutdatedServerRestart } from './OutdatedServerRestart';
import { ServerRestartOfferBanner } from './ServerRestartOfferBanner';

const shown = vi.spyOn(toast, 'show');
const publications = () => shown.mock.calls.map(([notice]) => notice);
const errors = () => publications().filter(({ tone }) => tone === 'error');

const RESTART_LABEL = "Restart with this app's version";
const RESTARTING_LABEL = 'Restarting the server…';

const searchEvidence = { procedure: 'brains.search', source: 'gateway', status: 200 } as const;

function desktopLocalBridge() {
  let finish: (outcome: OkServerRestartOutcome) => void = () => {};
  const restartServer = vi.fn(() => {
    const { promise, resolve } = Promise.withResolvers<OkServerRestartOutcome>();
    finish = resolve;
    return promise;
  });
  const bridge = {
    restartServer,
    onServerRestarted: () => () => {},
  } as unknown as OkDesktopBridge;
  return {
    bridge,
    restartServer,
    finish: (outcome: OkServerRestartOutcome) => finish(outcome),
  };
}

async function renderPromptAndPaletteControl(host: ReturnType<typeof desktopLocalBridge>) {
  const stop = installServerDriftListener({ bridge: host.bridge });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  reportServerWithoutBrainApi(searchEvidence);
  warn.mockRestore();
  if (serverRestartOffer.getSnapshot() === null)
    throw new Error('the restart prompt was not offered');
  renderWithI18n(
    <>
      <BannerToaster />
      <ServerRestartOfferBanner />
      <section aria-label="Command palette">
        <OutdatedServerRestart bridge={host.bridge} />
      </section>
    </>,
  );
  await screen.findByTestId('server-restart-offer-banner');
  return {
    stop,
    promptRestart: () =>
      within(screen.getByTestId('server-restart-offer-banner')).getByRole('button', {
        name: RESTART_LABEL,
      }) as HTMLButtonElement,
    paletteRestart: () =>
      within(screen.getByRole('region', { name: 'Command palette' })).getByRole('button', {
        description: restartDisruptionWarning(),
      }) as HTMLButtonElement,
  };
}

afterEach(async () => {
  serverRestartOffer.getSnapshot()?.onDismiss();
  await closeBannerToasts();
  resetBrainApiReportsForTests();
  vi.clearAllMocks();
});

test('a palette restart withdraws the restart prompt and a second press starts no second restart', async () => {
  const host = desktopLocalBridge();
  const { stop, promptRestart, paletteRestart } = await renderPromptAndPaletteControl(host);

  expect(promptRestart()).toBeTruthy();
  fireEvent.click(paletteRestart());

  expect(serverRestartOffer.getSnapshot()).toBeNull();
  await waitFor(() => expect(screen.queryByTestId('server-restart-offer-banner')).toBeNull());
  fireEvent.click(paletteRestart());

  expect(host.restartServer).toHaveBeenCalledExactlyOnceWith();
  const progress = publications().filter(({ lifetime }) => lifetime?.kind === 'loading');
  expect(progress).toHaveLength(1);
  const progressId = progress[0]?.id;
  expect(await screen.findByRole('dialog', { name: RESTARTING_LABEL })).toBeVisible();

  await act(async () => host.finish({ ok: false, reason: 'other' }));

  expect(errors()).toEqual([
    expect.objectContaining({ id: progressId, title: expect.any(String) }),
  ]);
  expect(paletteRestart().getAttribute('aria-disabled')).toBeNull();
  expect(paletteRestart().textContent).toBe(RESTART_LABEL);
  stop?.();
});

test('a sync status restart during a palette restart joins it instead of starting another', async () => {
  const host = desktopLocalBridge();
  renderWithI18n(<OutdatedServerRestart bridge={host.bridge} />);

  fireEvent.click(screen.getByRole('button', { name: RESTART_LABEL }));
  const outageRestart = restartCollabServer(host.bridge);

  expect(host.restartServer).toHaveBeenCalledExactlyOnceWith();

  await act(async () => {
    host.finish({ ok: true });
    await outageRestart;
  });

  expect(host.restartServer).toHaveBeenCalledOnce();
  expect(errors()).toEqual([]);

  fireEvent.click(screen.getByRole('button', { name: RESTART_LABEL }));
  expect(host.restartServer).toHaveBeenCalledTimes(2);
  await act(async () => host.finish({ ok: true }));
});

test('a restart started from the prompt marks the palette control unavailable while keeping it focusable', async () => {
  const host = desktopLocalBridge();
  const { stop, promptRestart, paletteRestart } = await renderPromptAndPaletteControl(host);

  paletteRestart().focus();
  expect(paletteRestart().getAttribute('aria-disabled')).toBeNull();
  fireEvent.click(promptRestart());
  paletteRestart().focus();

  const control = paletteRestart();
  expect(control.getAttribute('aria-disabled')).toBe('true');
  expect(control.disabled).toBe(false);
  expect(control.textContent).toBe(RESTARTING_LABEL);
  expect(control.className).toContain('aria-disabled:opacity-50');
  expect(document.activeElement).toBe(control);
  fireEvent.click(control);
  fireEvent.keyDown(control, { key: 'Enter' });
  expect(host.restartServer).toHaveBeenCalledOnce();

  await act(async () => host.finish({ ok: true }));

  expect(paletteRestart().getAttribute('aria-disabled')).toBeNull();
  expect(paletteRestart().textContent).toBe(RESTART_LABEL);
  expect(document.activeElement).toBe(paletteRestart());
  stop?.();
});
