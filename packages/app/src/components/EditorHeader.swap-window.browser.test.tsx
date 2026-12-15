import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('right-clicking the empty tab row offers and swaps the sidebars', async () => {
  await openCornerWindow();
  const file = page.getByRole('treeitem', { name: 'note.md', exact: true });
  await file.click();
  const text = page.getByText('A note in this brain.', { exact: true });
  await expect.element(text).toBeVisible();
  const actions = page.getByRole('group', { name: 'pane 1 note' });
  const docToggle = page.getByRole('button', { name: /^(Show|Hide) panel \(/ });
  const filesToggle = page.getByRole('button', { name: /^(Show|Hide) Files \(/ });
  const dividerBefore = (toggle: Element) => {
    const divider = toggle.parentElement?.querySelector('[data-slot="separator"]');
    if (!divider) throw new Error('The header toggle has no divider');
    return divider.getBoundingClientRect();
  };
  await expect.element(actions).toBeVisible();
  const betweenActionsAndToggle = (toggle: Element) => {
    const divider = dividerBefore(toggle);
    expect(divider.width).toBeGreaterThan(0);
    expect(divider.left).toBeGreaterThanOrEqual(
      actions.element().getBoundingClientRect().right - 1,
    );
    expect(divider.right).toBeLessThanOrEqual(toggle.getBoundingClientRect().left);
  };
  betweenActionsAndToggle(docToggle.element());
  const expanded = docToggle.element().getAttribute('aria-expanded');
  await docToggle.click();
  await expect.element(docToggle).not.toHaveAttribute('aria-expanded', expanded ?? '');
  betweenActionsAndToggle(docToggle.element());
  await docToggle.click();
  await expect.element(docToggle).toHaveAttribute('aria-expanded', expanded ?? '');
  const before = file.element().getBoundingClientRect();
  const tabs = document.querySelector('[data-editor-pane-tabs]');
  if (tabs === null) throw new Error('The editor tab row is missing');
  const box = tabs.getBoundingClientRect();
  expect(box.width).toBeGreaterThan(0);
  const add = page
    .getByRole('button', { name: 'New tab', exact: true })
    .element()
    .getBoundingClientRect();
  const point = {
    x: (add.right + actions.element().getBoundingClientRect().left) / 2,
    y: box.top + box.height / 2,
  };
  const hit = document.elementFromPoint(point.x, point.y);
  if (hit === null) throw new Error('The empty tab row is outside the viewport');
  expect(tabs.contains(hit)).toBe(true);
  expect(hit.closest('button, [role="tab"]')).toBeNull();
  await userEvent.pointer({ keys: '[MouseRight]', coords: point });
  const swap = page.getByRole('menuitem', {
    name: 'Swap file sidebar and document panel',
    exact: true,
  });
  await expect.element(swap).toBeVisible();
  await swap.click();
  await expect
    .poll(() => file.element().getBoundingClientRect().left)
    .toBeGreaterThan(before.right);
  betweenActionsAndToggle(filesToggle.element());
  expect(docToggle.element().getBoundingClientRect().right).toBeLessThan(
    actions.element().getBoundingClientRect().left,
  );
  expect(file.element().getBoundingClientRect().left).toBeGreaterThan(
    text.element().getBoundingClientRect().right,
  );
});
