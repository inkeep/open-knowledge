import type { OkUpdateRelaunchResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { AppUpdateRequiredBanner } from '@/components/AppUpdateRequiredBanner';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import {
  dismissNotice,
  getNoticesSnapshot,
  installUpdateNoticesBridge,
} from '@/lib/update-notices-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  BannerToaster,
  closeBannerToasts,
  settleBannerToasts,
} from './header-banner-toast.test-helper';
import { UpdateNoticeToasts } from './UpdateNoticeToasts';

const CLOUD_ABOUT = {
  productName: 'OpenKnowledge Cloud',
  version: '0.89.7-cloud.14000',
  releasesUrl: 'https://example.test/releases',
  releaseNotesUrl: 'https://example.test/notes',
  updateChecks: 'available',
} as const;

afterEach(async () => {
  await closeBannerToasts();
});

test('the required-update notice offers Update until an update is downloaded, then Relaunch, and the ready-to-install toast does not stack on it', async () => {
  const relaunch = Promise.withResolvers<OkUpdateRelaunchResult>();
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      stateQuery: () => ({ channel: 'cloud', schemaIncompatibility: null, about: CLOUD_ABOUT }),
      checkNow: () => {},
      relaunchNow: () => relaunch.promise,
    },
  });
  installUpdateNoticesBridge();
  onTestFinished(() => {
    for (const notice of getNoticesSnapshot()) dismissNotice(notice.id);
    resetAppUpdateRequiredForTests();
  });
  reportAppUpdateRequired({ source: 'client-outdated', appVersion: CLOUD_ABOUT.version });
  await act(async () => {
    renderWithI18n(
      <>
        <BannerToaster />
        <UpdateNoticeToasts />
        <AppUpdateRequiredBanner />
      </>,
    );
  });

  const banner = await screen.findByTestId('app-update-required-banner');
  expect(
    within(banner).getByText(
      "This version can't save to the cloud anymore. Update to keep working.",
    ),
  ).toBeVisible();
  expect(await within(banner).findByRole('button', { name: 'Update' })).toBeVisible();
  expect(within(banner).queryByRole('link', { name: 'Download' })).toBeNull();
  expect(within(banner).queryByRole('button', { name: 'Check for updates' })).toBeNull();

  await userEvent.click(within(banner).getByRole('button', { name: 'Update' }));
  expect(bridge.requests.checkNow).toBe(1);

  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  await settleBannerToasts();

  expect(await within(banner).findByRole('button', { name: 'Relaunch' })).toBeVisible();
  expect(within(banner).queryByRole('button', { name: 'Update' })).toBeNull();
  expect(screen.queryByText('Version 9.9.9 ready to install')).toBeNull();

  await userEvent.click(within(banner).getByRole('button', { name: 'Relaunch' }));
  expect(bridge.requests.relaunchNow).toBe(1);
  expect(await screen.findByText('Relaunching to install the update…')).toBeVisible();
  expect(within(banner).getByRole('button', { name: 'Relaunch' })).toBeVisible();

  act(() => bridge.updateEvents.fetchingLatest({ version: '9.9.9' }));
  expect(await screen.findByText('Getting the latest version…')).toBeVisible();
  expect(within(banner).getByRole('button', { name: 'Relaunch' })).toBeVisible();
  expect(within(banner).queryByRole('button', { name: 'Update' })).toBeNull();

  await act(async () => relaunch.resolve({ ok: true, status: 'installing' }));
  await settleBannerToasts();
  expect(within(banner).getByRole('button', { name: 'Relaunch' })).toBeVisible();
});
