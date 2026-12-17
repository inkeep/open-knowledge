import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced as waitForProvider } from './_helpers';

const modeToggle = (page: Page) => page.getByRole('button', { name: 'Markdown editor' });

test.describe('FR-7a: source-mode toggle disabled during disconnect', () => {
  let documentPath: string;

  test.beforeEach(async ({ page, api }) => {
    documentPath = `test-fr7a-${randomUUID().slice(0, 8)}`;
    await api.createPage(`${documentPath}.md`);
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  });

  test('connected state: source toggle is interactive', async ({ page }) => {
    await expect(modeToggle(page)).toBeEnabled();
  });

  test('disconnected state: source toggle becomes disabled', async ({ page }) => {
    await page.evaluate(() => {
      const provider = window.__activeProvider;
      if (!provider) throw new Error('Active provider is missing');
      provider.configuration.websocketProvider.disconnect();
    });

    await expect(modeToggle(page)).toBeDisabled({ timeout: 15_000 });
    await expect(modeToggle(page)).toHaveAttribute('aria-pressed', 'false');
  });

  test('reconnect re-enables source toggle without page reload', async ({ page }) => {
    await expect(modeToggle(page)).toBeEnabled();

    await page.evaluate(() => {
      const provider = window.__activeProvider;
      if (!provider) throw new Error('Active provider is missing');
      provider.configuration.websocketProvider.disconnect();
    });
    await expect(modeToggle(page)).toBeDisabled({ timeout: 15_000 });

    await page.evaluate(() => {
      const provider = window.__activeProvider;
      if (!provider) throw new Error('Active provider is missing');
      void provider.configuration.websocketProvider.connect();
    });

    await expect(modeToggle(page)).toBeEnabled({ timeout: 30_000 });
  });

  test('disconnected state: tooltip text matches spec', async ({ page }) => {
    await page.evaluate(() => {
      const provider = window.__activeProvider;
      if (!provider) throw new Error('Active provider is missing');
      provider.configuration.websocketProvider.disconnect();
    });
    await expect(modeToggle(page)).toBeDisabled({ timeout: 15_000 });

    await modeToggle(page).hover();

    const tooltipPattern = /Source mode requires a live connection/i;
    await expect(page.getByRole('tooltip').filter({ hasText: tooltipPattern })).toBeVisible({
      timeout: 5_000,
    });
  });
});
