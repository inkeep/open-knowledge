import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, opendirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CreatePageRequestSchema, DocumentContentSchema } from '@inkeep/openknowledge-core';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import type { Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  type ApiHelpers,
  type CreatePageObservation,
  clickEmptyTreeArea,
  createFileViaSidebar,
  createFolderViaSidebar,
  type DiagnosticBody,
  deleteBrainPath,
  documentContentUrl,
  expect,
  expectActiveEditorTab,
  isBrainMutationResponse,
  readDiagnosticBody,
  readServerLogSlice,
  routeBrainMutation,
  runsOnConvergedHost,
  test,
} from './_helpers';

type DeleteKind = 'file' | 'folder';

const INJECTED_DELETE_FAILURE = 'Injected delete failure';

function injectedDeleteFailure() {
  if (runsOnConvergedHost()) {
    const { status, headers, body } = publicApiErrorEnvelope(
      'INTERNAL_SERVER_ERROR',
      INJECTED_DELETE_FAILURE,
    );
    return { status, headers, body };
  }
  return {
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ ok: false, error: INJECTED_DELETE_FAILURE }),
  };
}

function deleteFailureToast(): string {
  return runsOnConvergedHost() ? INJECTED_DELETE_FAILURE : 'Failed to delete path';
}

async function deletePathIfExists(baseURL: string, kind: DeleteKind, path: string): Promise<void> {
  await deleteBrainPath(baseURL, kind, path);
}

async function createFolder(baseURL: string, path: string): Promise<void> {
  const res = await fetch(`${baseURL}/v1/brains/local/folders`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });

  if (res.ok || res.status === 409) return;
  throw new Error(`create-folder failed for ${path}: ${res.status} ${await res.text()}`);
}

async function clearVisibleContentEntries(baseURL: string, contentDir: string): Promise<void> {
  for (const entry of readdirSync(contentDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      await deletePathIfExists(baseURL, 'folder', entry.name);
      continue;
    }
    if (/\.(md|mdx)$/i.test(entry.name)) {
      await deletePathIfExists(baseURL, 'file', entry.name);
      continue;
    }
    rmSync(join(contentDir, entry.name), { recursive: true, force: true });
  }
  for (const name of readdirSync(contentDir)) {
    if (!name.startsWith('.')) rmSync(join(contentDir, name), { recursive: true, force: true });
  }
  await expect.poll(() => visibleRootEntries(baseURL), { timeout: 10_000 }).toEqual([]);
}

async function visibleRootEntries(baseURL: string): Promise<string[]> {
  const res = await fetch(`${baseURL}/v1/brains/local/files`, {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  if (!res.ok) throw new Error(`files listing failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { items: Array<{ path: string }> };
  return body.items.map((item) => item.path).filter((name) => !name.startsWith('.'));
}

async function restoreRequiredFixtureEntries(baseURL: string, api: ApiHelpers): Promise<void> {
  await createFolder(baseURL, 'sidebar-folder');
  await api.createPage('test-doc.md');
  await api.createPage('sidebar-folder/nested-doc.md');
}

async function expectDocumentLoads(baseURL: string, path: string): Promise<void> {
  const res = await fetch(documentContentUrl(path, baseURL), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  expect(res.status).toBe(200);
  expect(DocumentContentSchema.parse(await res.json()).document.path).toBe(path);
}

function sidebarTreeItem(page: Page, name: string) {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name, exact: true });
}

function sidebarItemByPath(page: Page, path: string) {
  const escapedPath = path.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return page
    .locator('[data-slot="sidebar-container"]')
    .locator(`[data-item-path="${escapedPath}"]`)
    .first();
}

async function visibleSidebarItemByPath(page: Page, path: string) {
  const item = sidebarItemByPath(page, path);
  await expect(item).toBeVisible({ timeout: 10_000 });
  return item;
}

function editorTabButton(page: Page, name: string) {
  return page.getByRole('main').getByRole('button', { name, exact: true });
}

async function selectAllSidebarItems(page: Page, focusItemName: string) {
  const focusTarget = sidebarTreeItem(page, focusItemName);
  await focusTarget.focus();
  await expect(focusTarget).toBeFocused();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
}

function defaultName(base: string, index: number) {
  return index === 0 ? base : `${base} ${index + 1}`;
}

async function commitDefaultFileCreate(page: Page, documentPath: string): Promise<void> {
  await page.getByRole('button', { name: 'New file', exact: true }).click();
  const input = page.getByRole('textbox', {
    name: new RegExp(`rename ${documentPath}\\.md`, 'i'),
  });
  const row = sidebarTreeItem(page, `${documentPath}.md`);

  await expect
    .poll(async () => {
      if (await input.isVisible().catch(() => false)) return 'input';
      if ((await row.count()) > 0) return 'row';
      return 'pending';
    })
    .not.toBe('pending');

  if (await input.isVisible().catch(() => false)) {
    await input.press('Enter');
  }
  await expect(row).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: `${documentPath}.md`, exact: true })).toBeVisible({
    timeout: 10_000,
  });
}

async function commitDefaultFolderCreate(page: Page, folderName: string): Promise<void> {
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  const input = page.getByRole('textbox', { name: new RegExp(`rename ${folderName}`, 'i') });
  const row = sidebarTreeItem(page, folderName);

  await expect
    .poll(async () => {
      if (await input.isVisible().catch(() => false)) return 'input';
      if ((await row.count()) > 0) return 'row';
      return 'pending';
    })
    .not.toBe('pending');

  if (await input.isVisible().catch(() => false)) {
    await input.press('Enter');
  }
  await expect(row).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: `${folderName}/`, exact: true })).toBeVisible({
    timeout: 10_000,
  });
}

async function gotoRootAndAwaitSidebar(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForLoadState('domcontentloaded');
  await expect(
    page.locator('[data-slot="sidebar-container"]').getByRole('treeitem').first(),
  ).toBeVisible({ timeout: 15_000 });
}

for (const kind of ['file', 'folder'] as const) {
  test(`malformed ${kind} success adds no guessed sidebar entry`, async ({ page, api }) => {
    const seed = `creation-response-${randomUUID()}`;
    await api.createPage(`${seed}.md`);
    await page.goto(`/#/${seed}.md`);
    const sidebar = page.locator('[data-slot="sidebar-container"]');
    await expect(sidebar.getByRole('treeitem').first()).toBeVisible();
    const initialUrl = page.url();
    let creations = 0;
    let createdPath = '';
    await routeBrainMutation(
      page,
      kind === 'file' ? 'create-page' : 'create-folder',
      async (route) => {
        creations++;
        createdPath = CreatePageRequestSchema.parse(route.request().postDataJSON()).path;
        await route.fulfill({ status: 200, json: {} });
      },
    );

    await page
      .getByRole('button', { name: kind === 'file' ? 'New file' : 'New folder', exact: true })
      .click();
    const nameField = page.getByRole('textbox', {
      name: kind === 'file' ? /rename Untitled\.md/i : /rename New Folder/i,
    });
    await expect(nameField).toBeVisible();
    expect(creations).toBe(0);
    await nameField.press('Enter');

    const warning = page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"]', {
      hasText: `Your ${kind === 'file' ? 'page' : 'folder'} may already be created. Check Files before trying again.`,
    });
    await expect(warning).toBeVisible();
    await expect(warning.getByRole('button', { name: 'Close toast' })).toBeVisible();
    await expect(
      sidebarItemByPath(page, kind === 'folder' ? `${createdPath}/` : createdPath),
    ).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: /rename/i })).toHaveCount(0);
    expect(page.url()).toBe(initialUrl);
    expect(creations).toBe(1);
    await warning.getByRole('button', { name: 'Close toast' }).click();
    await expect(warning).toHaveCount(0);
  });
}

