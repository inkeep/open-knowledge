import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { CORNER_CARD_SEEN_AFTER_MS } from '@/lib/proactive-cards-store';
import { openCornerWindow } from './corner-stack-window.test-helper';
import { cornerCardCount, cornerRegion, storedProactiveCards } from './proactive-cards.test-helper';

test('a due card shows in a brain without taking focus, stays with its draft through settings and home, and counts as shown', async () => {
  const opened = await openCornerWindow({ feedback: true });
  const brainPath = opened.router.state.location.pathname;
  const card = cornerRegion().getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(card).toBeVisible();
  expect(card.element().contains(document.activeElement)).toBe(false);
  await expect
    .poll(() => storedProactiveCards().doneAt?.feedback, { timeout: CORNER_CARD_SEEN_AFTER_MS * 2 })
    .toBeTypeOf('number');

  await card.getByRole('radio', { name: 'Good', exact: true }).click();
  const note = card.getByRole('textbox', { name: 'Tell us more (optional)' });
  await note.fill('half a thought');

  await act(() => opened.router.navigate({ href: `${brainPath}?settings=preferences` }));
  await expect.element(page.getByTestId('brain-settings-dialog')).toBeVisible();
  await act(() => opened.router.navigate({ href: brainPath }));
  await expect.element(page.getByTestId('brain-settings-dialog')).not.toBeInTheDocument();
  await expect.element(card).toBeVisible();
  await expect.element(note).toHaveValue('half a thought');

  await act(() => opened.router.navigate({ to: '/this-device' }));
  await expect.element(card).toBeVisible();
  await expect.element(note).toHaveValue('half a thought');

  await card.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  await act(() => opened.router.navigate({ to: brainPath }));
  await expect
    .element(page.getByRole('treeitem', { name: 'note-0.md', exact: true }))
    .toBeVisible();
  expect(cornerCardCount()).toBe(0);
});
