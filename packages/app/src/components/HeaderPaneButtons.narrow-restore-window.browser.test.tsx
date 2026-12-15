import type { OkTerminalDockState } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

test('a narrow selection survives a late dock restore and widening reveals the saved layout', async () => {
  const restore = Promise.withResolvers<OkTerminalDockState>();
  const state = { agentPanelVisible: false, terminalVisible: true };
  onTestFinished(() => restore.resolve(state));
  const { terminal, requests } = trackedTerminalPaneAnswers({ dockState: () => restore.promise });
  await openPaneWindow({ terminal, viewport: { width: 720, height: 800 } });
  expect(requests.dockReads).toBeGreaterThan(0);
  await paneButton('Agents').click();
  const agents = paneUnit('agents');
  await expect.element(agents).toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  restore.resolve(state);
  await expect
    .poll(() => requests.dockState.some((write) => write.surface === 'terminal'))
    .toBe(true);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(agents).toBeVisible();
  await page.viewport(1600, 900);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneUnit('terminal')).toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(agents).not.toBeVisible();
});
