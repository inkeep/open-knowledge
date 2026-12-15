import { expect } from 'vitest';
import { page } from 'vitest/browser';
import { CORNER_CHAT_THREAD, openCornerWindow } from './corner-stack-window.test-helper';
import { paneButton } from './pane-window.test-helper';

export async function openFeedbackWithTerminal() {
  await openCornerWindow({ feedback: true, terminal: true, thread: CORNER_CHAT_THREAD });
  const feedback = page.getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(feedback).toBeVisible();
  const card = feedback.element();
  await paneButton('Terminal').click();
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  const moveRight = page.getByRole('button', { name: 'Move Terminal to right', exact: true });
  const moveBottom = page.getByRole('button', { name: 'Move Terminal to bottom', exact: true });

  const rate = async (name: 'Good' | 'Not great') => {
    await expect.element(feedback).toBeVisible();
    expect(feedback.element()).toBe(card);
    const rating = feedback.getByRole('radio', { name, exact: true });
    await expect.element(rating).toHaveAttribute('aria-checked', 'false');
    await rating.click();
    await expect.element(rating).toHaveAttribute('aria-checked', 'true');
    await expect.element(feedback.getByPlaceholder('Tell us more (optional)')).toBeVisible();
  };

  return { input, moveRight, moveBottom, rate };
}
