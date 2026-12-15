import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  paneUnit,
  runPaneCommand,
} from './pane-window.test-helper';

test('palette commands move the terminal to the right and back to the bottom', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  await paneButton('Terminal').click();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await runPaneCommand('Move Terminal to right', 'move-terminal');
  await expect
    .poll(
      () =>
        paneUnit('terminal').getBoundingClientRect().left >=
        paneUnit('editor').getBoundingClientRect().right,
    )
    .toBe(true);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await runPaneCommand('Move Terminal to bottom', 'move-terminal');
  await expect
    .poll(
      () =>
        paneUnit('terminal').getBoundingClientRect().top >=
        paneUnit('editor').getBoundingClientRect().bottom,
    )
    .toBe(true);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
});
