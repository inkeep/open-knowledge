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

test('a window that shows no update toasts, such as a note window, offers Update rather than a Relaunch whose progress it could not show', async () => {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      stateQuery: () => ({ channel: 'cloud', schemaIncompatibility: null, about: CLOUD_ABOUT }),
      checkNow: () => {},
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
        <AppUpdateRequiredBanner />
      </>,
    );
  });
  const banner = await screen.findByTestId('app-update-required-banner');
  expect(await within(banner).findByRole('button', { name: 'Update' })).toBeVisible();

  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  await settleBannerToasts();

  expect(within(banner).getByRole('button', { name: 'Update' })).toBeVisible();
  expect(within(banner).queryByRole('button', { name: 'Relaunch' })).toBeNull();
  await userEvent.click(within(banner).getByRole('button', { name: 'Update' }));
  expect(bridge.requests.checkNow).toBe(1);
  expect(bridge.requests.relaunchNow).toBe(0);
});
