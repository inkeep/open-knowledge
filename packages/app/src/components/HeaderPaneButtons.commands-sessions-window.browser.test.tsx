import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  runPaneCommand,
} from './pane-window.test-helper';

test('palette commands add terminal sessions and kill them until the Terminal button turns off', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  await paneButton('Terminal').click();
  const tabs = page.getByRole('tablist', { name: 'Terminal sessions' }).getByRole('tab');
  await expect.poll(() => tabs.elements().length).toBe(1);
  await runPaneCommand('New Terminal', 'new-terminal');
  await expect.poll(() => tabs.elements().length).toBe(2);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  for (const count of [1, 0]) {
    await runPaneCommand('Kill Terminal', 'kill-terminal');
    await expect.poll(() => tabs.elements().length).toBe(count);
    await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', String(count > 0));
  }
});
