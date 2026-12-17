import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { RecentItemContextMenu, RecentRemoveButton } from './recent-remove-controls';

describe('RecentRemoveButton', () => {
  test('clicking the × removes exactly that path', async () => {
    const onRemoveRecent = vi.fn();
    renderWithI18n(
      <div className="group/recent relative flex items-center">
        <span>One</span>
        <RecentRemoveButton
          path="/projects/one"
          name="One"
          onRemoveRecent={onRemoveRecent}
          testIdPrefix="project-switcher-recent"
        />
      </div>,
    );
    const button = page.getByTestId('project-switcher-recent-remove-/projects/one');
    await expect.element(button).toHaveAttribute('tabindex', '-1');
    await expect.element(button).toHaveAttribute('aria-label', 'Remove One from recent brains');
    await expect.element(button).toHaveStyle({ opacity: '0' });
    await page.getByText('One', { exact: true }).hover();
    await expect.element(button).toHaveStyle({ opacity: '1' });
    const { width, height } = button.element().getBoundingClientRect();
    await button.click({ position: { x: width / 2, y: (height * 3) / 4 } });
    expect(onRemoveRecent).toHaveBeenCalledExactlyOnceWith('/projects/one');
  });
});

describe('RecentItemContextMenu', () => {
  test('right-click surfaces a Remove item that removes that path', async () => {
    const onRemoveRecent = vi.fn();
    renderWithI18n(
      <RecentItemContextMenu
        path="/projects/two"
        onRemoveRecent={onRemoveRecent}
        testIdPrefix="command-palette-recent"
      >
        <div>Two</div>
      </RecentItemContextMenu>,
    );
    const row = page.getByText('Two', { exact: true });
    const menu = page.getByRole('menu');
    const remove = menu.getByRole('menuitem', { name: 'Remove from recent brains' });
    await expect.element(row).toBeVisible();
    await expect.element(remove).not.toBeInTheDocument();

    await row.click({ button: 'right' });
    await remove.click();
    expect(onRemoveRecent).toHaveBeenCalledExactlyOnceWith('/projects/two');
  });
});
