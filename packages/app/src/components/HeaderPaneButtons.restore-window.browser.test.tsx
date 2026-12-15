import type { OkTerminalDockState } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test } from 'vitest';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { observePaneFrames, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

test('a late dock restore preserves a pane choice and keeps both buttons in step', async () => {
  const restore = Promise.withResolvers<OkTerminalDockState>();
  const state = { agentPanelVisible: false, terminalVisible: true };
  onTestFinished(() => restore.resolve(state));
  const { terminal, requests } = trackedTerminalPaneAnswers({ dockState: () => restore.promise });
  await openPaneWindow({ terminal });
  expect(requests.dockReads).toBeGreaterThan(0);
  for (const pane of ['Agents', 'Terminal'] as const) {
    await expect.element(paneButton(pane)).toHaveAttribute('aria-pressed', 'false');
    await expect.element(paneButton(pane)).toBeEnabled();
  }
  const frames = observePaneFrames(['agents', 'terminal']);
  await frames.ready;
  await paneButton('Agents').click();
  await expect.element(paneUnit('agents')).toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  restore.resolve(state);
  await expect.element(paneUnit('terminal')).toBeVisible();
  await expect.element(paneUnit('agents')).toBeVisible();
  for (const pane of ['Agents', 'Terminal'] as const) {
    await expect.element(paneButton(pane)).toHaveAttribute('aria-pressed', 'true');
  }
  await frames.assertAgreement();
});
