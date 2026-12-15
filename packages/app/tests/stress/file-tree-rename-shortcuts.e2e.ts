import { expect, test } from './_helpers';

const TARGET = 'rename-shortcut-target';
const SIBLING = 'rename-shortcut-sibling';

test('select all in the sidebar rename input selects the name, not every sidebar item', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    { name: TARGET, markdown: '# Target\n' },
    { name: SIBLING, markdown: '# Sibling\n' },
  ]);
  await page.goto('/');

  const sidebar = page.locator('[data-slot="sidebar-container"]');
  const target = sidebar.getByRole('treeitem', { name: `${TARGET}.md`, exact: true });
  const sibling = sidebar.getByRole('treeitem', { name: `${SIBLING}.md`, exact: true });
  await expect(target).toBeVisible({ timeout: 20_000 });
  await expect(sibling).toBeVisible();
  await expect(sibling).not.toHaveAttribute('aria-selected', 'true');

  await target.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /rename/i }).click();
  const renameInput = page.getByRole('textbox', { name: `Rename ${TARGET}.md`, exact: true });
  await expect(renameInput).toBeFocused();
  await expect(renameInput).toHaveValue(`${TARGET}.md`);

  await page.keyboard.press('End');
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('fresh-name.md');

  await expect(renameInput).toHaveValue('fresh-name.md');
  await expect(sibling).not.toHaveAttribute('aria-selected', 'true');
});
