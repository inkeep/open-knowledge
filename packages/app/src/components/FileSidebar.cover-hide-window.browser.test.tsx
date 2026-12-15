import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openHeaderWindow } from './app-header-window.test-helper';
import { openPaneDocument } from './pane-window.test-helper';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 390, height: 800 };

test('Hide Files in the Files cover keeps Files closed after widening, where Back lets it dock', async () => {
  await openHeaderWindow({ platform: 'darwin', locale: 'en', viewport: WIDE });
  await openPaneDocument();
  const hideFilesButton = page.getByRole('button', { name: /^Hide Files \(/ });
  const showFilesButton = page.getByRole('button', { name: /^Show Files \(/ });
  const back = page.getByRole('button', { name: 'Back to editor', exact: true });
  const panelDocked = page.getByRole('button', { name: /^Hide panel \(/ });
  const panelHiddenForFit = page.getByRole('button', { name: /^Show panel \(/ });
  await expect.element(hideFilesButton).toHaveAttribute('aria-expanded', 'true');
  await expect.element(panelDocked).toHaveAttribute('aria-expanded', 'true');

  const openCover = async () => {
    await page.viewport(NARROW.width, NARROW.height);
    await expect.element(panelHiddenForFit).toBeInTheDocument();
    await expect.element(showFilesButton).toHaveAttribute('aria-expanded', 'false');
    await showFilesButton.click();
    await expect.element(back).toBeVisible();
  };
  const widen = async () => {
    await page.viewport(WIDE.width, WIDE.height);
    await expect.element(panelDocked).toHaveAttribute('aria-expanded', 'true');
  };

  await openCover();
  await back.click();
  await expect.element(back).not.toBeInTheDocument();
  await widen();
  await expect.element(hideFilesButton).toHaveAttribute('aria-expanded', 'true');

  await openCover();
  await page.getByRole('button', { name: 'Tree view options' }).click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Hide Files', exact: true }).click();
  await expect.element(back).not.toBeInTheDocument();
  await expect.element(showFilesButton).toHaveFocus();
  await widen();
  await expect.element(showFilesButton).toHaveAttribute('aria-expanded', 'false');
  expect(hideFilesButton.query()).toBeNull();
});
