import { listingEntryPath, readBrainListing } from '../brain-listing.test-helper';
import {
  dragTreeRowToEmptyRootArea,
  expect,
  resetContentToFixtureBaseline,
  test,
} from './_helpers';
import { browserTabSessionStorageKey } from './_helpers/tab-session-storage-key.ts';

async function expectDocNames(
  baseURL: string,
  { present, absent }: { present: string; absent: string },
): Promise<void> {
  await expect(async () => {
    const { items } = await readBrainListing(baseURL, { recursive: true });
    const names = items.map(listingEntryPath).filter(Boolean);
    expect(names).toContain(present);
    expect(names).not.toContain(absent);
  }).toPass({ timeout: 15_000 });
}

test.describe('file-tree drag-to-root (PRD-7043)', () => {
  test.beforeEach(async ({ workerServer }) => {
    await resetContentToFixtureBaseline(workerServer.baseURL, workerServer.contentDir);
  });

  test('dropping a nested folder on empty tree space promotes it to the brain root', async ({
    page,
    api,
    workerServer,
  }) => {
    await api.seedDocs([
      { name: 'parent/child/note', markdown: '# Note\n\nNested.\n' },
      { name: 'top', markdown: '# Top\n' },
    ]);

    await page.goto('/');
    const sidebar = page.locator('[data-slot="sidebar-container"]');
    const parentRow = sidebar.getByRole('treeitem', { name: 'parent', exact: true });
    await expect(parentRow).toBeVisible({ timeout: 20_000 });

    await parentRow.click();
    await expect(sidebar.getByRole('treeitem', { name: 'child', exact: true })).toBeVisible({
      timeout: 10_000,
    });

    await sidebar.getByRole('treeitem', { name: 'child', exact: true }).click();
    await sidebar.getByRole('treeitem', { name: 'note.md', exact: true }).dblclick();
    await expect(page).toHaveURL(/parent\/child\/note\.md$/);
    const sessionKey = await browserTabSessionStorageKey(workerServer.baseURL);
    const active = () =>
      page.evaluate((key) => {
        const session = JSON.parse(localStorage.getItem(key) ?? '{}');
        const id = session.panes?.[0]?.activeTabId;
        return { id, name: session.tabAddresses?.[id] };
      }, sessionKey);
    await expect.poll(active).toMatchObject({ name: 'parent/child/note.md' });
    const before = await active();

    await dragTreeRowToEmptyRootArea(page, 'parent/child', true);

    await expectDocNames(workerServer.baseURL, {
      present: 'child/note.md',
      absent: 'parent/child/note.md',
    });

    await expect(page).toHaveURL(/#\/child\/note\.md$/);
    await expect.poll(active).toEqual({ id: before.id, name: 'child/note.md' });
    await page.reload();
    await expect(page).toHaveURL(/#\/child\/note\.md$/);
    await expect.poll(active).toEqual({ id: before.id, name: 'child/note.md' });

    await expect(sidebar.locator('[role="treeitem"][data-item-path="child/"]')).toBeVisible({
      timeout: 10_000,
    });
    await expect(sidebar.getByRole('treeitem', { name: 'child', exact: true })).toHaveCount(1, {
      timeout: 10_000,
    });
  });

  test('dropping a nested file on empty tree space promotes it to the brain root', async ({
    page,
    api,
    workerServer,
  }) => {
    await api.seedDocs([
      { name: 'folder/note', markdown: '# Note\n\nNested file.\n' },
      { name: 'top', markdown: '# Top\n' },
    ]);

    await page.goto('/');
    const sidebar = page.locator('[data-slot="sidebar-container"]');
    const folderRow = sidebar.getByRole('treeitem', { name: 'folder', exact: true });
    await expect(folderRow).toBeVisible({ timeout: 20_000 });

    await folderRow.click();
    await expect(sidebar.getByRole('treeitem', { name: 'note.md', exact: true })).toBeVisible({
      timeout: 10_000,
    });

    await dragTreeRowToEmptyRootArea(page, 'folder/note', false);

    await expectDocNames(workerServer.baseURL, { present: 'note.md', absent: 'folder/note.md' });

    await expect(sidebar.locator('[role="treeitem"][data-item-path="note.md"]')).toBeVisible({
      timeout: 10_000,
    });
    await expect(sidebar.getByRole('treeitem', { name: 'note.md', exact: true })).toHaveCount(1, {
      timeout: 10_000,
    });
  });
});
