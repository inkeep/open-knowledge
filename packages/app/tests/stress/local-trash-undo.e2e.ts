import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  dragTreeRowToEmptyRootArea,
  expect,
  isBrainMutationResponse,
  routeBrainMutation,
  runsOnConvergedHost,
  test,
} from './_helpers';
import { brainFileActions } from './_helpers/brain-mutation-requests.ts';

const FOLDER = 'zz-trash-trip';
const PAGE = 'zz-undo-page';
const RENAMED = 'zz-undo-renamed';
const TRIP = 'zz-undo-trip';
const INNER = 'zz-undo-inner';
const NUDGE = 'zz-undo-nudge';
const CREATED = 'zz-undo-new';
const SHOTS = process.env.OK_TRASH_EVIDENCE_DIR;
const CONVERGED_HOST = runsOnConvergedHost();

interface TrashEntry {
  readonly kind: string;
  readonly path: string;
}

function sidebarTreeItem(page: Page, name: string) {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name, exact: true });
}

function sidebarRowAt(page: Page, treePath: string) {
  return page
    .locator('[data-slot="sidebar-container"]')
    .locator(`[role="treeitem"][data-item-path="${treePath}"]`);
}

function toast(page: Page, text: string) {
  return page
    .locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')
    .filter({ hasText: text });
}

async function pressOutsideTextFields(page: Page, chord: string): Promise<void> {
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(chord);
}

async function listTrash(baseURL: string): Promise<readonly TrashEntry[]> {
  if (!CONVERGED_HOST)
    return (
      (await (
        await fetch(`${baseURL}/api/trash`, {
          headers: { 'openknowledge-connection-type': 'browser' },
        })
      ).json()) as { entries: TrashEntry[] }
    ).entries;
  const listed = (await (
    await fetch(`${baseURL}/v1/brains/local/trash?limit=100`, {
      headers: { 'openknowledge-connection-type': 'browser' },
    })
  ).json()) as {
    items: TrashEntry[];
  };
  return listed.items;
}

async function removeAndEmptyTrash(
  baseURL: string,
  targets: readonly { kind: 'file' | 'folder'; path: string }[],
): Promise<void> {
  for (const target of targets) {
    if (CONVERGED_HOST) await brainFileActions(baseURL).delete(target);
    else
      await fetch(`${baseURL}/api/delete-path`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
        body: JSON.stringify(target),
      });
  }
  await fetch(`${baseURL}${CONVERGED_HOST ? '/v1/brains/local/trash' : '/api/trash/empty'}`, {
    method: CONVERGED_HOST ? 'DELETE' : 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    body: '{}',
  });
}

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), animations: 'disabled' });
}

async function deleteFolderFromSidebar(page: Page): Promise<string> {
  await sidebarTreeItem(page, FOLDER).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Move to Trash$/ }).click({ timeout: 5_000 });
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('the Trash in brain settings for 30 days');
  await expect(dialog).not.toContainText('cannot be undone');
  await shoot(page, '1-delete-dialog');
  const deleted = page.waitForResponse(isBrainMutationResponse('delete-path'));
  await dialog.getByRole('button', { name: /^Move to Trash$/ }).click();
  const response = await deleted;
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as {
    trashEntryId?: string;
    trashEntry?: { id: string } | null;
  };
  const trashEntryId = body.trashEntryId ?? body.trashEntry?.id;
  expect(trashEntryId).toEqual(expect.any(String));
  await expect(sidebarTreeItem(page, FOLDER)).toHaveCount(0, { timeout: 10_000 });
  return trashEntryId as string;
}

