import { beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import {
  expectPanesFillRow,
  observePaneFrames,
  openPaneDocument,
  paneButton,
  paneUnit,
} from './pane-window.test-helper';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

test('the right terminal shares the row, leaves the editor width alone as it resizes and keeps its own when reopened', async () => {
  const { terminal } = trackedTerminalPaneAnswers({
    dockState: async () => ({
      terminalVisible: false,
      agentPanelVisible: true,
    }),
  });
  const opened = await openBrainWindow({
    terminal,
    viewport: { width: 2000, height: 900 },
    documents: ['note.md'],
    threads: [],
    beforeStart: () => {
      const bridge = window.okDesktop;
      if (bridge === undefined) throw new Error('The desktop bridge was not installed.');
      Object.assign(bridge.config, { e2eSmoke: true });
    },
  });
  await openPaneDocument();
  const frames = observePaneFrames(['terminal']);
  await frames.ready;
  opened.sendMenuAction('move-terminal');
  await paneButton('Terminal').click();
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  const inputElement = input.element();
  await expect
    .poll(
      () =>
        paneUnit('terminal').getBoundingClientRect().left >=
        paneUnit('editor').getBoundingClientRect().right,
    )
    .toBe(true);
  await expect.element(paneUnit('agents')).toBeVisible();
  const editorWidth = paneUnit('editor').getBoundingClientRect().width;
  const terminalWidth = paneUnit('terminal').getBoundingClientRect().width;
  await expectPanesFillRow(['editor', 'terminal', 'agents']);
  const beforeResize = paneUnit('agents').getBoundingClientRect().width;
  const splitter = page.getByRole('separator', { name: 'Resize Agents', exact: true });
  await expect.element(splitter).toBeVisible();
  const box = splitter.element().getBoundingClientRect();
  await userEvent.pointer([
    { keys: '[MouseLeft>]', coords: { x: box.x + box.width / 2, y: box.y + box.height / 2 } },
    { coords: { x: box.x + box.width / 2 + 80, y: box.y + box.height / 2 } },
    { keys: '[/MouseLeft]' },
  ]);
  await expect
    .poll(() => paneUnit('agents').getBoundingClientRect().width)
    .toBeLessThan(beforeResize);
  await expectPanesFillRow(['editor', 'terminal', 'agents']);
  expect(paneUnit('editor').getBoundingClientRect().width).toBeCloseTo(editorWidth, 0);
  expect(paneUnit('terminal').getBoundingClientRect().width).toBeGreaterThan(terminalWidth);
  const resizedTerminalWidth = paneUnit('terminal').getBoundingClientRect().width;
  await paneButton('Terminal').click();
  await expect.element(inputElement).not.toBeVisible();
  await paneButton('Terminal').click();
  await expect.element(input).toBeVisible();
  await expect
    .poll(() => paneUnit('terminal').getBoundingClientRect().width)
    .toBeCloseTo(resizedTerminalWidth, 0);
  await page.getByRole('button', { name: /^Close Terminal/ }).click();
  await expect.element(inputElement).not.toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await frames.assertAgreement();
});
