import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { BannerToaster, settleBannerToasts } from '@/components/header-banner-toast.test-helper';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

afterEach(() => {
  cleanupCloudWeb();
  resetAppUpdateRequiredForTests();
  vi.restoreAllMocks();
  localStorage.clear();
});

test('a settings page tells a page too old for the cloud to reload once a change is refused for its version', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  renderWithI18n(<BannerToaster />);
  const { shownAt } = renderCloudWebAt('/acme/~/settings/storage', {
    workspaces: [ACME],
    brains: [],
  });
  await shownAt('/acme/~/settings/storage');
  await settleBannerToasts();
  expect(screen.queryByTestId('app-update-required-banner')).toBeNull();

  act(() =>
    reportAppUpdateRequired({
      source: 'http-refusal',
      appVersion: '0.84.1-cloud.1861',
      minAppVersion: '0.85.0',
    }),
  );

  const banner = await screen.findByTestId('app-update-required-banner');
  expect(banner.textContent).toContain('This page is out of date and can no longer sync.');
  expect(within(banner).getByRole('button', { name: 'Reload' })).toBeTruthy();
});
