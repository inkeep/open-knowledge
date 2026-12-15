import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('a keyboard-focused sidebar footer control shows above the corner card, folded and expanded', async () => {
  await openCornerWindow({ feedback: true });
  const card = page.getByRole('region', { name: 'Share feedback', exact: true });
  const sidebar = page.getByRole('navigation', { name: 'Workspace', exact: true });
  const toggle = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
  const footerControl = sidebar.getByRole('button', { name: /^Report a bug/ });

  const expectMenuOnTop = async (state: string) => {
    await expect.element(card).toBeInTheDocument();
    await expect.element(sidebar).toHaveAttribute('data-state', state);
    footerControl.element().focus();
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}{Tab}');
    await expect.element(footerControl).toHaveFocus();
    expect(footerControl.element().matches(':focus-visible'), state).toBe(true);
    await expect
      .poll(() => {
        const box = footerControl.element().getBoundingClientRect();
        const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return footerControl.element().contains(top);
      }, state)
      .toBe(true);
  };

  await expectMenuOnTop('collapsed');
  await toggle.click();
  await expectMenuOnTop('expanded');
  await toggle.click();
  await expect.element(card).toBeVisible();
});
