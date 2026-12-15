import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  expectShownTerminalRows,
  fullScreenTui,
  shownTerminalRows,
} from '@/cloud-web/desktop-window/terminal-tui-screen.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  runPaneCommand,
  shrinkTerminalPane,
} from './pane-window.test-helper';

const SCREEN_READER: Pick<OkDesktopBridge, 'accessibility'> = {
  accessibility: { isScreenReaderActive: () => true, onScreenReaderChanged: () => () => {} },
};

test('a program in a background terminal tab whose dock got shorter shows its screen at the new size when its tab is selected, and its next output in view', async () => {
  const shells = liveTerminalPaneAnswers();
  await openPaneWindow({ terminal: shells.terminal, members: SCREEN_READER });
  await openPaneDocument();
  await paneButton('Terminal').click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await expect
    .poll(() => shownTerminalRows('Terminal 1')?.length)
    .toBe(shells.size('live-terminal-1').rows);
  const drawnAt = shells.size('live-terminal-1');
  const program = fullScreenTui(drawnAt);
  shells.print('live-terminal-1', program.firstFrame.bytes);
  await expectShownTerminalRows('Terminal 1', program.firstFrame.screen);
  await runPaneCommand('New Terminal', 'new-terminal');
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1', 'live-terminal-2']);
  await expect.poll(() => shownTerminalRows('Terminal 1')).toBeNull();

  await shrinkTerminalPane(1);
  await expect.poll(() => shells.size('live-terminal-2').rows).toBeLessThan(drawnAt.rows);
  await expect
    .poll(() => shownTerminalRows('Terminal 2')?.length)
    .toBe(shells.size('live-terminal-2').rows);
  expect(shells.size('live-terminal-1')).toEqual(drawnAt);
  await page.getByRole('tab', { name: 'Terminal 1', exact: true }).click();

  const shorter = shells.size('live-terminal-2');
  await expect.poll(() => shells.size('live-terminal-1')).toEqual(shorter);
  const redrawn = program.redraw(shorter);
  shells.print('live-terminal-1', redrawn.bytes);
  await expectShownTerminalRows('Terminal 1', redrawn.screen);
  const next = program.answer('written after the dock got shorter');
  shells.print('live-terminal-1', next.bytes);
  await expectShownTerminalRows('Terminal 1', next.screen);
  expect(shells.requests.create).toHaveLength(2);
  expect(shells.requests.kill).toEqual([]);
});
