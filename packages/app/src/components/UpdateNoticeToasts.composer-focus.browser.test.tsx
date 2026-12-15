import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { CORNER_CHAT_THREAD, openCornerWindow, tabStops } from './corner-stack-window.test-helper';

test('an arriving update toast preserves composer focus and adds no tab stops outside the toast tray', async () => {
  const opened = await openCornerWindow({ thread: CORNER_CHAT_THREAD });
  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  const composer = page.getByRole('textbox', { name: 'Message Codex', exact: true });
  await expect.element(composer).toBeVisible();
  await composer.click();
  const focused = document.activeElement;
  expect(composer.element().contains(focused)).toBe(true);
  const before = tabStops();
  opened.bridge.updateEvents.relaunchFailed({
    version: '9.9.9',
    downloadUrl: 'https://example.test/download',
  });
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  await expect
    .element(tray.getByRole('dialog').filter({ hasText: "Update to 9.9.9 didn't install." }))
    .toBeVisible();
  expect(document.activeElement).toBe(focused);
  expect(before.length).toBeGreaterThan(0);
  expect(tabStops({ outside: tray.element() })).toEqual(before);
});
