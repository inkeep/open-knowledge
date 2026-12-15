import type { Page, Request } from '@playwright/test';
import { type ApiHelpers, expect, readFolderPaths, routeBrainMutation, test } from './_helpers';

test.use({ locale: 'en-US' });

const sidebarOf = (page: Page) => page.locator('[data-slot="sidebar-container"]');

async function trashEntries(baseURL: string): Promise<readonly { id: string; path: string }[]> {
  const response = await fetch(`${baseURL}/v1/brains/local/trash?limit=100`, {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { items: { id: string; path: string }[] }).items;
}

async function openNestedPageFromWikiLink(page: Page, api: ApiHelpers) {
  await api.seedDocs([
    { name: 'Overview', markdown: '# Overview\n\n[[Atlas/Page-000]]\n' },
    { name: 'Atlas/Page-000', markdown: '# Nested page\n' },
    { name: 'Reference', markdown: '# Reference\n' },
  ]);
  await page.goto('/#/Overview.md');
  const sidebar = sidebarOf(page);
  const folder = sidebar.getByRole('treeitem', { name: 'Atlas', exact: true });
  const nestedPage = sidebar.getByRole('treeitem', { name: 'Page-000.md', exact: true });
  const nestedHeading = page.getByRole('heading', { name: 'Nested page', exact: true });

  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Wiki link: Atlas/Page-000', exact: true }).click();
  await expect(nestedHeading).toBeVisible();
  await expect(nestedPage).toHaveAttribute('aria-selected', 'true');
  await expect(sidebar.getByRole('treeitem', { selected: true })).toHaveCount(1);
  return {
    sidebar,
    folder,
    nestedPage,
    nestedHeading,
    overview: sidebar.getByRole('treeitem', { name: 'Overview.md', exact: true }),
    reference: sidebar.getByRole('treeitem', { name: 'Reference.md', exact: true }),
  };
}

async function hideOpenPageInCollapsedFolder(page: Page, api: ApiHelpers) {
  const rows = await openNestedPageFromWikiLink(page, api);
  await rows.folder.locator('[data-item-section="icon"]').click();
  await expect(rows.folder).toHaveAttribute('aria-expanded', 'false');
  await expect(rows.nestedPage).toHaveCount(0);
  await expect(rows.nestedHeading).toBeVisible();
  return rows;
}

async function trashConfirmationTitle(page: Page) {
  await page.keyboard.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const title = await dialog.getByRole('heading').innerText();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  return title;
}

test('Delete distinguishes an automatic Files highlight from a deliberate selection', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([
    { name: 'first-folder/child', markdown: '# Child\n' },
    { name: 'guide', markdown: '# Guide\n\n[[pending/restored]]\n' },
    { name: 'pending/restored', markdown: '# Restored document\n' },
  ]);

  const listing = Promise.withResolvers<void>();
  const folderPath = await readFolderPaths(workerServer.baseURL);
  let listingRequested = false;
  await page.route(
    (url) => /^\/v1\/brains\/[^/]+\/files$/.test(url.pathname) && folderPath(url) === 'pending',
    async (route, request) => {
      if (request.method() === 'GET') {
        listingRequested = true;
        await listing.promise;
      }
      await route.continue();
    },
  );

  try {
    await page.goto('/#/guide.md');
    const sidebar = page.locator('[data-slot="sidebar-container"]');
    const folder = sidebar.getByRole('treeitem', { name: /^first-folder\/?$/ });
    const restored = sidebar.getByRole('treeitem', { name: 'restored.md', exact: true });
    const guide = sidebar.getByRole('treeitem', { name: 'guide.md', exact: true });
    const selected = sidebar.getByRole('treeitem', { selected: true });

    await expect(folder).toBeVisible();
    await page.getByRole('button', { name: 'Wiki link: pending/restored', exact: true }).click();
    await expect(
      page.getByRole('heading', { name: 'Restored document', exact: true }),
    ).toBeVisible();
    await expect.poll(() => listingRequested).toBe(true);
    await expect(restored).toHaveCount(0);
    await folder.focus();
    await page.keyboard.press('Home');
    await expect(folder).toBeFocused();
    await expect(selected).toHaveCount(0);
    const beforeArrival = await trashConfirmationTitle(page);

    await expect(folder).toBeFocused();
    listing.resolve();
    await expect(restored).toHaveAttribute('aria-selected', 'true');
    await expect(selected).toHaveCount(1);
    await expect(folder).toBeFocused();
    const automaticHighlight = await trashConfirmationTitle(page);

    await restored.click();
    await folder.focus();
    await expect(restored).toHaveAttribute('aria-selected', 'true');
    await expect(selected).toHaveCount(1);
    await expect(folder).toBeFocused();
    const deliberateSelection = await trashConfirmationTitle(page);

    await folder.click({ modifiers: ['ControlOrMeta'] });
    await expect(folder).toHaveAttribute('aria-selected', 'true');
    await expect(restored).toHaveAttribute('aria-selected', 'true');
    await expect(selected).toHaveCount(2);
    await guide.focus();
    await expect(guide).toBeFocused();
    const multipleSelection = await trashConfirmationTitle(page);

    expect({ beforeArrival, automaticHighlight, deliberateSelection, multipleSelection }).toEqual({
      beforeArrival: 'Move first-folder/ to the Trash',
      automaticHighlight: 'Move first-folder/ to the Trash',
      deliberateSelection: 'Move restored.md to the Trash',
      multipleSelection: 'Move selected items to the Trash',
    });
  } finally {
    listing.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('Delete honors the highlighted file chosen with Enter in Files search', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    { name: 'needle', markdown: '# Needle document\n' },
    { name: 'neighbor', markdown: '# Neighbor document\n' },
  ]);
  await page.goto('/#/needle.md');

  const sidebar = page.locator('[data-slot="sidebar-container"]');
  const chosen = sidebar.getByRole('treeitem', { name: 'needle.md', exact: true });
  const neighbor = sidebar.getByRole('treeitem', { name: 'neighbor.md', exact: true });
  const search = sidebar.getByRole('textbox', { name: 'Search files' });

  await expect(page.getByRole('heading', { name: 'Needle document', exact: true })).toBeVisible();
  await expect(chosen).toHaveAttribute('aria-selected', 'true');
  await expect(neighbor).toBeVisible();
  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await expect(search).toBeFocused();
  await page.keyboard.type('needle');
  await expect(search).toHaveValue('needle');
  await expect(neighbor).toHaveCount(0);
  await expect(chosen).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(search).toBeHidden();
  await expect(neighbor).toBeVisible();

  await neighbor.focus();
  await expect(neighbor).toBeFocused();
  await expect(chosen).toHaveAttribute('aria-selected', 'true');
  await expect(sidebar.getByRole('treeitem', { selected: true })).toHaveCount(1);
  expect(await trashConfirmationTitle(page)).toBe('Move needle.md to the Trash');
});

