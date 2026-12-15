import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  UPDATE_CHECKS_REREAD_INTERVAL_MS,
  UPDATE_CHECKS_REREAD_LIMIT,
} from '@/lib/desktop-about-watch';
import type { OkUpdateManualCheckInfo } from '@/lib/desktop-bridge-types';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConnectingBanner } from './ConnectingBanner';
import { BannerToaster, closeBannerToasts } from './header-banner-toast.test-helper';
import { requiredUpdateDesktop } from './required-update-desktop.test-helper';

const collab = vi.hoisted(() => ({ collabUrl: null as string | null }));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: collab.collabUrl,
    collabTerminal: false,
    collabLastError: { kind: 'error', code: 404 },
    retryCollab: () => {},
  }),
  useOpenBlobRunner: () => null,
}));

function installCloudWindow(updateChecks: 'available' | 'unavailable' = 'available') {
  const { bridge, openedUrls } = requiredUpdateDesktop('cloud', updateChecks);
  const query = vi.fn(bridge.state.query);
  const checkNow = vi.fn(bridge.update.checkNow);
  const onUpdateManualCheck = vi.fn(
    (_listener: (info: OkUpdateManualCheckInfo) => void) => () => {},
  );
  vi.stubGlobal('okDesktop', {
    ...bridge,
    state: { query },
    update: { checkNow },
    onUpdateManualCheck,
  });
  const server = parseCloudServer('https://ok.example.com');
  const brainId = parseCloudBrainId('12345678-1234-4234-8234-123456789012');
  if (server === undefined || brainId === undefined) throw new Error('a fixture value was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'w',
      brainId,
    },
    name: 'Cloud brain',
  });
  return { query, checkNow, onUpdateManualCheck, openedUrls };
}

afterEach(async () => {
  vi.useRealTimers();
  await closeBannerToasts();
  collab.collabUrl = null;
  vi.restoreAllMocks();
  resetAppUpdateRequiredForTests();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
});

function renderBanner() {
  renderWithI18n(
    <>
      <BannerToaster />
      <ConnectingBanner />
    </>,
  );
}

test('a desktop Cloud window replaces the retrying cloud banner with an update prompt once this app version is too old', async () => {
  installCloudWindow();
  renderBanner();
  const connecting = await screen.findByRole('dialog', {
    name: "Can't reach the cloud. Retrying automatically.",
  });
  expect(connecting.closest('[data-slot="toast-viewport"]')).toBeTruthy();

  act(() =>
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.84.1-cloud.1861' }),
  );

  expect((await screen.findByTestId('app-update-required-banner')).textContent).toContain(
    "This version can't save to the cloud anymore. Update to keep working.",
  );
  await vi.waitFor(() =>
    expect(screen.queryByText("Can't reach the cloud. Retrying automatically.")).toBeNull(),
  );
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

function showRequiredUpdate() {
  reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.89.20-cloud.21204' });
  renderBanner();
}

test('a connected window offers only Update and keeps keyboard focus after checking for updates', async () => {
  collab.collabUrl = 'wss://ok.example.com/projects/p/collab';
  const { checkNow } = installCloudWindow();
  showRequiredUpdate();
  const update = await screen.findByRole('button', { name: 'Update' });
  expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
  await userEvent.click(update);
  expect(checkNow).toHaveBeenCalledOnce();
  await expect.element(update).toHaveFocus();
  expect(screen.getByTestId('app-update-required-banner')).not.toHaveAttribute('data-ending-style');
});

test('keeps Update in place when the update check fails', async () => {
  const { checkNow } = installCloudWindow();
  const error = new Error('updater is not running');
  checkNow.mockRejectedValueOnce(error);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  showRequiredUpdate();
  const update = await screen.findByRole('button', { name: 'Update' });
  await userEvent.click(update);
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      '[app-update-required] bridge.update.checkNow() failed',
      error,
    ),
  );
  expect(screen.getByRole('button', { name: 'Update' })).toBe(update);
});

test('offers Update in place of Download after a failed read and a temporarily unavailable updater', async () => {
  const { query } = installCloudWindow('unavailable');
  const available = await requiredUpdateDesktop('cloud', 'available').bridge.state.query();
  const error = new Error('state query gone');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  query.mockRejectedValueOnce(error);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  showRequiredUpdate();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(UPDATE_CHECKS_REREAD_INTERVAL_MS);
  });
  expect(warn).toHaveBeenCalledWith('[app-update-required] bridge.state.query() failed', error);
  expect(query).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Download' })).toBeVisible();
  query.mockResolvedValue(available);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(UPDATE_CHECKS_REREAD_INTERVAL_MS);
  });
  vi.useRealTimers();
  expect(await screen.findByRole('button', { name: 'Update' })).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
});

test.each(['focus', 'visibilitychange', 'manual check settled'] as const)(
  'picks up an updater on %s after timed availability reads have stopped',
  async (trigger) => {
    const { query, onUpdateManualCheck } = installCloudWindow('unavailable');
    const available = await requiredUpdateDesktop('cloud', 'available').bridge.state.query();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    showRequiredUpdate();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(query).toHaveBeenCalledTimes(1 + UPDATE_CHECKS_REREAD_LIMIT);
    query.mockResolvedValue(available);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });
    expect(query).toHaveBeenCalledTimes(1 + UPDATE_CHECKS_REREAD_LIMIT);
    vi.useRealTimers();
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
    await act(async () => {
      if (trigger === 'focus') window.dispatchEvent(new Event('focus'));
      else if (trigger === 'visibilitychange')
        document.dispatchEvent(new Event('visibilitychange'));
      else {
        const [listener] = onUpdateManualCheck.mock.lastCall ?? [];
        if (!listener) throw new Error('Expected a manual-check listener');
        listener({ phase: 'settled' });
      }
    });
    expect(await screen.findByRole('button', { name: 'Update' })).toBeVisible();
  },
);

test('in a browser, asks for a reload instead of a Desktop update', async () => {
  const navigations = catchPageNavigations();
  showRequiredUpdate();
  const banner = await screen.findByTestId('app-update-required-banner');
  expect(banner.closest('[data-slot="toast-viewport"]')).toBeTruthy();
  expect(banner.querySelector('[data-slot="notice-title"]')).toHaveTextContent(
    'This page is out of date and can no longer sync. Reload to keep working.',
  );
  expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(navigations.map((navigation) => navigation.navigationType)).toEqual(['reload']);
});
