import { expect, test } from 'vitest';
import { type Locator, page } from 'vitest/browser';
import { resolveStyleValue } from './corner-card-rendering.test-helper';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('the corner card sits in the window corner over the sidebar, folded and expanded, 18rem wide', async () => {
  await openCornerWindow({ feedback: true });
  const stack = page.getByRole('region', { name: 'Updates and feedback', exact: true });
  const sidebar = page.getByRole('navigation', { name: 'Workspace', exact: true });
  const toggle = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
  const cornerInset = Number.parseFloat(resolveStyleValue('width', 'calc(var(--spacing) * 3)'));
  const cardWidth = Number.parseFloat(resolveStyleValue('width', '18rem'));
  const expanded = { state: 'expanded', width: 'var(--sidebar-width)' };
  const folded = { state: 'collapsed', width: 'var(--sidebar-width-icon)' };

  const expectInWindowCorner = async (notice: Locator, at: typeof expanded) => {
    await expect.element(notice).toBeVisible();
    await expect.element(sidebar).toHaveAttribute('data-state', at.state);
    const width = widthInShell(sidebar.element(), at.width);
    await expect.poll(() => sidebar.element().getBoundingClientRect().width).toBeCloseTo(width);
    const sidebarBox = sidebar.element().getBoundingClientRect();
    const editor = document.querySelector('[data-slot="pane-card"][data-pane="editor"]');
    expect(editor?.getBoundingClientRect().left).toBe(sidebarBox.right);
    const card = notice.element().getBoundingClientRect();
    expect(card.left, `left inset, ${at.state}`).toBeCloseTo(cornerInset);
    expect(innerHeight - card.bottom, `bottom inset, ${at.state}`).toBeCloseTo(cornerInset);
    expect(card.width, `width, ${at.state}`).toBeCloseTo(cardWidth);
    const onCard = document.elementFromPoint(card.left + cornerInset, card.top + card.height / 2);
    expect(notice.element().contains(onCard), `the card draws over the sidebar, ${at.state}`).toBe(
      true,
    );
  };

  const feedback = stack.getByRole('region', { name: 'Share feedback', exact: true });
  await expectInWindowCorner(feedback, folded);
  await toggle.click();
  await expectInWindowCorner(feedback, expanded);
  await feedback.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(feedback).not.toBeInTheDocument();
});

function widthInShell(inside: Element, width: string): number {
  const wrapper = inside.closest('[data-slot="shell-sidebar-wrapper"]');
  if (wrapper === null) throw new Error('the sidebar is outside the shell wrapper');
  const probe = document.createElement('span');
  probe.style.position = 'absolute';
  probe.style.width = width;
  wrapper.append(probe);
  const resolved = probe.getBoundingClientRect().width;
  probe.remove();
  expect(resolved, width).toBeGreaterThan(0);
  return resolved;
}