test('uncertain shortcut creation keeps the new page open and sends the create again without a warning', async ({
  page,
  api,
  workerServer,
}) => {
  const seed = `creation-shortcut-${randomUUID()}`;
  await api.createPage(`${seed}.md`);
  let creations = 0;
  let answered = 0;
  page.on('response', (response) => {
    if (isBrainMutationResponse('create-page')(response)) answered++;
  });
  await routeBrainMutation(page, 'create-page', (route) => {
    creations++;
    return creations === 1 ? route.fulfill({ status: 200, json: {} }) : route.fallback();
  });
  await page.goto(`/#/${seed}.md`);
  await page.getByRole('button', { name: 'New file', exact: true }).focus();
  await page.keyboard.press('ControlOrMeta+n');

  await expect(page).toHaveURL(/#\/untitled(-\d+)?\.md$/);
  const created = decodeURIComponent(new URL(page.url()).hash.slice(2));
  await withCleanup(async () => {
    await expect.poll(() => answered, { timeout: 15_000 }).toBe(2);
    expect(creations).toBe(2);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(
      page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"]', {
        hasText: 'Your page may already be created',
      }),
    ).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`#/${created}$`));
  }, [() => deleteBrainPath(workerServer.baseURL, 'file', created)]);
});

test('uncertain folder creation refreshes the server listing without retrying', async ({
  page,
  api,
}) => {
  const seed = `creation-refresh-${randomUUID()}`;
  const serverFolder = `confirmed-folder-${randomUUID()}`;
  await api.createPage(`${seed}.md`);
  await page.goto(`/#/${seed}.md`);
  const sidebar = page.locator('[data-slot="sidebar-container"]');
  await expect(sidebar.getByRole('treeitem').first()).toBeVisible();
  const initialUrl = page.url();
  let creations = 0;
  let refreshed = 0;
  await routeBrainMutation(page, 'create-folder', async (route) => {
    creations++;
    await route.fulfill({ status: 200, json: {} });
  });
  await page.route('**/v1/brains/*/folders/revisions', async (route) => {
    const { folderIds } = route.request().postDataJSON() as { folderIds: string[] };
    await route.fulfill({
      status: 200,
      json: { items: folderIds.map((folderId) => ({ folderId, revision: '999999' })) },
    });
  });
  await page.route('**/v1/brains/*/files**', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has('folderPath') || query.get('recursive') === 'true') return route.fallback();
    refreshed++;
    await route.fulfill({
      status: 200,
      json: {
        items: [
          {
            kind: 'document',
            id: randomUUID(),
            brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
            path: `${seed}.md`,
            createdAt: '2026-09-29T00:00:00.000Z',
            updatedAt: '2026-09-29T00:00:00.000Z',
            title: seed,
            documentType: 'markdown',
            size: 0,
            historyBytes: 0,
            version: 'e.1',
            executable: false,
          },
          {
            kind: 'folder',
            id: randomUUID(),
            brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
            path: serverFolder,
            createdAt: '2026-09-29T00:00:00.000Z',
            updatedAt: '2026-09-29T00:00:00.000Z',
            hasChildren: false,
          },
        ],
        nextCursor: null,
        folderRevision: '999999',
      },
    });
  });

  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  const nameField = page.getByRole('textbox', { name: /rename New Folder/i });
  await expect(nameField).toBeVisible();
  expect(creations).toBe(0);
  await nameField.press('Enter');

  await expect(sidebar.getByRole('treeitem', { name: serverFolder, exact: true })).toBeVisible();
  await expect(
    page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"]', {
      hasText: 'Your folder may already be created',
    }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: /rename/i })).toHaveCount(0);
  expect(page.url()).toBe(initialUrl);
  expect(creations).toBe(1);
  expect(refreshed).toBeGreaterThan(0);
});