test('Delete keeps an automatic Files highlight after an IME-confirming Enter in search', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    { name: 'needle', markdown: '# Needle document\n' },
    { name: 'neighbor', markdown: '# Neighbor document\n' },
  ]);
  await page.goto('/#/needle.md');

  const sidebar = page.locator('[data-slot="sidebar-container"]');
  const highlighted = sidebar.getByRole('treeitem', { name: 'needle.md', exact: true });
  const neighbor = sidebar.getByRole('treeitem', { name: 'neighbor.md', exact: true });
  const search = sidebar.getByRole('textbox', { name: 'Search files' });

  await expect(page.getByRole('heading', { name: 'Needle document', exact: true })).toBeVisible();
  await expect(highlighted).toHaveAttribute('aria-selected', 'true');
  await expect(neighbor).toBeVisible();
  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await expect(search).toBeFocused();
  await page.keyboard.type('needle');
  await expect(search).toHaveValue('needle');
  await expect(neighbor).toHaveCount(0);
  await search.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await expect(search).toBeHidden();
  await expect(neighbor).toBeVisible();

  await neighbor.focus();
  await expect(neighbor).toBeFocused();
  await expect(highlighted).toHaveAttribute('aria-selected', 'true');
  await expect(sidebar.getByRole('treeitem', { selected: true })).toHaveCount(1);
  expect(await trashConfirmationTitle(page)).toBe('Move neighbor.md to the Trash');
});

