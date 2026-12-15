import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { ConnectingBanner } from '@/components/ConnectingBanner';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BaseToaster } from './ui/base-toast';

const collab = vi.hoisted(() => ({
  collabUrl: null as string | null,
  collabTerminal: false,
  collabLastError: { kind: 'error', code: 503 } as { kind: 'error'; code: number },
  retryCollab: () => {},
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => collab,
  useOpenBlobRunner: () => null,
}));

vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection-copy')>()),
  isCloudBrain: () => true,
}));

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

function renderBanner(): void {
  renderWithI18n(
    <>
      <BaseToaster />
      <ConnectingBanner />
    </>,
  );
}

async function retryInSettledToast(): Promise<HTMLElement> {
  const button = screen.getByRole('button', { name: 'Try again' });
  const toast = button.closest<HTMLElement>('[data-slot="notice-card"]');
  if (toast === null) throw new Error('Retry is not inside a toast');
  await Promise.all(toast.getAnimations({ subtree: true }).map((animation) => animation.finished));
  return button;
}

afterEach(async () => {
  vi.useRealTimers();
  applyTheme('light');
  await parkPointerAwayFromBanner();
});

describe('ConnectingBanner Retry contrast', () => {
  test.each(THEMES)('keeps the Retry label readable in the %s theme', async (theme) => {
    applyTheme(theme);
    vi.useFakeTimers();
    renderBanner();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    vi.useRealTimers();

    const button = await retryInSettledToast();
    expect(button.matches(':hover'), 'the resting Retry is not hovered').toBe(false);
    const report = await colorContrastOf(button);

    expect(report.checked.length, 'Retry has a computed contrast result').toBeGreaterThan(0);
    expect(report.failing).toEqual([]);
    expect(report.undetermined).toEqual([]);
  });

  test.each(THEMES)(
    'keeps the Retry label readable while hovered in the %s theme',
    async (theme) => {
      applyTheme(theme);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      renderBanner();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      vi.useRealTimers();

      const button = await retryInSettledToast();
      expect(button.checkVisibility(), 'Retry can receive pointer hover').toBe(true);
      await page.elementLocator(button).hover();
      expect(button.matches(':hover'), 'the real pointer hovers Retry').toBe(true);
      await Promise.all(button.getAnimations().map((animation) => animation.finished));
      expect(button.matches(':hover'), 'Retry remains hovered for the contrast measurement').toBe(
        true,
      );
      const report = await colorContrastOf(button);
      const buttonStyle = getComputedStyle(button);
      const evidence = JSON.stringify({
        report,
        foreground: buttonStyle.color,
        background: buttonStyle.backgroundColor,
        bannerBackground: getComputedStyle(
          button.closest('[data-slot="notice-card"]') ?? document.body,
        ).backgroundColor,
      });

      expect(report.checked.length, evidence).toBeGreaterThan(0);
      expect(report.failing, evidence).toEqual([]);
      expect(report.undetermined, evidence).toEqual([]);
    },
  );
});