test('a folder deleted from the sidebar comes back with Cmd/Ctrl+Z', async ({
  page,
  workerServer,
}) => {
  test.setTimeout(180_000);
  const folder = join(workerServer.contentDir, FOLDER);
  const map = randomBytes(4096);
  await mkdir(join(folder, 'photos'), { recursive: true });
  await writeFile(join(folder, 'notes.md'), '# Trip notes\n\n![Map](map.png)\n');
  await writeFile(join(folder, 'map.png'), map);
  await writeFile(join(folder, 'photos/beach.jpg'), randomBytes(10_000));
  await removeAndEmptyTrash(workerServer.baseURL, []);

  try {
    await page.goto('/');
    await expect(sidebarTreeItem(page, FOLDER)).toBeVisible({ timeout: 60_000 });
    await shoot(page, '0-before-delete');

    await deleteFolderFromSidebar(page);
    expect(existsSync(folder)).toBe(false);
    const deleted = toast(page, `Moved ${FOLDER}/ to the Trash`);
    await expect(deleted).toBeVisible();
    await expect(deleted.getByRole('button', { name: 'Undo' })).toBeVisible();
    await shoot(page, '2-deleted-toast');

    await pressOutsideTextFields(page, 'ControlOrMeta+z');
    await expect(sidebarTreeItem(page, FOLDER)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => existsSync(join(folder, 'notes.md')), { timeout: 15_000 }).toBe(true);
    expect(await readFile(join(folder, 'map.png'))).toEqual(map);
    await expect(toast(page, `Restored ${FOLDER}/`)).toBeVisible();
    await shoot(page, '3-restored-after-undo');
  } finally {
    await removeAndEmptyTrash(
      workerServer.baseURL,
      existsSync(folder) ? [{ kind: 'folder', path: FOLDER }] : [],
    );
  }
});

test('a rename and a drag move in the sidebar undo with Cmd/Ctrl+Z, and the rename redoes with Shift+Cmd/Ctrl+Z', async ({
  page,
  workerServer,
}) => {
  test.setTimeout(180_000);
  const root = workerServer.contentDir;
  await mkdir(join(root, TRIP, INNER), { recursive: true });
  await writeFile(join(root, TRIP, INNER, 'leaf.md'), '# Leaf\n');
  await writeFile(join(root, `${PAGE}.md`), '# Page\n');

  try {
    await page.goto('/');
    await expect(sidebarTreeItem(page, `${PAGE}.md`)).toBeVisible({ timeout: 60_000 });

    const { promise: renameHeld, resolve: releaseRename } = Promise.withResolvers<void>();
    const { promise: renameSent, resolve: markRenameSent } = Promise.withResolvers<void>();
    await routeBrainMutation(
      page,
      'rename-path',
      async (route) => {
        const response = await route.fetch();
        markRenameSent();
        await renameHeld;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await sidebarTreeItem(page, `${PAGE}.md`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Rename/ }).click({ timeout: 5_000 });
    const input = page.getByRole('textbox', { name: new RegExp(`rename ${PAGE}\\.md`, 'i') });
    await input.fill(RENAMED);
    await input.press('Enter');
    await renameSent;
    await expect(sidebarTreeItem(page, `${RENAMED}.md`)).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => existsSync(join(root, `${RENAMED}.md`)), { timeout: 15_000 })
      .toBe(true);
    await shoot(page, '7-page-renamed');

    await pressOutsideTextFields(page, 'ControlOrMeta+z');
    releaseRename();
    await expect(sidebarTreeItem(page, `${PAGE}.md`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => existsSync(join(root, `${PAGE}.md`)), { timeout: 15_000 }).toBe(true);
    await expect
      .poll(() => existsSync(join(root, `${RENAMED}.md`)), { timeout: 15_000 })
      .toBe(false);
    await expect(toast(page, `Undid rename of ${PAGE}.md`)).toBeVisible();
    await shoot(page, '8-rename-undone');

    await pressOutsideTextFields(page, 'ControlOrMeta+Shift+z');
    await expect(sidebarTreeItem(page, `${RENAMED}.md`)).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => existsSync(join(root, `${RENAMED}.md`)), { timeout: 15_000 })
      .toBe(true);
    await expect.poll(() => existsSync(join(root, `${PAGE}.md`)), { timeout: 15_000 }).toBe(false);
    await expect(toast(page, `Redid rename of ${PAGE}.md`)).toBeVisible();
    await shoot(page, '9-rename-redone');

    await sidebarTreeItem(page, TRIP).click();
    await expect(sidebarTreeItem(page, INNER)).toBeVisible({ timeout: 10_000 });
    await dragTreeRowToEmptyRootArea(page, `${TRIP}/${INNER}`, true);
    await expect
      .poll(() => existsSync(join(root, INNER, 'leaf.md')), { timeout: 15_000 })
      .toBe(true);
    await expect(sidebarRowAt(page, `${INNER}/`)).toBeVisible({ timeout: 10_000 });
    await shoot(page, '10-folder-moved');

    const { promise: undoHeld, resolve: releaseUndo } = Promise.withResolvers<void>();
    const { promise: undoSent, resolve: markUndoSent } = Promise.withResolvers<void>();
    await routeBrainMutation(
      page,
      'rename-path',
      async (route) => {
        markUndoSent();
        await undoHeld;
        await route.continue();
      },
      { times: 1 },
    );
    await pressOutsideTextFields(page, 'ControlOrMeta+z');
    await undoSent;
    await expect(sidebarRowAt(page, `${TRIP}/${INNER}/`)).toBeVisible({ timeout: 10_000 });
    await writeFile(join(root, `${NUDGE}.md`), '# Nudge\n');
    await expect(sidebarTreeItem(page, `${NUDGE}.md`)).toBeVisible({ timeout: 15_000 });
    releaseUndo();
    await expect
      .poll(() => existsSync(join(root, TRIP, INNER, 'leaf.md')), { timeout: 15_000 })
      .toBe(true);
    await expect.poll(() => existsSync(join(root, INNER)), { timeout: 15_000 }).toBe(false);
    await expect(toast(page, `Undid move of ${INNER}/`)).toBeVisible();
    await expect(sidebarRowAt(page, `${TRIP}/${INNER}/`)).toBeVisible({ timeout: 10_000 });
    await expect(sidebarRowAt(page, `${INNER}/`)).toHaveCount(0);
    await shoot(page, '11-move-undone');
  } finally {
    await removeAndEmptyTrash(workerServer.baseURL, [
      { kind: 'file', path: `${PAGE}.md` },
      { kind: 'file', path: `${RENAMED}.md` },
      { kind: 'folder', path: TRIP },
      { kind: 'folder', path: INNER },
      { kind: 'file', path: NUDGE },
    ]);
  }
});

