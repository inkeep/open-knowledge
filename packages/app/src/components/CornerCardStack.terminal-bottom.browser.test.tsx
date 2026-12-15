import { expect, test } from 'vitest';
import { openFeedbackWithTerminal } from './corner-terminal-layout.test-helper';
import { paneUnit } from './pane-window.test-helper';

test('feedback stays visible and clickable over the terminal at the bottom', async () => {
  const { moveRight, rate } = await openFeedbackWithTerminal();
  await expect.element(moveRight).toBeVisible();
  await expect
    .poll(() => paneUnit('terminal').getBoundingClientRect().top)
    .toBeGreaterThanOrEqual(paneUnit('editor').getBoundingClientRect().bottom);
  await rate('Not great');
});
