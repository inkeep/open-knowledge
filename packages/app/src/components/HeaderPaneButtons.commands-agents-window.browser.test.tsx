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

test('palette commands show and hide Agents beside a terminal and both buttons follow', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  await paneButton('Terminal').click();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await runPaneCommand('Show Agents', 'toggle-agent-panel');
  const agents = paneUnit('agents');
  await expect.element(agents).toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await paneButton('Agents').click();
  await expect.element(agents).not.toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await runPaneCommand('Show Agents', 'toggle-agent-panel');
  await expect.element(agents).toBeVisible();
  await runPaneCommand('Hide Agents', 'toggle-agent-panel');
  await expect.element(agents).not.toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
});
