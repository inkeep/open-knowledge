import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { editorWindowMinSize } from '../../../desktop/src/main/window-min-size.ts';
import { resolveStyleValue } from './corner-card-rendering.test-helper';
import { openCornerWindow } from './corner-stack-window.test-helper';
import { PANE_CARD_GAP_PX } from './ui/pane-card';

test('the corner stack and feedback card fit the minimum desktop window', async () => {
  const minimum = editorWindowMinSize('darwin');
  await openCornerWindow({ feedback: true, viewport: minimum });
  const stack = page.getByRole('region', { name: 'Updates and feedback', exact: true });
  const feedback = stack.getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(feedback).toBeVisible();
  const header = page.getByRole('banner');
  await expect.element(header).toBeVisible();

  const cardMargin = Number.parseFloat(resolveStyleValue('width', 'var(--spacing)'));
  const inset = PANE_CARD_GAP_PX + cardMargin;
  const width = Number.parseFloat(resolveStyleValue('width', '18rem'));
  expect({ width: innerWidth, height: innerHeight }).toEqual(minimum);
  for (const surface of [stack, feedback]) {
    const bounds = surface.element().getBoundingClientRect();
    expect(bounds.left).toBeCloseTo(inset);
    expect(innerHeight - bounds.bottom).toBeCloseTo(inset);
    expect(bounds.width).toBeCloseTo(width);
    expect(bounds.right).toBeLessThan(innerWidth);
    expect(bounds.top).toBeGreaterThanOrEqual(header.element().getBoundingClientRect().bottom);
  }
  const close = feedback.getByRole('button', { name: 'Close', exact: true });
  await close.click();
  await expect.element(feedback).not.toBeInTheDocument();
});
