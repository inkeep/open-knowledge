import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  runPaneCommand,
} from './pane-window.test-helper';

test('palette commands show and hide the terminal, and New Terminal from a hidden terminal shows it with a new session', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  await runPaneCommand('Show Terminal', 'toggle-terminal');
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  const inputElement = input.element();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await runPaneCommand('Hide Terminal', 'toggle-terminal');
  await expect.element(inputElement).not.toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await runPaneCommand('New Terminal', 'new-terminal');
  await expect.element(input).toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  const tabs = page.getByRole('tablist', { name: 'Terminal sessions' }).getByRole('tab');
  await expect.poll(() => tabs.elements().length).toBe(2);
});
