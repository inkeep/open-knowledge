import { expect, test } from './_helpers';

for (const gesture of ['header gear', 'keyboard shortcut', 'command palette']) {
  test(`Brain settings opened from the ${gesture} closes and returns to the document`, async ({
    page,
    api,
  }) => {
    await api.seedDocs([{ name: 'settings-example', markdown: '# Example' }]);
    await page.goto('/#/settings-example.md');
    const gear = page.getByTestId('header-settings-button');
    await expect(gear).toBeVisible();
    if (gesture === 'header gear') await gear.click();
    else if (gesture === 'keyboard shortcut') await page.locator('body').press('ControlOrMeta+,');
    else {
      await page.keyboard.press('ControlOrMeta+k');
      await page.locator('[cmdk-input]').fill('Settings');
      await page.getByTestId('command-palette-settings').click();
    }
    const panel = page.getByRole('dialog', { name: 'Brain settings' });
    await expect(panel.getByRole('heading', { name: 'Files and links' })).toBeVisible();
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(page).toHaveURL(/#\/settings-example\.md$/);
  });
}
