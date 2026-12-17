import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

async function expectBrowserHost(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => (window as { okDesktop?: unknown }).okDesktop === undefined),
  ).toBe(true);
}

test.describe('Spelling settings — browser host', () => {
  test('browser settings offer no desktop spelling controls', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('header-settings-button').click();
    await expect(page.getByRole('dialog', { name: 'Brain settings' })).toBeVisible({
      timeout: 10_000,
    });
    await expectBrowserHost(page);
    await expect(page.getByTestId('settings-spelling')).toHaveCount(0);
    await expect(page.getByTestId('settings-spellcheck-row')).toHaveCount(0);
    await expect(page.getByTestId('settings-spellcheck-toggle')).toHaveCount(0);
    await expect(page.getByTestId('settings-spellcheck-languages-row')).toHaveCount(0);
  });

  test('the editor leaves spelling to the browser', async ({ page, api }) => {
    const documentPath = `test-spellcheck-browser-${Date.now().toString(36)}`;
    await api.createPage(`${documentPath}.md`);
    await page.goto(`/#/${documentPath}.md`);
    await page.waitForSelector(EDITOR);
    await expectBrowserHost(page);

    const editable = page.locator(EDITOR).first();
    expect(await editable.getAttribute('spellcheck')).toBeNull();
    expect(
      await editable.evaluate((element) => ({
        editable: (element as HTMLElement).isContentEditable,
        spellcheck: (element as HTMLElement).spellcheck,
      })),
    ).toEqual({ editable: true, spellcheck: true });
  });
});
