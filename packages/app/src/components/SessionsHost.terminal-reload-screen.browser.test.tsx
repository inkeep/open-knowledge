import type {
  OkDesktopBridge,
  OkTerminalDockState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  fullScreenTui,
  observeTerminalScreens,
} from '@/cloud-web/desktop-window/terminal-tui-screen.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  runPaneCommand,
  shrinkTerminalPane,
} from './pane-window.test-helper';

function reloadableMain(shells: ReturnType<typeof liveTerminalPaneAnswers>) {
  let saved: OkTerminalDockState['terminal'];
  let rendererAlive = true;
  const terminal: OkDesktopBridge['terminal'] = {
    ...shells.terminal,
    kill: async (ptyId) => {
      if (rendererAlive) await shells.terminal.kill(ptyId);
    },
    setOrder: (order) => {
      if (rendererAlive) shells.terminal.setOrder(order);
    },
    setDockState: async (update) => {
      if (rendererAlive && update.surface === 'terminal')
        saved = { order: update.order, activeKey: update.activeKey };
      return { ok: true };
    },
    getDockState: async () => ({
      terminalVisible: true,
      agentPanelVisible: false,
      placement: 'bottom',
      ...(saved === undefined ? {} : { terminal: saved }),
    }),
  };
  return {
    terminal,
    reloadRenderer(unmount: () => void) {
      rendererAlive = false;
      unmount();
      rendererAlive = true;
    },
  };
}

async function showTerminalPane() {
  const button = paneButton('Terminal');
  await expect.element(button).toBeVisible();
  if (button.element().getAttribute('aria-pressed') !== 'true') await button.click();
  await expect.element(button).toHaveAttribute('aria-pressed', 'true');
}

test('after a reload, a program in a background terminal tab shows its screen as drawn when its tab is selected, and its next output in view', async () => {
  const { members, shownTerminalRows, expectShownTerminalRows } = observeTerminalScreens();
  const shells = liveTerminalPaneAnswers();
  const main = reloadableMain(shells);
  const { terminal } = main;
  const brainId = crypto.randomUUID();
  await openPaneWindow({ terminal, members, brainId });
  await openPaneDocument();
  await showTerminalPane();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await expect
    .poll(() => shownTerminalRows('Terminal 1')?.length)
    .toBe(shells.size('live-terminal-1').rows);
  const program = fullScreenTui(shells.size('live-terminal-1'));
  shells.print('live-terminal-1', program.firstFrame.bytes);
  await expectShownTerminalRows('Terminal 1', program.firstFrame.screen);
  await runPaneCommand('New Terminal', 'new-terminal');
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1', 'live-terminal-2']);
  await expect.poll(() => shownTerminalRows('Terminal 1')).toBeNull();

  main.reloadRenderer(cleanup);
  expect(shells.requests.kill).toEqual([]);
  await openPaneWindow({ terminal, members, brainId });
  await showTerminalPane();
  await expect
    .poll(() => [...shells.requests.adopt].sort())
    .toEqual(['live-terminal-1', 'live-terminal-2']);
  await expect.poll(() => shownTerminalRows('Terminal 2')).not.toBeNull();
  await expect.poll(() => shownTerminalRows('Terminal 1')).toBeNull();
  await page.getByRole('tab', { name: 'Terminal 1', exact: true }).click();

  await expectShownTerminalRows('Terminal 1', program.firstFrame.screen);
  const next = program.answer('written after the reload');
  shells.print('live-terminal-1', next.bytes);
  await expectShownTerminalRows('Terminal 1', next.screen);
  expect(shells.requests.create).toHaveLength(2);
  expect(shells.requests.kill).toEqual([]);
});

test('after a reload, a program in a background terminal tab whose dock then got shorter shows its screen at the new size when its tab is selected, and its next output in view', async ({
  signal,
  task,
  onTestFinished,
}) => {
  const { members, shownTerminalRows, expectShownTerminalRows } = observeTerminalScreens();
  const shells = liveTerminalPaneAnswers();
  let phase = 'opening the first pane';
  const report = () =>
    console.error('Terminal reload aborted', {
      phase,
      timeout: task.timeout,
      requests: shells.requests,
    });
  signal.addEventListener('abort', report, { once: true });
  onTestFinished(() => signal.removeEventListener('abort', report));
  const main = reloadableMain(shells);
  const { terminal } = main;
  const brainId = crypto.randomUUID();
  await openPaneWindow({ terminal, members, brainId });
  phase = 'opening the document';
  await openPaneDocument();
  phase = 'starting the first terminal';
  await showTerminalPane();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await expect
    .poll(() => shownTerminalRows('Terminal 1')?.length)
    .toBe(shells.size('live-terminal-1').rows);
  const drawnAt = shells.size('live-terminal-1');
  const program = fullScreenTui(drawnAt);
  phase = 'drawing the initial screen';
  shells.print('live-terminal-1', program.firstFrame.bytes);
  await expectShownTerminalRows('Terminal 1', program.firstFrame.screen);
  phase = 'starting the second terminal';
  await runPaneCommand('New Terminal', 'new-terminal');
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1', 'live-terminal-2']);
  await expect.poll(() => shownTerminalRows('Terminal 1')).toBeNull();

  phase = 'reloading and adopting the terminals';
  main.reloadRenderer(cleanup);
  await openPaneWindow({ terminal, members, brainId });
  await showTerminalPane();
  await expect
    .poll(() => [...shells.requests.adopt].sort())
    .toEqual(['live-terminal-1', 'live-terminal-2']);
  await expect.poll(() => shownTerminalRows('Terminal 2')).not.toBeNull();
  await expect.poll(() => shownTerminalRows('Terminal 1')).toBeNull();
  phase = 'shrinking the dock';
  await shrinkTerminalPane(1);
  await expect.poll(() => shells.size('live-terminal-2').rows).toBeLessThan(drawnAt.rows);
  await expect
    .poll(() => shownTerminalRows('Terminal 2')?.length)
    .toBe(shells.size('live-terminal-2').rows);
  expect(shells.size('live-terminal-1')).toEqual(drawnAt);
  phase = 'revealing the background terminal';
  await page.getByRole('tab', { name: 'Terminal 1', exact: true }).click();

  const shorter = shells.size('live-terminal-2');
  await expect.poll(() => shells.size('live-terminal-1')).toEqual(shorter);
  phase = 'redrawing at the shorter size';
  const redrawn = program.redraw(shorter);
  shells.print('live-terminal-1', redrawn.bytes);
  await expectShownTerminalRows('Terminal 1', redrawn.screen);
  phase = 'showing the next answer';
  const next = program.answer('written after the reload');
  shells.print('live-terminal-1', next.bytes);
  await expectShownTerminalRows('Terminal 1', next.screen);
  expect(shells.requests.create).toHaveLength(2);
  expect(shells.requests.kill).toEqual([]);
});
