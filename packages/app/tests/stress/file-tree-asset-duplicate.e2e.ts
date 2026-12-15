import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { createPngBuffer, expect, test } from './_helpers';

const SIDEBAR = '[data-slot="sidebar-container"]';
const DUPLICATE_UNAVAILABLE = 'Duplicate is unavailable on this server';

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function treeRow(page: Page, name: string): Locator {
  return page.locator(SIDEBAR).getByRole('treeitem', { name, exact: true });
}

function seedImageFolder(contentDir: string, runId: string): { folder: string; bytes: Buffer } {
  const folder = `asset-dup-${runId}`;
  const bytes = createPngBuffer(`asset-dup-${runId}`);
  ownedContentFolders.push(join(contentDir, folder));
  mkdirSync(join(contentDir, folder), { recursive: true });
  writeFileSync(join(contentDir, folder, 'john.png'), bytes);
  return { folder, bytes };
}

async function openFolder(page: Page, folder: string): Promise<void> {
  const row = treeRow(page, folder);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(row).toHaveAttribute('aria-expanded', 'true', { timeout: 10_000 });
  await expect(treeRow(page, 'john.png')).toBeVisible({ timeout: 15_000 });
}

async function duplicateFromRowMenu(page: Page): Promise<void> {
  await treeRow(page, 'john.png').click({ button: 'right' });
  const duplicate = page.getByRole('menuitem', { name: 'Duplicate', exact: true });
  await expect(duplicate).toBeEnabled({ timeout: 10_000 });
  await duplicate.click();
}

async function expectSelectedCopy(page: Page, folder: string, name: string): Promise<void> {
  const row = treeRow(page, name);
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
  await expect(page).toHaveURL(
    new RegExp(`#/__asset__/${folder}/${encodeURIComponent(name).replace(/\./g, '\\.')}$`),
  );
}

test.describe('sidebar Duplicate on an image', () => {
  test('the row menu duplicates an image as a selected copy, and a second Duplicate numbers the next copy', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const { folder, bytes } = seedImageFolder(workerServer.contentDir, runId);

    await page.goto('/');
    await openFolder(page, folder);

    await duplicateFromRowMenu(page);
    await expectSelectedCopy(page, folder, 'john copy.png');
    await expect(
      page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="success"]', {
        hasText: 'File duplicated',
      }),
    ).toBeVisible();

    await duplicateFromRowMenu(page);
    await expectSelectedCopy(page, folder, 'john copy 2.png');

    expect(readdirSync(join(workerServer.contentDir, folder)).sort()).toEqual([
      'john copy 2.png',
      'john copy.png',
      'john.png',
    ]);
    expect(readFileSync(join(workerServer.contentDir, folder, 'john copy.png'))).toEqual(bytes);
  });

  test('a server that does not offer asset Duplicate greys the row item and explains Cmd/Ctrl+D', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const { folder } = seedImageFolder(workerServer.contentDir, runId);
    let strippedServerInfo = false;
    await page.route('**/api/server-info', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { fileOps?: Record<string, boolean> };
      if (body.fileOps !== undefined) {
        delete body.fileOps.assetDuplicate;
        strippedServerInfo = true;
      }
      await route.fulfill({ response, json: body });
    });

    await page.goto('/');
    await openFolder(page, folder);
    expect(strippedServerInfo).toBe(true);

    await treeRow(page, 'john.png').click({ button: 'right' });
    const greyed = page.getByRole('menuitem', { name: DUPLICATE_UNAVAILABLE });
    await expect(greyed).toBeVisible({ timeout: 10_000 });
    await expect(greyed).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(greyed).toBeHidden();

    await treeRow(page, 'john.png').click();
    await expect(treeRow(page, 'john.png')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ControlOrMeta+d');

    await expect(
      page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="error"]', {
        hasText: DUPLICATE_UNAVAILABLE,
      }),
    ).toBeVisible({ timeout: 10_000 });
    expect(readdirSync(join(workerServer.contentDir, folder))).toEqual(['john.png']);
  });
});
