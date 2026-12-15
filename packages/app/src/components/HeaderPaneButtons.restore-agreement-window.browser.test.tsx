import type { OkTerminalDockState } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test } from 'vitest';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { observePaneFrames, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

test('both restored panes agree with their buttons from the first visible frame', async () => {
  const restore = Promise.withResolvers<OkTerminalDockState>();
  const saved = { agentPanelVisible: true, terminalVisible: true };
  onTestFinished(() => restore.resolve(saved));
  const { terminal, requests } = trackedTerminalPaneAnswers({ dockState: () => restore.promise });
  await openPaneWindow({ terminal });
  expect(requests.dockReads).toBeGreaterThan(0);
  const agents = paneUnit('agents');
  const dock = paneUnit('terminal');
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(agents).not.toBeVisible();
  await expect.element(dock).not.toBeVisible();
  const frames = observePaneFrames(['agents', 'terminal']);
  await frames.ready;
  restore.resolve(saved);
  await expect.element(agents).toBeVisible();
  await expect.element(dock).toBeVisible();
  await frames.assertAgreement();
});
