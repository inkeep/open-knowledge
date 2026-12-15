import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, screen } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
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
