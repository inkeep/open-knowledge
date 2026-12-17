import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, readFolderPaths, test } from './_helpers';

function sidebarOf(page: Page) {
  return page.locator('[data-slot="sidebar-container"]');
}

function fileRow(page: Page, documentPath: string) {
  return sidebarOf(page).getByRole('treeitem', { name: `${documentPath}.md`, exact: true });
}

function searchBox(page: Page) {
  return sidebarOf(page).getByRole('textbox', { name: 'Search files' });
}

function editorWith(page: Page, text: string) {
  return page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: text });
}

async function seedPair(api: {
  seedDocs: (docs: { name: string; markdown: string }[]) => Promise<void>;
}) {
  const suffix = randomUUID().slice(0, 8);
  const wanted = { name: `needle-${suffix}`, body: `Needle body ${suffix}.` };
  const other = { name: `haystack-${suffix}`, body: `Haystack body ${suffix}.` };
  await api.seedDocs(
    [wanted, other].map((doc) => ({ name: doc.name, markdown: `# ${doc.name}\n\n${doc.body}` })),
  );
  return { wanted, other };
}

test('Search files narrows the file tree as you type, and Enter opens the match and brings every file back', async ({
  page,
  api,
}) => {
  const { wanted, other } = await seedPair(api);
  await page.goto('/');
  await expect(fileRow(page, other.name)).toBeVisible();
  await expect(searchBox(page)).toBeHidden();

  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await expect(searchBox(page)).toBeFocused();
  await page.keyboard.type(wanted.name);

  await expect(fileRow(page, wanted.name)).toBeVisible();
  await expect(fileRow(page, other.name)).toHaveCount(0);

  await page.keyboard.press('Enter');

  await expect(editorWith(page, wanted.body)).toBeVisible();
  await expect(searchBox(page)).toBeHidden();
  await expect(fileRow(page, other.name)).toBeVisible();
});

test('typing a letter on a file row starts a file search with that letter', async ({
  page,
  api,
}) => {
  const { wanted, other } = await seedPair(api);
  await page.goto('/');
  await fileRow(page, other.name).click();
  await expect(editorWith(page, other.body)).toBeVisible();

  await fileRow(page, other.name).focus();
  await page.keyboard.type(wanted.name);

  await expect(searchBox(page)).toHaveValue(wanted.name);
  await expect(fileRow(page, wanted.name)).toBeVisible();
  await expect(fileRow(page, other.name)).toHaveCount(0);
});

test('Delete in the file search box edits the typed text and deletes no file', async ({
  page,
  api,
}) => {
  const { wanted, other } = await seedPair(api);
  await page.goto('/');
  await fileRow(page, other.name).click();
  await expect(editorWith(page, other.body)).toBeVisible();

  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await page.keyboard.type(`x${wanted.name}`);
  await page.keyboard.press('Home');
  await page.keyboard.press('Delete');

  await expect(searchBox(page)).toHaveValue(wanted.name);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(fileRow(page, other.name)).toBeVisible();
  await expect(fileRow(page, wanted.name)).toBeVisible();

  await fileRow(page, wanted.name).click();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('alertdialog')).toBeVisible();
});

test('Search files finds a file in a folder that was never opened', async ({ page, api }) => {
  const suffix = randomUUID().slice(0, 8);
  const folder = `vault-${suffix}`;
  const hidden = { name: `buried-${suffix}`, body: `Buried body ${suffix}.` };
  await api.seedDocs([
    { name: `${folder}/${hidden.name}`, markdown: `# ${hidden.name}\n\n${hidden.body}` },
  ]);
  await page.goto('/');
  await expect(sidebarOf(page).getByRole('treeitem', { name: folder, exact: true })).toBeVisible();
  await expect(fileRow(page, hidden.name)).toHaveCount(0);

  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await page.keyboard.type(hidden.name);

  await expect(fileRow(page, hidden.name)).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(editorWith(page, hidden.body)).toBeVisible();
});

test('Search files says when no file matches', async ({ page, api }) => {
  const { other } = await seedPair(api);
  await page.goto('/');
  await expect(fileRow(page, other.name)).toBeVisible();

  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await page.keyboard.type(`no-such-file-${randomUUID()}`);

  await expect(
    sidebarOf(page).getByRole('status').filter({ hasText: 'No files match' }),
  ).toBeVisible();
  await expect(fileRow(page, other.name)).toBeHidden();
});

test('Search files says that results can be incomplete when a folder cannot be read', async ({
  page,
  api,
  workerServer,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const folder = `sealed-${suffix}`;
  const hidden = `buried-${suffix}`;
  await api.seedDocs([{ name: `${folder}/${hidden}`, markdown: `# ${hidden}` }]);
  await page.goto('/');
  await expect(sidebarOf(page).getByRole('treeitem', { name: folder, exact: true })).toBeVisible();
  const folderPath = await readFolderPaths(workerServer.baseURL);
  await page.route(
    (url) => url.pathname.endsWith('/files') && folderPath(url) === folder,
    (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
  );

  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await page.keyboard.type(hidden);

  const status = sidebarOf(page).getByRole('status');
  await expect(status.filter({ hasText: 'results can be incomplete' })).toBeVisible();
  await expect(status.filter({ hasText: 'No files match' })).toHaveCount(0);
});

test('a file search with no match shows "No files match" below the search box, with no row and no row menu button', async ({
  page,
  api,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const folder = `secret-${suffix}`;
  const inner = `inner-${suffix}`;
  await api.seedDocs([
    { name: `${folder}/${inner}`, markdown: `# inner\n\nInner body ${suffix}.` },
    { name: `other-${suffix}`, markdown: '# other' },
  ]);
  await page.goto('/');
  await sidebarOf(page).getByRole('treeitem', { name: folder, exact: true }).click();
  await fileRow(page, inner).click();
  await expect(editorWith(page, `Inner body ${suffix}.`)).toBeVisible();

  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await page.keyboard.type(`nomatch-${suffix}`);

  const status = sidebarOf(page).getByRole('status').filter({ hasText: 'No files match' });
  await expect(status).toBeVisible();
  await expect(sidebarOf(page).getByRole('treeitem')).toHaveCount(0);
  await expect(sidebarOf(page).locator('[data-type="context-menu-anchor"]')).toBeHidden();
  const boxBottom = await searchBox(page).evaluate((box) => box.getBoundingClientRect().bottom);
  const statusTop = await status.evaluate((line) => line.getBoundingClientRect().top);
  expect(statusTop).toBeGreaterThanOrEqual(boxBottom);
  expect(statusTop - boxBottom).toBeLessThan(24);

  await page.keyboard.press('Escape');
  await expect(fileRow(page, inner)).toBeVisible();
  await expect(status).toHaveCount(0);
});
