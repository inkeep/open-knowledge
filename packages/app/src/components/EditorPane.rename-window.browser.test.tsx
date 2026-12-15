import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { deepActiveElement } from '@/lib/focus-return';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  paneUnit,
  runPaneCommand,
} from './pane-window.test-helper';

test('palette Rename reveals the hidden editor and focuses the filename', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const editor = paneUnit('editor');
  await expect.element(editor).toBeVisible();
  await page.viewport(700, 900);
  await paneButton('Terminal').click();
  await expect.element(editor).not.toBeVisible();
  await runPaneCommand('Rename', 'rename');
  const filename = page.getByRole('textbox', { name: /^rename note\.md$/i });
  await expect.element(filename).toBeVisible();
  await expect.poll(() => deepActiveElement()).toBe(filename.element());
  await expect.element(editor).toBeVisible();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
});