test('Delete keeps an automatic Files highlight while the open document is renamed from its tab', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    { name: 'needle', markdown: '# Needle document\n' },
    { name: 'neighbor', markdown: '# Neighbor document\n' },
  ]);

  const move = Promise.withResolvers<void>();
  const held: { request?: Request } = {};
  await routeBrainMutation(page, 'rename-path', async (route) => {
    held.request = route.request();
    await move.promise;
    await route.continue();
  });

  let completed = false;
  try {
    await page.goto('/#/needle.md');
    const sidebar = page.locator('[data-slot="sidebar-container"]');
    const renamed = sidebar.getByRole('treeitem', { name: 'renamed-needle.md', exact: true });
    const neighbor = sidebar.getByRole('treeitem', { name: 'neighbor.md', exact: true });

    await expect(page.getByRole('heading', { name: 'Needle document', exact: true })).toBeVisible();
    await expect(sidebar.getByRole('treeitem', { name: 'needle.md', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page
      .locator('[data-editor-pane-focused] [data-editor-tab-sortable]')
      .click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Rename/ }).click();
    const name = page.getByRole('dialog').getByRole('textbox', { name: 'Name', exact: true });
    await expect(name).toBeFocused();
    await name.fill('renamed-needle.md');
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect.poll(() => held.request !== undefined).toBe(true);
    await expect(renamed).toHaveAttribute('aria-selected', 'true');
    await expect(sidebar.getByRole('treeitem', { name: 'needle.md', exact: true })).toHaveCount(0);
    await expect(sidebar.locator('file-tree-container')).toHaveAttribute('data-state', 'busy');

    await neighbor.focus();
    await expect(neighbor).toBeFocused();
    await expect(renamed).toHaveAttribute('aria-selected', 'true');
    await expect(sidebar.getByRole('treeitem', { selected: true })).toHaveCount(1);
    expect(await trashConfirmationTitle(page)).toBe('Move neighbor.md to the Trash');
    completed = true;
  } finally {
    const moved =
      held.request === undefined
        ? undefined
        : page.waitForResponse((response) => response.request() === held.request);
    move.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    if (completed) await moved;
    else await moved?.catch(() => undefined);
  }
});

test('Ctrl-click leaves an open page hidden by a collapsed folder out of what Delete trashes', async ({
  page,
  api,
  workerServer,
}) => {
  const { sidebar, folder, nestedPage, overview } = await hideOpenPageInCollapsedFolder(page, api);

  await overview.click({ modifiers: ['ControlOrMeta'] });
  await expect(overview).toHaveAttribute('aria-selected', 'true');
  await expect(sidebar.getByRole('treeitem', { selected: true })).toHaveCount(1);
  await expect(overview).toBeFocused();

  const before = new Set((await trashEntries(workerServer.baseURL)).map((entry) => entry.id));
  await page.keyboard.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const title = await dialog.getByRole('heading').innerText();
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(
    page
      .locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')
      .filter({ hasText: /^Moved .+ to the Trash/ }),
  ).toBeVisible();
  await expect(overview).toHaveCount(0);
  const trashed = (await trashEntries(workerServer.baseURL))
    .filter((entry) => !before.has(entry.id))
    .map((entry) => entry.path)
    .sort();

  expect({ title, trashed }).toEqual({
    title: 'Move Overview.md to the Trash',
    trashed: ['Overview.md'],
  });
  await folder.locator('[data-item-section="icon"]').click();
  await expect(folder).toHaveAttribute('aria-expanded', 'true');
  await expect(nestedPage).toBeVisible();
});

test('Shift+ArrowDown leaves an open page hidden by a collapsed folder out of what Delete targets', async ({
  page,
  api,
}) => {
  const { sidebar, overview, reference } = await hideOpenPageInCollapsedFolder(page, api);

  await overview.focus();
  await expect(overview).toBeFocused();
  await page.keyboard.press('Shift+ArrowDown');
  await expect(reference).toBeFocused();
  await expect(reference).toHaveAttribute('aria-selected', 'true');
  await expect(sidebar.getByRole('treeitem', { selected: true })).toHaveCount(1);

  expect(await trashConfirmationTitle(page)).toBe('Move Reference.md to the Trash');
});

test('Ctrl-click adds to a visible automatic Files highlight', async ({ page, api }) => {
  const { sidebar, nestedPage, reference } = await openNestedPageFromWikiLink(page, api);

  await reference.click({ modifiers: ['ControlOrMeta'] });
  await expect(reference).toHaveAttribute('aria-selected', 'true');
  await expect(nestedPage).toHaveAttribute('aria-selected', 'true');
  await expect(sidebar.getByRole('treeitem', { selected: true })).toHaveCount(2);

  expect(await trashConfirmationTitle(page)).toBe('Move selected items to the Trash');
});
