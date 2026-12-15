import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { APP_HEADER_TRAFFIC_LIGHT_POSITION } from '../../../desktop/src/main/window-chrome.ts';
import { openHeaderWindow } from './app-header-window.test-helper';
import { openPaneDocument } from './pane-window.test-helper';

test('Files closes and reopens from the header, leaving navigation in place', async () => {
  await openHeaderWindow({
    platform: 'darwin',
    locale: 'en',
    viewport: { width: 1280, height: 800 },
  });
  await openPaneDocument();
  const viewOptions = page.getByRole('button', { name: 'Tree view options' });
  await viewOptions.click();
  const menu = page.getByRole('menu');
  await expect.element(menu.getByRole('menuitemcheckbox', { name: 'Hidden files' })).toBeVisible();
  expect(menu.getByRole('menuitem', { name: 'Hide Files', exact: true }).query()).toBeNull();
  await userEvent.keyboard('{Escape}');
  await expect.element(viewOptions).toHaveFocus();

  const header = page.getByRole('banner', { name: 'Application', exact: true });
  const names = ['Back', 'Forward', 'Search brain'];
  const positions = async () => {
    const readings = [];
    for (const name of names) {
      const navigation = page.getByRole('button', { name, exact: true });
      const inHeader = header.getByRole('button', { name, exact: true });
      await expect.element(inHeader).toBeVisible();
      expect(navigation.elements()).toEqual([inHeader.element()]);
      const { x, y } = inHeader.element().getBoundingClientRect();
      readings.push([Math.round(x), Math.round(y)]);
    }
    return readings;
  };

  const files = page.getByRole('button', { name: /^Hide Files \(/ });
  await expect.element(files).toHaveAttribute('aria-expanded', 'true');
  const before = await positions();
  await files.click();
  const reopen = page.getByRole('button', { name: /^Show Files \(/ });
  await expect.element(reopen).toHaveAttribute('aria-expanded', 'false');
  expect(await positions(), 'closing Files leaves navigation in place').toEqual(before);

  const row = header.element().getBoundingClientRect();
  const reopenButton = reopen.element();
  const tabRow = reopenButton.closest('header');
  if (tabRow === null) throw new Error('The Files toggle has no editor tab row');
  const toggle = reopenButton.getBoundingClientRect();
  const tabs = tabRow.getBoundingClientRect();
  const reserve = Number.parseFloat(
    getComputedStyle(header.element()).getPropertyValue('--ok-titlebar-reserve-left'),
  );
  expect(reserve).toBeGreaterThan(0);
  expect(toggle.width, 'the Files toggle in the tab row is visible').toBeGreaterThan(0);
  expect(
    toggle.top,
    'the tab-row toggle is safely below the window buttons',
  ).toBeGreaterThanOrEqual(row.bottom);
  expect(toggle.left - tabs.left, 'the tab-row toggle needs no traffic-light inset').toBeLessThan(
    APP_HEADER_TRAFFIC_LIGHT_POSITION.x,
  );

  await reopen.click();
  await expect.element(files).toHaveAttribute('aria-expanded', 'true');
  expect(await positions(), 'reopening Files leaves navigation in place').toEqual(before);
});