test('a page created in the sidebar goes to the trash with Cmd/Ctrl+Z and comes back with Shift+Cmd/Ctrl+Z', async ({
  page,
  workerServer,
}) => {
  test.setTimeout(180_000);
  const file = join(workerServer.contentDir, `${CREATED}.md`);

  try {
    await page.goto('/');
    await expect(
      page.locator('[data-slot="sidebar-container"]').getByRole('treeitem').first(),
    ).toBeVisible({ timeout: 60_000 });

    await page
      .getByTestId('sidebar-toolbar')
      .getByRole('button', { name: 'New file', exact: true })
      .click();
    const input = page.getByRole('textbox', { name: /rename Untitled\.md/i });
    await input.fill(CREATED);
    await input.press('Enter');
    await expect(sidebarTreeItem(page, `${CREATED}.md`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => existsSync(file)).toBe(true);
    await shoot(page, '12-page-created');

    await pressOutsideTextFields(page, 'ControlOrMeta+z');
    await expect(sidebarTreeItem(page, `${CREATED}.md`)).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => existsSync(file), { timeout: 15_000 }).toBe(false);
    await expect(toast(page, `Undid creation of ${CREATED}.md`)).toBeVisible();
    expect(await listTrash(workerServer.baseURL)).toContainEqual(
      expect.objectContaining({
        kind: CONVERGED_HOST ? 'document' : 'file',
        path: `${CREATED}.md`,
      }),
    );
    await shoot(page, '13-create-undone');

    await pressOutsideTextFields(page, 'ControlOrMeta+Shift+z');
    await expect(sidebarTreeItem(page, `${CREATED}.md`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => existsSync(file), { timeout: 15_000 }).toBe(true);
    await expect(toast(page, `Redid creation of ${CREATED}.md`)).toBeVisible();
    expect(await listTrash(workerServer.baseURL)).not.toContainEqual(
      expect.objectContaining({ path: `${CREATED}.md` }),
    );
    await shoot(page, '14-create-redone');
  } finally {
    await removeAndEmptyTrash(workerServer.baseURL, [{ kind: 'file', path: `${CREATED}.md` }]);
  }
});
