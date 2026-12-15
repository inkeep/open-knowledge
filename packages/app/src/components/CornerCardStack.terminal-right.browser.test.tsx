import { expect, test } from 'vitest';
import { openFeedbackWithTerminal } from './corner-terminal-layout.test-helper';
import { expectPanesFillRow } from './pane-window.test-helper';

test('feedback stays visible and clickable over the terminal on the right', async () => {
  const { input, moveRight, moveBottom, rate } = await openFeedbackWithTerminal();
  await moveRight.click();
  await expect.element(moveBottom).toBeVisible();
  await expect.element(input).toBeVisible();
  await expectPanesFillRow(['editor', 'terminal']);
  await rate('Good');
});
