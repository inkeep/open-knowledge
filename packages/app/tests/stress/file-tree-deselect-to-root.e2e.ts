import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { listingEntryPath, readBrainListing } from '../brain-listing.test-helper';
import { clickEmptyTreeArea, expect, resetContentToFixtureBaseline, test } from './_helpers';

const SIDEBAR = '[data-slot="sidebar-container"]';

async function createFileAndGetDocName(
  page: Page,
  baseURL: string,
  name: string,
): Promise<string[]> {
  await page.getByRole('button', { name: 'New file', exact: true }).click();
  const input = page.getByRole('textbox', { name: /rename Untitled\.md/i });
  await expect(input).toBeVisible({ timeout: 10_000 });
  await input.fill(name);
  await input.press('Enter');

  let names: string[] = [];
  await expect(async () => {
    const { items } = await readBrainListing(baseURL, { recursive: true });
    names = items.map(listingEntryPath).filter(Boolean);
    expect(names.some((n) => n.endsWith(`/${name}.md`) || n === `${name}.md`)).toBe(true);
  }).toPass({ timeout: 15_000 });
  return names;
}

test.describe('file-tree deselect-to-root', () => {
  test.beforeEach(async ({ workerServer }) => {
    await resetContentToFixtureBaseline(workerServer.baseURL, workerServer.contentDir);
  });

  test.afterEach(({ workerServer }) => {
    for (const path of ['created-at-root.md', 'folder/created-in-folder.md']) {
      rmSync(join(workerServer.contentDir, path), { force: true });
    }
  });

  test('empty-space click deselects the row for creation but leaves the editor view', async ({
    page,
    api,
    workerServer,
  }) => {
    await api.seedDocs([
      { name: 'folder/note', markdown: '# Note\n' },
      { name: 'top', markdown: '# Top\n' },
    ]);

    await page.goto('/#/folder/note.md');
    const sidebar = page.locator(SIDEBAR);
    const selectedNote = sidebar.getByRole('treeitem', {
      name: 'note.md',
      exact: true,
      selected: true,
    });
    await expect(selectedNote).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveURL(/folder\/note\.md$/, { timeout: 10_000 });

    await selectedNote.click();
    const focusedRow = page.locator('[data-item-path="folder/note.md"][data-item-focused="true"]');
    await expect(focusedRow).toHaveCount(1, { timeout: 10_000 });
    const ringColorBefore = await focusedRow.evaluate((el) =>
      getComputedStyle(el).getPropertyValue('--trees-focus-ring-color').trim(),
    );
    expect(ringColorBefore).not.toBe('transparent');
    expect(ringColorBefore.length).toBeGreaterThan(0);

    await clickEmptyTreeArea(page);

    await expect(
      sidebar.getByRole('treeitem', { name: 'note.md', exact: true, selected: true }),
    ).toHaveCount(0, { timeout: 10_000 });
    await expect(async () => {
      const ringColorAfter = await page
        .locator('[data-item-path="folder/note.md"][data-item-focused="true"]')
        .evaluate((el) => getComputedStyle(el).getPropertyValue('--trees-focus-ring-color').trim());
      expect(ringColorAfter).toBe('transparent');
    }).toPass({ timeout: 10_000 });
    await expect(sidebar.getByRole('treeitem', { name: 'note.md', exact: true })).toBeVisible();
    await expect(page).toHaveURL(/folder\/note\.md$/);

    const names = await createFileAndGetDocName(page, workerServer.baseURL, 'created-at-root');
    expect(names).toContain('created-at-root.md');
    expect(names).not.toContain('folder/created-at-root.md');
  });

  test('without the empty-space click, New File still lands in the active folder', async ({
    page,
    api,
    workerServer,
  }) => {
    await api.seedDocs([
      { name: 'folder/note', markdown: '# Note\n' },
      { name: 'top', markdown: '# Top\n' },
    ]);

    await page.goto('/#/folder/note.md');
    const sidebar = page.locator(SIDEBAR);
    await expect(
      sidebar.getByRole('treeitem', { name: 'note.md', exact: true, selected: true }),
    ).toBeVisible({ timeout: 20_000 });

    const names = await createFileAndGetDocName(page, workerServer.baseURL, 'created-in-folder');
    expect(names).toContain('folder/created-in-folder.md');
    expect(names).not.toContain('created-in-folder.md');
  });
});
