import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

async function clickThrough(stack: Element, point: { x: number; y: number }) {
  const target = document.elementFromPoint(point.x, point.y);
  if (target === null) throw new Error('No rendered element is under the gap');
  expect(stack.contains(target)).toBe(false);
  let received = false;
  const receive = () => {
    received = true;
  };
  target.addEventListener('click', receive);
  onTestFinished(() => target.removeEventListener('click', receive));
  await userEvent.pointer({ keys: '[MouseLeft]', coords: point });
  expect(received).toBe(true);
}

test('the corner shows one card, leaves the space above it clickable, and a long update failure wraps inside its toast', async () => {
  const opened = await openCornerWindow({ feedback: true });
  const stack = page.getByRole('region', { name: 'Updates and feedback', exact: true });
  const feedback = stack.getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(feedback).toBeVisible();
  expect(stack.getByRole('region').elements()).toHaveLength(1);
  const feedbackBox = feedback.element().getBoundingClientRect();
  await clickThrough(stack.element(), {
    x: feedbackBox.left + feedbackBox.width / 2,
    y: feedbackBox.top - 8,
  });
  await feedback.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(feedback).not.toBeInTheDocument();

  await page.viewport(720, 480);
  const path = `/Users/someone/${'a'.repeat(400)}/OpenKnowledge.app`;
  const body = `Relaunch failed — please restart manually: ${path}`;
  opened.bridge.updateEvents.relaunchFailed({ version: '9.9.9', message: path });
  const failure = page
    .getByRole('region', { name: 'Notifications', exact: true })
    .getByRole('dialog')
    .filter({ hasText: body });
  const text = failure.getByText(body, { exact: true });
  await expect.element(text).toBeVisible();
  const range = document.createRange();
  range.selectNodeContents(text.element());
  const lines = [...range.getClientRects()];
  const cardBox = failure.element().getBoundingClientRect();
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) {
    expect(line.left).toBeGreaterThanOrEqual(cardBox.left);
    expect(line.right).toBeLessThanOrEqual(cardBox.right);
  }
  await failure.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(failure).not.toBeInTheDocument();
});