test.describe('FileTree sidebar create', () => {
  test.describe.configure({ mode: 'serial' });

  test('deletes the selected sidebar items from a selected item context menu', async ({
    page,
    workerServer,
    api,
  }) => {
    await api.createPage('zz-bulk-delete-a.md');
    await api.createPage('zz-bulk-delete-b.md');
    await expectDocumentLoads(workerServer.baseURL, 'zz-bulk-delete-a.md');
    await expectDocumentLoads(workerServer.baseURL, 'zz-bulk-delete-b.md');

    try {
      await page.goto('/#/zz-bulk-delete-a.md');
      await page.waitForLoadState('domcontentloaded');

      await expect(
        page.locator('[data-slot="sidebar-container"]').getByRole('treeitem').first(),
      ).toBeVisible({ timeout: 30_000 });

      const firstItem = await visibleSidebarItemByPath(page, 'zz-bulk-delete-a.md');
      const secondItem = await visibleSidebarItemByPath(page, 'zz-bulk-delete-b.md');

      await firstItem.click();
      await expect(firstItem).toHaveAttribute('aria-selected', 'true');
      await secondItem.click({
        modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'],
      });
      await expect(firstItem).toHaveAttribute('aria-selected', 'true');
      await expect(secondItem).toHaveAttribute('aria-selected', 'true');

      await firstItem.click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^Move.*Trash$/ }).click({ timeout: 5_000 });
      await expect(
        page.getByRole('alertdialog', { name: /Move selected items to the Trash/ }),
      ).toBeVisible({
        timeout: 5_000,
      });
      const firstDelete = page.waitForResponse(isBrainMutationResponse('delete-path'));
      await page.getByRole('button', { name: /^Move to Trash$/ }).click();
      const deleteResponse = await firstDelete;
      expect(deleteResponse.status(), await deleteResponse.text()).toBe(200);

      await expect(sidebarTreeItem(page, 'zz-bulk-delete-a.md')).toHaveCount(0, {
        timeout: 10_000,
      });
      await expect(sidebarTreeItem(page, 'zz-bulk-delete-b.md')).toHaveCount(0);
      await expect
        .poll(() => existsSync(join(workerServer.contentDir, 'zz-bulk-delete-a.md')))
        .toBe(false);
      await expect
        .poll(() => existsSync(join(workerServer.contentDir, 'zz-bulk-delete-b.md')))
        .toBe(false);
    } finally {
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });

  test('cmd+a bulk delete closes selected file and folder tabs', async ({
    page,
    workerServer,
    api,
  }) => {
    const documentPaths = ['zz-tab-delete-a', 'zz-tab-delete-b'];
    const folderNames = ['zz-tab-delete-folder-a', 'zz-tab-delete-folder-b'];

    await clearVisibleContentEntries(workerServer.baseURL, workerServer.contentDir);
    await Promise.all(documentPaths.map((documentPath) => api.createPage(`${documentPath}.md`)));
    await Promise.all(
      folderNames.map((folderName) => createFolder(workerServer.baseURL, folderName)),
    );

    try {
      await gotoRootAndAwaitSidebar(page);

      for (const documentPath of documentPaths) {
        await sidebarTreeItem(page, `${documentPath}.md`).click();
        await expect(
          page.getByRole('button', { name: `${documentPath}.md`, exact: true }),
        ).toBeVisible({
          timeout: 10_000,
        });
      }
      for (const folderName of folderNames) {
        await sidebarTreeItem(page, folderName).click();
        await expect(page.getByRole('button', { name: `${folderName}/`, exact: true })).toBeVisible(
          { timeout: 10_000 },
        );
      }

      await sidebarTreeItem(page, `${documentPaths[0]}.md`).click();
      await selectAllSidebarItems(page, `${documentPaths[0]}.md`);
      for (const documentPath of documentPaths) {
        await expect(sidebarTreeItem(page, `${documentPath}.md`)).toHaveAttribute(
          'aria-selected',
          'true',
        );
      }
      for (const folderName of folderNames) {
        await expect(sidebarItemByPath(page, `${folderName}/`)).toHaveAttribute(
          'data-item-selected',
          'true',
        );
      }

      await sidebarTreeItem(page, `${documentPaths[0]}.md`).click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^Move.*Trash$/ }).click({ timeout: 5_000 });
      await expect(
        page.getByRole('alertdialog', { name: /Move selected items to the Trash/ }),
      ).toBeVisible({
        timeout: 5_000,
      });
      await page.getByRole('button', { name: /^Move to Trash$/ }).click();

      for (const documentPath of documentPaths) {
        await expect(sidebarTreeItem(page, `${documentPath}.md`)).toHaveCount(0, {
          timeout: 10_000,
        });
        await expect(
          page.getByRole('button', { name: `${documentPath}.md`, exact: true }),
        ).toHaveCount(0);
        await expect
          .poll(() => existsSync(join(workerServer.contentDir, `${documentPath}.md`)))
          .toBe(false);
      }
      for (const folderName of folderNames) {
        await expect(sidebarTreeItem(page, folderName)).toHaveCount(0, { timeout: 10_000 });
        await expect(page.getByRole('button', { name: `${folderName}/`, exact: true })).toHaveCount(
          0,
        );
        await expect.poll(() => existsSync(join(workerServer.contentDir, folderName))).toBe(false);
      }
    } finally {
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });

  test('cmd+a bulk delete closes many default-created file and folder tabs', async ({
    page,
    workerServer,
    api,
  }) => {
    const fileNames = Array.from({ length: 8 }, (_, index) => defaultName('Untitled', index));
    const folderNames = Array.from({ length: 8 }, (_, index) => defaultName('New Folder', index));

    for (const documentPath of fileNames) {
      await deletePathIfExists(workerServer.baseURL, 'file', `${documentPath}.md`);
    }
    for (const folderName of folderNames) {
      await deletePathIfExists(workerServer.baseURL, 'folder', folderName);
    }

    try {
      await gotoRootAndAwaitSidebar(page);

      for (const documentPath of fileNames) {
        await commitDefaultFileCreate(page, documentPath);
      }

      for (const folderName of folderNames) {
        await sidebarTreeItem(page, `${fileNames[0]}.md`).click();
        await commitDefaultFolderCreate(page, folderName);
      }

      await sidebarTreeItem(page, `${fileNames[0]}.md`).click();
      await selectAllSidebarItems(page, `${fileNames[0]}.md`);
      await sidebarTreeItem(page, `${fileNames[0]}.md`).click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^Move.*Trash$/ }).click({ timeout: 5_000 });
      await expect(
        page.getByRole('alertdialog', { name: /Move selected items to the Trash/ }),
      ).toBeVisible({
        timeout: 5_000,
      });
      await page.getByRole('button', { name: /^Move to Trash$/ }).click();

      for (const documentPath of fileNames) {
        await expect(sidebarTreeItem(page, `${documentPath}.md`)).toHaveCount(0, {
          timeout: 10_000,
        });
        await expect(
          page.getByRole('button', { name: `${documentPath}.md`, exact: true }),
        ).toHaveCount(0);
        await expect
          .poll(() => existsSync(join(workerServer.contentDir, `${documentPath}.md`)))
          .toBe(false);
      }
      for (const folderName of folderNames) {
        await expect(sidebarTreeItem(page, folderName)).toHaveCount(0, { timeout: 10_000 });
        await expect(page.getByRole('button', { name: `${folderName}/`, exact: true })).toHaveCount(
          0,
        );
        await expect.poll(() => existsSync(join(workerServer.contentDir, folderName))).toBe(false);
      }
    } finally {
      for (const documentPath of fileNames) {
        await deletePathIfExists(workerServer.baseURL, 'file', `${documentPath}.md`);
      }
      for (const folderName of folderNames) {
        await deletePathIfExists(workerServer.baseURL, 'folder', folderName);
      }
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });

  test('cmd+a bulk delete closes named folders plus a default-created folder tab', async ({
    page,
    workerServer,
    api,
  }) => {
    const folderNames = ['hello', 'hello2', 'New Folder'];

    for (const folderName of folderNames) {
      await deletePathIfExists(workerServer.baseURL, 'folder', folderName);
    }
    await createFolder(workerServer.baseURL, 'hello');
    await createFolder(workerServer.baseURL, 'hello2');

    try {
      await gotoRootAndAwaitSidebar(page);

      for (const folderName of folderNames.slice(0, 2)) {
        await sidebarTreeItem(page, folderName).click();
        await expect(sidebarTreeItem(page, folderName)).toBeVisible({ timeout: 10_000 });
        const folderTab = page.getByRole('button', { name: `${folderName}/`, exact: true });
        await expect(folderTab).toBeVisible({ timeout: 10_000 });
        await folderTab.dblclick();
      }

      await gotoRootAndAwaitSidebar(page);
      await clickEmptyTreeArea(page);
      await commitDefaultFolderCreate(page, 'New Folder');

      await selectAllSidebarItems(page, 'New Folder');
      for (const folderName of folderNames) {
        await expect(sidebarTreeItem(page, folderName)).toHaveAttribute('aria-selected', 'true');
      }

      await sidebarTreeItem(page, 'New Folder').click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^Move.*Trash$/ }).click({ timeout: 5_000 });
      await expect(
        page.getByRole('alertdialog', { name: /Move selected items to the Trash/ }),
      ).toBeVisible({
        timeout: 5_000,
      });
      await page.getByRole('button', { name: /^Move to Trash$/ }).click();

      for (const folderName of folderNames) {
        await expect(sidebarTreeItem(page, folderName)).toHaveCount(0, { timeout: 10_000 });
        await expect(page.getByRole('button', { name: `${folderName}/`, exact: true })).toHaveCount(
          0,
        );
        await expect.poll(() => existsSync(join(workerServer.contentDir, folderName))).toBe(false);
      }
    } finally {
      for (const folderName of folderNames) {
        await deletePathIfExists(workerServer.baseURL, 'folder', folderName);
      }
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });

  test('cmd+a bulk delete after an abandoned new folder trashes the files and creates no folder', async ({
    page,
    workerServer,
    api,
  }) => {
    const fileNames = Array.from({ length: 6 }, (_, index) => defaultName('Untitled', index));
    const pendingFolderName = 'New Folder';

    for (const documentPath of fileNames) {
      await deletePathIfExists(workerServer.baseURL, 'file', `${documentPath}.md`);
    }
    await deletePathIfExists(workerServer.baseURL, 'folder', pendingFolderName);
    let folderCreations = 0;
    await routeBrainMutation(page, 'create-folder', (route) => {
      folderCreations++;
      return route.fallback();
    });

    try {
      await gotoRootAndAwaitSidebar(page);

      for (const documentPath of fileNames) {
        await page.getByRole('button', { name: 'New file', exact: true }).click();
        const input = page.getByRole('textbox', {
          name: new RegExp(`rename ${documentPath}\\.md`, 'i'),
        });
        await expect(input).toBeVisible({ timeout: 10_000 });
        await input.press('Enter');
        await expect(
          page.getByRole('button', { name: `${documentPath}.md`, exact: true }),
        ).toBeVisible({
          timeout: 10_000,
        });
      }

      await page.getByRole('button', { name: 'New folder', exact: true }).click();
      await expect(page.getByRole('textbox', { name: /rename New Folder/i })).toBeVisible({
        timeout: 10_000,
      });
      await expect(sidebarItemByPath(page, `${pendingFolderName}/`)).toBeVisible();
      await expect(page.getByRole('button', { name: 'New Folder/', exact: true })).toHaveCount(0);

      await sidebarTreeItem(page, `${fileNames[0]}.md`).click();
      await expect(sidebarItemByPath(page, `${pendingFolderName}/`)).toHaveCount(0);
      await selectAllSidebarItems(page, `${fileNames[0]}.md`);
      await sidebarTreeItem(page, `${fileNames[0]}.md`).click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^Move.*Trash$/ }).click({ timeout: 5_000 });
      await expect(
        page.getByRole('alertdialog', { name: /Move selected items to the Trash/ }),
      ).toBeVisible({
        timeout: 5_000,
      });
      await page.getByRole('button', { name: /^Move to Trash$/ }).click();

      for (const documentPath of fileNames) {
        await expect(sidebarTreeItem(page, `${documentPath}.md`)).toHaveCount(0, {
          timeout: 10_000,
        });
        await expect(
          page.getByRole('button', { name: `${documentPath}.md`, exact: true }),
        ).toHaveCount(0);
        await expect
          .poll(() => existsSync(join(workerServer.contentDir, `${documentPath}.md`)))
          .toBe(false);
      }
      await expect(sidebarTreeItem(page, pendingFolderName)).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByRole('button', { name: 'New Folder/', exact: true })).toHaveCount(0);
      await expect
        .poll(() => existsSync(join(workerServer.contentDir, pendingFolderName)))
        .toBe(false);
      expect(folderCreations).toBe(0);
    } finally {
      for (const documentPath of fileNames) {
        await deletePathIfExists(workerServer.baseURL, 'file', `${documentPath}.md`);
      }
      await deletePathIfExists(workerServer.baseURL, 'folder', pendingFolderName);
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });

  test('renaming a new folder remaps the folder tab without opening a markdown tab', async ({
    page,
    workerServer,
    api,
  }) => {
    await deletePathIfExists(workerServer.baseURL, 'folder', 'New Folder');
    await deletePathIfExists(workerServer.baseURL, 'folder', 'hello');
    await deletePathIfExists(workerServer.baseURL, 'file', 'New Folder.md');

    try {
      await gotoRootAndAwaitSidebar(page);

      await createFolderViaSidebar(page, 'hello');

      await expect(page.getByRole('button', { name: 'New Folder/', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'New Folder.md', exact: true })).toHaveCount(0);
      expect(existsSync(join(workerServer.contentDir, 'hello'))).toBe(true);
      expect(existsSync(join(workerServer.contentDir, 'New Folder'))).toBe(false);
      expect(existsSync(join(workerServer.contentDir, 'New Folder.md'))).toBe(false);
    } finally {
      await deletePathIfExists(workerServer.baseURL, 'folder', 'New Folder');
      await deletePathIfExists(workerServer.baseURL, 'folder', 'hello');
      await deletePathIfExists(workerServer.baseURL, 'file', 'New Folder.md');
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });

  test('allows a file and folder with the same basename and routes them distinctly', async ({
    page,
    workerServer,
    api,
  }) => {
    const name = 'zz-same-basename';

    await deletePathIfExists(workerServer.baseURL, 'file', `${name}.md`);
    await deletePathIfExists(workerServer.baseURL, 'folder', name);

    try {
      await gotoRootAndAwaitSidebar(page);

      await createFolderViaSidebar(page, name);
      const folderItem = await visibleSidebarItemByPath(page, `${name}/`);

      await gotoRootAndAwaitSidebar(page);
      await clickEmptyTreeArea(page);
      await createFileViaSidebar(page, name);
      const fileItem = await visibleSidebarItemByPath(page, `${name}.md`);
      await expect(editorTabButton(page, `${name}/`).first()).toBeVisible();

      await folderItem.click();
      await expect(page).toHaveURL(new RegExp(`#/${name}/$`));
      await expectActiveEditorTab(page, `${name}/`, { timeout: 10_000 });

      await fileItem.click();
      await expect(page).toHaveURL(new RegExp(`#/${name}\\.md$`));
      await expectActiveEditorTab(page, `${name}.md`, { timeout: 10_000 });

      expect(existsSync(join(workerServer.contentDir, name))).toBe(true);
      expect(statSync(join(workerServer.contentDir, name)).isDirectory()).toBe(true);
      expect(existsSync(join(workerServer.contentDir, `${name}.md`))).toBe(true);
    } finally {
      await deletePathIfExists(workerServer.baseURL, 'file', `${name}.md`);
      await deletePathIfExists(workerServer.baseURL, 'folder', name);
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });

  test('a new file left unnamed is withdrawn when New folder starts another create', async ({
    page,
    workerServer,
    api,
  }) => {
    const witness = `zz-unnamed-witness-${randomUUID()}`;
    await deletePathIfExists(workerServer.baseURL, 'file', 'Untitled.md');
    await deletePathIfExists(workerServer.baseURL, 'folder', 'New Folder');
    const createdPaths: string[] = [];
    await routeBrainMutation(page, 'create-page', (route) => {
      createdPaths.push(CreatePageRequestSchema.parse(route.request().postDataJSON()).path);
      return route.fallback();
    });

    try {
      await gotoRootAndAwaitSidebar(page);

      await page.getByRole('button', { name: 'New file', exact: true }).click();
      const fileRenameInput = page.getByRole('textbox', { name: /rename Untitled\.md/i });
      await expect(fileRenameInput).toBeVisible({ timeout: 10_000 });

      await page.getByRole('button', { name: 'New folder', exact: true }).click();
      const folderRenameInput = page.getByRole('textbox', { name: /rename New Folder/i });
      await expect(folderRenameInput).toBeVisible({ timeout: 10_000 });

      await expect(sidebarTreeItem(page, 'Untitled.md')).toHaveCount(0);

      await folderRenameInput.press('Escape');
      await expect(sidebarTreeItem(page, 'New Folder')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'New Folder/', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'New Folder.md', exact: true })).toHaveCount(0);

      await createFileViaSidebar(page, witness);
      expect(createdPaths).toEqual([`${witness}.md`]);
      expect(existsSync(join(workerServer.contentDir, 'Untitled.md'))).toBe(false);
      expect(existsSync(join(workerServer.contentDir, 'New Folder'))).toBe(false);
    } finally {
      await deletePathIfExists(workerServer.baseURL, 'file', `${witness}.md`);
      await deletePathIfExists(workerServer.baseURL, 'file', 'Untitled.md');
      await deletePathIfExists(workerServer.baseURL, 'folder', 'New Folder');
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });

  test('creates default file and empty folder on disk, then survives refresh/delete', async ({
    page,
    workerServer,
    api,
  }) => {
    await deletePathIfExists(workerServer.baseURL, 'file', 'Untitled.md');
    await deletePathIfExists(workerServer.baseURL, 'folder', 'New Folder');

    try {
      await gotoRootAndAwaitSidebar(page);

      await page.getByRole('button', { name: 'New file', exact: true }).click();
      const canceledFileInput = page.getByRole('textbox', { name: /rename Untitled\.md/i });
      await expect(canceledFileInput).toBeVisible({ timeout: 10_000 });
      await canceledFileInput.press('Escape');
      await expect(sidebarTreeItem(page, 'Untitled.md')).toHaveCount(0);
      await expect.poll(() => existsSync(join(workerServer.contentDir, 'Untitled.md'))).toBe(false);

      await page.getByRole('button', { name: 'New folder', exact: true }).click();
      const canceledFolderInput = page.getByRole('textbox', { name: /rename New Folder/i });
      await expect(canceledFolderInput).toBeVisible({ timeout: 10_000 });
      await canceledFolderInput.press('Escape');
      await expect(sidebarTreeItem(page, 'New Folder')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'New Folder/', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'New Folder.md', exact: true })).toHaveCount(0);
      await expect.poll(() => existsSync(join(workerServer.contentDir, 'New Folder'))).toBe(false);

      await page.getByRole('button', { name: 'New file', exact: true }).click();
      const fileRenameInput = page.getByRole('textbox', { name: /rename Untitled\.md/i });
      await expect(fileRenameInput).toBeVisible({ timeout: 10_000 });
      await fileRenameInput.press('Enter');

      await expect(sidebarTreeItem(page, 'Untitled.md')).toBeVisible({ timeout: 10_000 });
      await expect(page).toHaveURL(/#\/Untitled\.md$/);
      expect(existsSync(join(workerServer.contentDir, 'Untitled.md'))).toBe(true);
      await expectDocumentLoads(workerServer.baseURL, 'Untitled.md');

      await page.getByRole('button', { name: 'New folder', exact: true }).click();
      const folderRenameInput = page.getByRole('textbox', { name: /rename New Folder/i });
      await expect(folderRenameInput).toBeVisible({ timeout: 10_000 });
      await folderRenameInput.press('Enter');

      const folderPath = join(workerServer.contentDir, 'New Folder');
      await expect(sidebarTreeItem(page, 'New Folder')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole('button', { name: 'New Folder/', exact: true })).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByRole('button', { name: 'New Folder.md', exact: true })).toHaveCount(0);
      expect(existsSync(folderPath)).toBe(true);
      expect(statSync(folderPath).isDirectory()).toBe(true);
      expect(existsSync(join(folderPath, 'index.md'))).toBe(false);

      await page.reload();
      await expect(sidebarTreeItem(page, 'Untitled.md')).toBeVisible({ timeout: 10_000 });
      await expect(sidebarTreeItem(page, 'New Folder')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole('button', { name: 'New Folder/', exact: true })).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByRole('button', { name: 'New Folder.md', exact: true })).toHaveCount(0);
      expect(existsSync(join(folderPath, 'index.md'))).toBe(false);

      await sidebarTreeItem(page, 'New Folder').click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^Move to Trash$/ }).click({ timeout: 5_000 });
      await expect(
        page.getByRole('alertdialog', { name: /Move New Folder\/ to the Trash/ }),
      ).toBeVisible({
        timeout: 5_000,
      });
      await page.getByRole('button', { name: /^Move to Trash$/ }).click();

      await expect(sidebarTreeItem(page, 'New Folder')).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByRole('button', { name: 'New Folder/', exact: true })).toHaveCount(0);
      await expect.poll(() => existsSync(folderPath)).toBe(false);
    } finally {
      await deletePathIfExists(workerServer.baseURL, 'file', 'Untitled.md');
      await deletePathIfExists(workerServer.baseURL, 'folder', 'New Folder');
      await restoreRequiredFixtureEntries(workerServer.baseURL, api);
    }
  });
});

