import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  expectPanesFillRow,
  observePaneFrames,
  openPaneDocument,
  openPaneWindow,
  paneButton,
  paneUnit,
} from './pane-window.test-helper';

test('the bottom terminal keeps its size beside the editor and agents as it closes and reopens', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const samples = observePaneFrames(['terminal']);
  await samples.ready;
  await paneButton('Terminal').click();
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  const inputElement = input.element();
  const height = paneUnit('terminal').getBoundingClientRect().height;
  await paneButton('Agents').click();
  await expect
    .element(page.getByRole('region', { name: 'Agent panel', exact: true }))
    .toBeVisible();
  const widthBesideAgents = paneUnit('terminal').getBoundingClientRect().width;
  await paneButton('Terminal').click();
  await expect.element(inputElement).not.toBeVisible();
  await expectPanesFillRow(['editor', 'agents']);
  await paneButton('Terminal').click();
  await expect.element(input).toBeVisible();
  await expect
    .poll(() => paneUnit('terminal').getBoundingClientRect().height)
    .toBeCloseTo(height, 0);
  expect(paneUnit('terminal').getBoundingClientRect().width).toBeCloseTo(widthBesideAgents, 0);
  await page.getByRole('button', { name: /^Close Terminal/ }).click();
  await expect.element(inputElement).not.toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await samples.assertAgreement();
});
