import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { answerExampleSite, expect, test, waitForActiveProviderSynced } from './_helpers';

async function reachWithKeyboard(page: Page, from: Locator, target: Locator, key: string) {
  await from.focus();
  await expect(async () => {
    await page.keyboard.press(key);
    await expect(target).toBeFocused({ timeout: 250 });
  }).toPass({ timeout: 15_000 });
}

test('a web link in the Links panel keeps a visible focus outline in forced colors', async ({
  page,
  api,
}) => {
  const documentPath = `links-panel-forced-colors-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Links\n\n[Example Docs](https://example.com/docs)\n' },
  ]);
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const information = page.locator('#doc-panel');
  const linksTab = information.getByRole('tab', { name: 'Links' });
  await linksTab.click();
  const link = information.locator('a[href="https://example.com/docs"]');
  await expect(link).toBeVisible();

  await reachWithKeyboard(page, linksTab, link, 'Tab');

  expect(await link.evaluate((el) => el.matches(':focus-visible'))).toBe(true);
  await expect(link).not.toHaveCSS('outline-style', 'none');
});

test('the toolbar of an embed shows while its link has keyboard focus', async ({ page, api }) => {
  const documentPath = `embed-toolbar-focus-${randomUUID().slice(0, 8)}`;
  await answerExampleSite(page);
  await api.seedDocs([
    { name: documentPath, markdown: '# Embed\n\n<Embed src="https://example.com/embedded" />\n' },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const open = page.getByRole('link', { name: 'Open embedded URL in a new tab or window' });
  const toolbar = page.locator('.jsx-component-chrome').filter({ has: open });
  await expect(open).toBeAttached();
  await page.mouse.move(0, 0);
  await expect(toolbar).toHaveCSS('opacity', '0');

  await reachWithKeyboard(
    page,
    page.locator('#doc-panel').getByRole('tab').first(),
    open,
    'Shift+Tab',
  );

  await expect(toolbar).toHaveCSS('opacity', '1');
});
