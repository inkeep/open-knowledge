import { randomUUID } from 'node:crypto';
import { expect, isBrainMutationResponse, test } from './_helpers';

for (const entry of ['folder-row', 'project-root', 'toolbar-root', 'toolbar-folder']) {
  for (const kind of ['file', 'folder']) {
    test(`${entry} New ${kind} keeps the typed name focused through a folder update`, async ({
      page,
      api,
    }) => {
      const id = randomUUID();
      const seed = `create-focus-${id}`;
      const folder = `${seed}-folder`;
      const parent = entry === 'folder-row' || entry === 'toolbar-folder' ? `${folder}/` : '';
      const draft = `named-${kind}-${id}`;
      const arrival = `aaa-arrival-${id}`;
      await api.seedDocs([
        { name: seed, markdown: '# Start\n' },
        { name: `${folder}/nested`, markdown: '# Nested\n' },
      ]);
      await page.goto(`/#/${seed}.md`);
      const sidebar = page.locator('[data-slot="sidebar-container"]');
      const folderRow = sidebar.getByRole('treeitem', { name: folder, exact: true });
      await expect(folderRow).toBeVisible();
      if (entry === 'folder-row') {
        await folderRow.click({ button: 'right' });
        await page
          .getByRole('menuitem', { name: kind === 'file' ? 'New file' : 'New folder', exact: true })
          .click();
      } else if (entry === 'project-root') {
        await page.locator('[data-sidebar-root-context]').click({ button: 'right' });
        await page.getByTestId(`empty-space-menu-new-${kind}`).click();
      } else {
        if (entry === 'toolbar-folder') {
          await folderRow.click();
          await expect(page).toHaveURL(new RegExp(`#/${folder}/$`));
          await expect(
            sidebar.getByRole('treeitem', { name: 'nested.md', exact: true }),
          ).toBeVisible();
        }
        await page
          .getByRole('button', { name: kind === 'file' ? 'New file' : 'New folder', exact: true })
          .click();
      }
      const input = page.getByRole('textbox', {
        name: kind === 'file' ? /rename Untitled\.md/i : /rename New Folder/i,
      });
      await expect(input).toBeVisible();
      await expect(input).toBeFocused();
      await page.keyboard.type(draft);
      await expect(input).toHaveValue(kind === 'file' ? `${draft}.md` : draft);

      await api.createPage(`${parent}${arrival}/child.md`);
      await expect(sidebar.getByRole('treeitem', { name: arrival, exact: true })).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(kind === 'file' ? `${draft}.md` : draft);
      await page.keyboard.type('-kept');
      const name = `${draft}-kept`;
      await expect(input).toHaveValue(kind === 'file' ? `${name}.md` : name);
      await page.keyboard.press('Enter');
      await expect(input).toHaveCount(0);
      await expect(
        sidebar.getByRole('treeitem', { name: kind === 'file' ? `${name}.md` : name, exact: true }),
      ).toBeVisible();
      await expect(page).toHaveURL(
        new RegExp(`#/${parent}${name}${kind === 'folder' ? '/' : '\\.md'}$`),
      );
      if (kind === 'file') {
        const editor = page.locator(
          `[data-ok-activity-host="${parent}${name}.md"] .ProseMirror[contenteditable="true"]`,
        );
        await expect(editor).toBeVisible();
        await expect(editor).toBeFocused();
        await page.keyboard.type('Text entered after naming');
        await expect(editor).toContainText('Text entered after naming');
      }
    });
  }
}

for (const kind of ['file', 'folder']) {
  test(`New ${kind} commits the typed name when clicking away`, async ({ page, api }) => {
    const id = randomUUID();
    const seed = `blur-focus-${id}`;
    const name = `named-${kind}-${id}`;
    await api.seedDocs([{ name: seed, markdown: '# Start\n' }]);
    await page.goto(`/#/${seed}.md`);
    const sidebar = page.locator('[data-slot="sidebar-container"]');
    const seedRow = sidebar.getByRole('treeitem', { name: `${seed}.md`, exact: true });
    await expect(seedRow).toBeVisible();
    await page
      .getByRole('button', { name: kind === 'file' ? 'New file' : 'New folder', exact: true })
      .click();
    const input = page.getByRole('textbox', {
      name: kind === 'file' ? /rename Untitled\.md/i : /rename New Folder/i,
    });
    await expect(input).toBeFocused();
    await page.keyboard.type(name);
    await expect(input).toHaveValue(kind === 'file' ? `${name}.md` : name);
    const created = page.waitForResponse(
      isBrainMutationResponse(kind === 'file' ? 'create-page' : 'create-folder'),
    );
    await seedRow.click();
    expect((await created).ok()).toBe(true);
    await expect(input).toHaveCount(0);
    await expect(
      sidebar.getByRole('treeitem', { name: kind === 'file' ? `${name}.md` : name, exact: true }),
    ).toBeVisible();
  });
}
