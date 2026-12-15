import { act, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AppUpdateRequiredBanner } from '@/components/AppUpdateRequiredBanner';
import type { OkAboutInfo, OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BannerToaster, closeBannerToasts } from './header-banner-toast.test-helper';

const CLOUD_ABOUT = {
  productName: 'OpenKnowledge Cloud',
  version: '0.89.7-cloud.14000',
  releasesUrl: 'https://example.test/releases',
  releaseNotesUrl: 'https://example.test/notes',
} as const;

function installDesktop(
  about: OkAboutInfo,
  app: Partial<Pick<OkDesktopBridge, 'cliCommandName' | 'platform'>> = {},
): void {
  const bridge: Pick<OkDesktopBridge, 'onUpdateManualCheck'> &
    Partial<Pick<OkDesktopBridge, 'cliCommandName' | 'platform'>> & {
      state: Pick<OkDesktopBridge['state'], 'query'>;
    } = {
    ...app,
    state: {
      query: async () => ({ schemaIncompatibility: null, about }),
    },
    onUpdateManualCheck: () => () => {},
  };
  vi.stubGlobal('okDesktop', bridge);
}

async function renderBanner(): Promise<HTMLElement> {
  await act(async () => {
    renderWithI18n(
      <>
        <BannerToaster />
        <AppUpdateRequiredBanner />
      </>,
    );
  });
  const banner = await screen.findByTestId('app-update-required-banner');
  expect(banner.dataset.type).toBe('error');
  return banner;
}

afterEach(async () => {
  await closeBannerToasts();
  vi.unstubAllGlobals();
});

describe('Update required banner update actions', () => {
  test('offers only Download while update checks are unavailable', async () => {
    installDesktop({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });

    await renderBanner();

    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Download' })).toBeVisible();
  });

  test('a Beta app on macOS links Download to the Beta download page', async () => {
    installDesktop(
      { ...CLOUD_ABOUT, productName: 'OpenKnowledge Beta', updateChecks: 'unavailable' },
      { cliCommandName: 'openknowledge-beta', platform: 'darwin' },
    );

    await renderBanner();

    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
      'href',
      'https://openknowledge.ai/download/beta',
    );
  });

  test('offers only Update once update checks are available', async () => {
    installDesktop({ ...CLOUD_ABOUT, updateChecks: 'available' });

    await renderBanner();

    await expect.element(screen.getByRole('button', { name: 'Update' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
  });
});