test.describe('FileTree bulk delete with a partial failure', () => {
  test.describe.configure({ retries: 0 });

  function fileObservation(path: string) {
    try {
      const stat = lstatSync(path);
      return {
        state: 'present' as const,
        size: stat.size,
        mtime: stat.mtime.toISOString(),
        file: stat.isFile(),
      };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return { state: 'absent' as const };
      return {
        state: 'unavailable' as const,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  function rootObservation(path: string) {
    try {
      const directory = opendirSync(path);
      const entries: { name: string; observation: ReturnType<typeof fileObservation> }[] = [];
      try {
        for (;;) {
          const entry = directory.readSync();
          if (!entry) return { state: 'read' as const, entries, truncated: false };
          if (entries.length === 256) return { state: 'read' as const, entries, truncated: true };
          entries.push({ name: entry.name, observation: fileObservation(join(path, entry.name)) });
        }
      } finally {
        directory.closeSync();
      }
    } catch (error) {
      return {
        state: 'unavailable' as const,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function serverObservation(baseURL: string, path: string, signal: AbortSignal) {
    const startedAt = new Date().toISOString();
    try {
      const response = await fetch(`${baseURL}${path}`, {
        headers: { 'openknowledge-connection-type': 'browser' },
        signal,
      });
      const body = await readDiagnosticBody(response, { maxBytes: 64 * 1024, signal });
      return {
        path,
        startedAt,
        finishedAt: new Date().toISOString(),
        status: response.status,
        body,
      };
    } catch (error) {
      return {
        path,
        startedAt,
        finishedAt: new Date().toISOString(),
        state: 'unavailable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  for (const scenario of [
    {
      name: 'bulk delete closes tabs already deleted before a later delete fails',
      failure: 'response',
    },
    {
      name: 'bulk delete preserves completed deletions when a later request disconnects',
      failure: 'disconnect',
    },
  ] as const) {
    test(scenario.name, async ({ page, workerServer, api }, testInfo) => {
      const firstDoc = 'zz-partial-delete-a';
      const secondDoc = 'zz-partial-delete-b';
      const refreshGate = Promise.withResolvers<void>();

      const disk = () => ({
        firstExists: existsSync(join(workerServer.contentDir, `${firstDoc}.md`)),
        secondExists: existsSync(join(workerServer.contentDir, `${secondDoc}.md`)),
        first: fileObservation(join(workerServer.contentDir, `${firstDoc}.md`)),
        second: fileObservation(join(workerServer.contentDir, `${secondDoc}.md`)),
      });
      const checkpoints: { phase: string; at: string; disk: ReturnType<typeof disk> }[] = [];
      const recordDisk = (phase: string) =>
        checkpoints.push({ phase, at: new Date().toISOString(), disk: disk() });
      const creates: (Omit<CreatePageObservation, 'body'> & {
        body: DiagnosticBody | { state: 'pending' };
      })[] = [];
      const bodyCaptures: Promise<void>[] = [];
      const observe = ({ body, ...response }: CreatePageObservation) => {
        const entry: (typeof creates)[number] = { ...response, body: { state: 'pending' } };
        creates.push(entry);
        recordDisk(`create:${response.path}`);
        bodyCaptures.push(
          body.then(
            (captured) => {
              if (entry.body.state === 'pending') entry.body = captured;
            },
            (error: unknown) => {
              entry.body = {
                state: 'unavailable',
                reason: error instanceof Error ? error.message : String(error),
              };
            },
          ),
        );
      };
      const logStart = workerServer.serverLogPath
        ? fileObservation(workerServer.serverLogPath)
        : undefined;
      const deleteRequests: { path?: string; permanent?: boolean }[] = [];
      try {
        await deletePathIfExists(workerServer.baseURL, 'file', `${firstDoc}.md`);
        await deletePathIfExists(workerServer.baseURL, 'file', `${secondDoc}.md`);
        await api.createPage(`${firstDoc}.md`, { observe });
        await api.createPage(`${secondDoc}.md`, { observe });
        const documentPathById = new Map<string, string>();
        for (const path of [`${firstDoc}.md`, `${secondDoc}.md`]) {
          const lookup = await fetch(
            `${workerServer.baseURL}/v1/brains/local/documents/lookup?${new URLSearchParams({ path })}`,
            { headers: { 'openknowledge-connection-type': 'cli' } },
          );
          if (lookup.ok) documentPathById.set(((await lookup.json()) as { id: string }).id, path);
        }
        await routeBrainMutation(page, 'delete-path', async (route) => {
          const url = new URL(route.request().url());
          const documentPath = documentPathById.get(
            decodeURIComponent(url.pathname.split('/').at(-1) ?? ''),
          );
          const body =
            documentPath === undefined
              ? (route.request().postDataJSON() as { path?: string; permanent?: boolean } | null)
              : {
                  path: documentPath,
                  ...(url.searchParams.get('permanent') === 'true' ? { permanent: true } : {}),
                };
          if (body) deleteRequests.push(body);
          if (body?.path === `${secondDoc}.md`) {
            if (scenario.failure === 'disconnect') {
              await route.abort('connectionreset');
              return;
            }
            await route.fulfill(injectedDeleteFailure());
            return;
          }
          await route.fallback();
        });

        await gotoRootAndAwaitSidebar(page);
        recordDisk('page-loaded');

        await sidebarTreeItem(page, `${firstDoc}.md`).click();
        await expect(page.getByRole('button', { name: `${firstDoc}.md`, exact: true })).toBeVisible(
          {
            timeout: 10_000,
          },
        );
        await sidebarTreeItem(page, `${secondDoc}.md`).click();
        await expect(
          page.getByRole('button', { name: `${secondDoc}.md`, exact: true }),
        ).toBeVisible({
          timeout: 10_000,
        });

        await page.route('**/v1/brains/*/files**', async (route) => {
          await refreshGate.promise;
          await route.fallback();
        });

        await sidebarTreeItem(page, `${firstDoc}.md`).click();
        await sidebarTreeItem(page, `${secondDoc}.md`).click({
          modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'],
        });
        await expect(sidebarTreeItem(page, `${firstDoc}.md`)).toHaveAttribute(
          'aria-selected',
          'true',
        );
        await expect(sidebarTreeItem(page, `${secondDoc}.md`)).toHaveAttribute(
          'aria-selected',
          'true',
        );

        await sidebarTreeItem(page, `${firstDoc}.md`).click({ button: 'right' });
        await page.getByRole('menuitem', { name: /^Move.*Trash$/ }).click({ timeout: 5_000 });
        await expect(
          page.getByRole('alertdialog', {
            name: /Move selected items to the Trash/,
          }),
        ).toBeVisible({ timeout: 5_000 });
        recordDisk('before-delete-click');
        await page
          .getByRole('button', {
            name: /^Move to Trash$/,
          })
          .click();

        if (scenario.failure === 'response') {
          await page.getByText(deleteFailureToast()).first().waitFor();
          await page.getByText(`Not moved to the Trash: ${secondDoc}.md.`).waitFor();
        } else {
          await page
            .getByText('Could not confirm the change. Check Files before trying again.', {
              exact: true,
            })
            .waitFor();
        }

        recordDisk('after-toast');
        expect(existsSync(join(workerServer.contentDir, `${firstDoc}.md`))).toBe(false);
        expect(existsSync(join(workerServer.contentDir, `${secondDoc}.md`))).toBe(true);
        expect(deleteRequests.map((request) => [request.path, request.permanent])).toEqual([
          [`${firstDoc}.md`, undefined],
          ...Array.from({ length: scenario.failure === 'disconnect' ? 4 : 1 }, () => [
            `${secondDoc}.md`,
            undefined,
          ]),
        ]);

        await expect(page.getByRole('button', { name: `${firstDoc}.md`, exact: true })).toHaveCount(
          0,
          { timeout: 10_000 },
        );
        await expect(sidebarTreeItem(page, `${firstDoc}.md`)).toHaveCount(0, { timeout: 10_000 });
        if (scenario.failure === 'disconnect') {
          await expect(sidebarTreeItem(page, `${secondDoc}.md`)).toHaveCount(0);
          refreshGate.resolve();
        }
        await expect(sidebarTreeItem(page, `${secondDoc}.md`)).toBeVisible({ timeout: 10_000 });
      } catch (error) {
        const failure = {
          testId: testInfo.testId,
          title: testInfo.titlePath,
          workerIndex: testInfo.workerIndex,
          retry: testInfo.retry,
          at: new Date().toISOString(),
          baseURL: workerServer.baseURL,
          contentDir: workerServer.contentDir,
          error:
            error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
          creates,
          checkpoints,
          disk: disk(),
          root: rootObservation(workerServer.contentDir),
          deleteRequests,
          serverLog:
            workerServer.serverLogPath && logStart?.state === 'present'
              ? readServerLogSlice(workerServer.serverLogPath, logStart.size, 256 * 1024)
              : {
                  state: 'unavailable',
                  reason: workerServer.serverLogPath
                    ? 'Worker server log was not present at case start'
                    : 'Worker server exposes no log path',
                  logStart,
                },
        };
        const attach = async (name: string, evidence: unknown) => {
          try {
            await testInfo.attach(name, {
              body: Buffer.from(JSON.stringify(evidence, null, 2)),
              contentType: 'application/json',
            });
            return 'attached';
          } catch (captureError) {
            return `unavailable: ${captureError instanceof Error ? captureError.message : String(captureError)}`;
          }
        };
        const snapshot = await attach('partial-delete-disk', { ...failure, enrichment: 'pending' });
        console.info(`[partial-delete-disk] ${testInfo.title}: snapshot ${snapshot}`);
        const controller = new AbortController();
        const budgetMs = Math.min(1000, testInfo.timeout > 0 ? testInfo.timeout / 20 : 1000);
        const timer = setTimeout(
          () => controller.abort(new Error('Diagnostic capture budget exhausted')),
          budgetMs,
        );
        try {
          const bodiesExpired = new Promise<void>((resolve) =>
            controller.signal.addEventListener('abort', () => resolve(), { once: true }),
          );
          const [, content, namespace] = await Promise.all([
            Promise.race([Promise.all(bodyCaptures), bodiesExpired]),
            serverObservation(
              workerServer.baseURL,
              documentContentUrl(`${secondDoc}.md`),
              controller.signal,
            ),
            serverObservation(
              workerServer.baseURL,
              '/v1/brains/local/files?limit=500',
              controller.signal,
            ),
          ]);
          for (const created of creates) {
            if (created.body.state === 'pending')
              created.body = {
                state: 'unavailable',
                reason: 'Create response body did not complete within diagnostic capture budget',
              };
          }
          const enrichment = await attach('partial-delete-disk-enrichment', {
            testId: testInfo.testId,
            at: new Date().toISOString(),
            budgetMs,
            creates,
            content,
            namespace,
          });
          if (enrichment !== 'attached')
            console.info(`[partial-delete-disk] ${testInfo.title}: enrichment ${enrichment}`);
        } finally {
          clearTimeout(timer);
          controller.abort(new Error('Diagnostic capture complete'));
        }
        throw error;
      } finally {
        refreshGate.resolve();
        await page.unrouteAll({ behavior: 'wait' });
        await deletePathIfExists(workerServer.baseURL, 'file', `${firstDoc}.md`);
        await deletePathIfExists(workerServer.baseURL, 'file', `${secondDoc}.md`);
        await restoreRequiredFixtureEntries(workerServer.baseURL, api);
      }
    });
  }
});
