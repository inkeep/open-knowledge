import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openFeedbackWithTerminal } from './corner-terminal-layout.test-helper';
import { paneButton, paneUnit } from './pane-window.test-helper';

test('feedback stays visible and clickable over the terminal beside chat', async () => {
  const { input, moveRight, rate } = await openFeedbackWithTerminal();
  await expect.element(moveRight).toBeVisible();
  await paneButton('Agents').click();
  await expect
    .element(page.getByRole('textbox', { name: 'Message Codex', exact: true }))
    .toBeVisible();
  await expect.element(input).toBeVisible();
  await expect
    .poll(() => paneUnit('agents').getBoundingClientRect().left)
    .toBeGreaterThanOrEqual(paneUnit('terminal').getBoundingClientRect().right);
  await rate('Not great');
});
