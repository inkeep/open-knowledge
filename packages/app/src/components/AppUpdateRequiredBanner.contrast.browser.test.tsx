import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { AppUpdateRequiredBanner } from '@/components/AppUpdateRequiredBanner';
import type { OkAboutInfo, OkDesktopBridge } from '@/lib/desktop-bridge-types';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BannerToaster, closeBannerToasts } from './header-banner-toast.test-helper';

function installDesktop(updateChecks: OkAboutInfo['updateChecks']): void {
  const bridge: Pick<OkDesktopBridge, 'onUpdateManualCheck'> & {
    state: Pick<OkDesktopBridge['state'], 'query'>;
  } = {
    state: {
      query: async () => ({
        schemaIncompatibility: null,
        about: {
          productName: 'OpenKnowledge',
          version: '0.84.1-cloud.1861',
          releasesUrl: 'https://example.test/releases',
          releaseNotesUrl: 'https://example.test/notes',
          updateChecks,
        },
      }),
    },
    onUpdateManualCheck: () => () => {},
  };
  vi.stubGlobal('okDesktop', bridge);
}

async function renderBanner(): Promise<void> {
  await act(async () => {
    renderWithI18n(
      <>
        <BannerToaster />
        <AppUpdateRequiredBanner />
      </>,
    );
  });
  const banner = await screen.findByTestId('app-update-required-banner');
  await Promise.all(banner.getAnimations({ subtree: true }).map((animation) => animation.finished));
}

async function expectReadable(action: HTMLElement, hovered = false): Promise<void> {
  expect(action.checkVisibility(), 'the measured action is visible').toBe(true);
  expect(action.matches(':hover'), 'pointer state matches the contrast case').toBe(hovered);
  const report = await colorContrastOf(action);
  const actionStyle = getComputedStyle(action);
  const bannerStyle = getComputedStyle(screen.getByTestId('app-update-required-banner'));
  const evidence = JSON.stringify({
    report,
    foreground: actionStyle.color,
    background: actionStyle.backgroundColor,
    bannerBackground: bannerStyle.backgroundColor,
  });
  expect(report.checked.length, evidence).toBeGreaterThan(0);
  expect(report.failing, evidence).toEqual([]);
  expect(report.undetermined, evidence).toEqual([]);
}

async function expectHoveredReadable(action: HTMLElement): Promise<void> {
  expect(action.checkVisibility(), 'the action can receive pointer hover').toBe(true);
  await page.elementLocator(action).hover();
  expect(action.matches(':hover'), 'the real pointer hovers the measured action').toBe(true);
  await Promise.all(action.getAnimations().map((animation) => animation.finished));
  await expectReadable(action, true);
}

async function parkPointerAwayFromBanner(): Promise<void> {
  const park = document.body.appendChild(document.createElement('div'));
  park.style.cssText = 'position:fixed;right:0;bottom:0;width:8px;height:8px';
  try {
    await page.elementLocator(park).hover();
    expect(park.matches(':hover'), 'pointer is parked outside the banner').toBe(true);
  } finally {
    park.remove();
  }
}

beforeEach(parkPointerAwayFromBanner);

afterEach(async () => {
  await closeBannerToasts();
  vi.unstubAllGlobals();
  applyTheme('light');
  await parkPointerAwayFromBanner();
});

describe('AppUpdateRequiredBanner action contrast', () => {
  test.each(THEMES)('keeps browser Reload readable in the %s theme', async (theme) => {
    applyTheme(theme);
    vi.stubGlobal('okDesktop', undefined);
    await renderBanner();

    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
    await expectReadable(screen.getByRole('button', { name: 'Reload' }));
  });

  test.each(THEMES)('keeps Desktop Update readable in the %s theme', async (theme) => {
    applyTheme(theme);
    installDesktop('available');
    await renderBanner();

    await expectReadable(await screen.findByRole('button', { name: 'Update' }));
  });

  test.each(THEMES)(
    'keeps Desktop Download readable with update checks unavailable in the %s theme',
    async (theme) => {
      applyTheme(theme);
      installDesktop('unavailable');
      await renderBanner();

      const download = screen.getByRole('link', { name: 'Download' });
      expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
      await expectReadable(download);
    },
  );

  test.each(THEMES)(
    'keeps browser Reload readable while hovered in the %s theme',
    async (theme) => {
      applyTheme(theme);
      vi.stubGlobal('okDesktop', undefined);
      await renderBanner();

      await expectHoveredReadable(screen.getByRole('button', { name: 'Reload' }));
    },
  );

  test.each(THEMES)(
    'keeps Desktop Update readable while hovered in the %s theme',
    async (theme) => {
      applyTheme(theme);
      installDesktop('available');
      await renderBanner();

      await expectHoveredReadable(await screen.findByRole('button', { name: 'Update' }));
    },
  );

  test.each(THEMES)(
    'keeps Desktop Download readable with update checks unavailable while hovered in the %s theme',
    async (theme) => {
      applyTheme(theme);
      installDesktop('unavailable');
      await renderBanner();

      const download = screen.getByRole('link', { name: 'Download' });
      expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
      await expectHoveredReadable(download);
    },
  );
});
