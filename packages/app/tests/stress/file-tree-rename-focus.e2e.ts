import { randomUUID } from 'node:crypto';
import { expect, test } from './_helpers';

test('new files receive editor focus after committing their inline names', async ({
  page,
  api,
}) => {
  const prefix = `rename-focus-${randomUUID()}`;
  await api.seedDocs([{ name: `${prefix}-start`, markdown: '# Start\n' }]);
  await page.goto(`/#/${prefix}-start.md`);
  const sidebar = page.locator('[data-slot="sidebar-container"]');
  await expect(sidebar.getByRole('treeitem').first()).toBeVisible();

  for (const suffix of ['first', 'second']) {
    const documentPath = `${prefix}-${suffix}`;
    await page.getByRole('button', { name: 'New file', exact: true }).click();
    const nameInput = page.getByRole('textbox', { name: /rename Untitled/i });
    await expect(nameInput).toBeVisible();
    await nameInput.fill(documentPath);
    await nameInput.press('Enter');

    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md$`));
    const editor = page.locator(
      `[data-ok-activity-host="${documentPath}.md"] .ProseMirror[contenteditable="true"]`,
    );
    await expect(editor).toBeVisible();
    await expect(editor).toBeFocused();
    const body = `Text entered after naming the ${suffix} page`;
    await page.keyboard.type(body);
    await expect(editor).toContainText(body);
  }
});
