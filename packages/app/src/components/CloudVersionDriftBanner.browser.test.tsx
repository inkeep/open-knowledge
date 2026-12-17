import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, screen } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  resetObservedProtocolVersionForTests,
  setObservedProtocolVersion,
} from '@/lib/server-protocol-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CloudVersionDriftBanner } from './CloudVersionDriftBanner';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
} from './header-banner-toast.test-helper';

function openDesktopCloudWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { config: {} },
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
}

afterEach(async () => {
  await closeBannerToasts();
  resetObservedProtocolVersionForTests();
  resetAppUpdateRequiredForTests();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

function driftWindow(mode: 'visible' | 'hidden') {
  return (
    <>
      <BannerToaster />
      <Activity mode={mode}>
        <CloudVersionDriftBanner />
      </Activity>
    </>
  );
}

function renderDriftBanner() {
  const { rerender } = renderWithI18n(driftWindow('visible'));
  return {
    hideAndShowAgain: async () => {
      rerender(driftWindow('hidden'));
      rerender(driftWindow('visible'));
      await settleBannerToasts();
    },
  };
}

async function witnessDesktopCloudMismatch() {
  openDesktopCloudWindow();
  act(() => setObservedProtocolVersion(PROTOCOL_VERSION + 1));
  renderDriftBanner();
  await expect.element(page.getByTestId('cloud-version-drift-banner')).toBeVisible();
  await closeBannerToasts();
}

test('a desktop Cloud window warns when the brain speaks a different protocol version', async () => {
  openDesktopCloudWindow();
  act(() => setObservedProtocolVersion(PROTOCOL_VERSION + 1));
  renderDriftBanner();
  const banner = await screen.findByTestId('cloud-version-drift-banner');
  expect(banner.dataset.type).toBe('warning');
  expect(banner.textContent).toContain(
    'Update OpenKnowledge Desktop to keep working with this brain',
  );
});

describe('CloudVersionDriftBanner', () => {
  test.each([
    ['stays silent when the versions agree', PROTOCOL_VERSION],
    ['stays silent when the server reports no protocol version', undefined],
  ] as const)('%s', async (_title, serverVersion) => {
    await witnessDesktopCloudMismatch();

    act(() => setObservedProtocolVersion(serverVersion));
    renderDriftBanner();
    await settleBannerToasts();

    expect(page.getByTestId('cloud-version-drift-banner').query()).toBeNull();
  });

  test('never renders in a local window', async () => {
    await witnessDesktopCloudMismatch();

    switchBrainScope({ brainPath: null });
    const brainId = parseDeviceBrainId('12345678-1234-4234-8234-123456789012');
    if (brainId === undefined) throw new Error('the fixture brain id was refused');
    enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:10001' });
    act(() => setObservedProtocolVersion(PROTOCOL_VERSION + 1));
    renderDriftBanner();
    await settleBannerToasts();

    expect(page.getByTestId('cloud-version-drift-banner').query()).toBeNull();
  });
});

test('the protocol drift warning offers no restart, only a dismiss', async () => {
  openDesktopCloudWindow();
  act(() => setObservedProtocolVersion(PROTOCOL_VERSION + 1));
  const { hideAndShowAgain } = renderDriftBanner();
  const banner = await screen.findByTestId('cloud-version-drift-banner');
  expect(screen.queryByRole('button', { name: /restart/i })).toBeNull();
  await userEvent.click(closeToastButton(banner));
  await vi.waitFor(() => expect(screen.queryByTestId('cloud-version-drift-banner')).toBeNull());

  await hideAndShowAgain();
  expect(screen.queryByTestId('cloud-version-drift-banner')).toBeNull();
});

test('the protocol drift warning gives way to the update-required banner instead of showing a second update notice', async () => {
  openDesktopCloudWindow();
  act(() => setObservedProtocolVersion(PROTOCOL_VERSION + 1));
  renderDriftBanner();
  await screen.findByTestId('cloud-version-drift-banner');
  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.84.1' }));
  await vi.waitFor(() => expect(screen.queryByTestId('cloud-version-drift-banner')).toBeNull());
});
