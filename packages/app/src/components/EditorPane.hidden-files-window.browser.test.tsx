import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  runPaneCommand,
} from './pane-window.test-helper';

test('Show hidden files from the palette shows the editor and turns on the Files choice', async () => {
  await openPaneWindow();
  await openPaneDocument();
  await page.viewport(700, 900);
  await paneButton('Agents').click();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'false');

  await runPaneCommand('Show hidden files', 'toggle-show-hidden-files');
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await page.viewport(1600, 900);
  await page.getByRole('button', { name: 'Tree view options' }).click();
  await expect.element(page.getByTestId('tree-options-show-hidden-files')).toBeChecked();
});
