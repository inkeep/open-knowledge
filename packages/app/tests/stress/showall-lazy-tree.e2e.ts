import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { createPngBuffer, escapeRegExp, expect, recordDirectoryReads, test } from './_helpers';

const PAGED_CHILD_COUNT = 450;
const EXPAND_TO_VISIBLE_BUDGET_MS = 3_000;
const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function uniqueStamp(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 1e8).toString(36)}`;
}

function fileRow(page: Page, filename: string) {
  return page.getByRole('treeitem', {
    name: new RegExp(`^${escapeRegExp(filename)}(?:\\s|$)`),
  });
}

function folderRow(page: Page, folderName: string) {
  return page.getByRole('treeitem', {
    name: new RegExp(`^${escapeRegExp(folderName)}/?(?:\\s|$)`),
  });
}

async function expandFolder(page: Page, folderName: string): Promise<void> {
  const row = folderRow(page, folderName);
  await expect(row).toHaveAttribute('aria-expanded', 'false');
  await row.focus();
  await row.press('ArrowRight');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
}

async function collapseFolder(page: Page, folderName: string): Promise<void> {
  const row = folderRow(page, folderName);
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await row.focus();
  await row.press('ArrowLeft');
  await expect(row).toHaveAttribute('aria-expanded', 'false');
}

test('the sidebar reads one directory per uncached expansion and never re-reads expanded folders', async ({
  page,
  api,
  workerServer,
}) => {
  const stamp = uniqueStamp();
  const rootDoc = `ns-root-${stamp}`;
  const first = `ns-first-${stamp}`;
  const second = `ns-second-${stamp}`;
  const third = `ns-third-${stamp}`;
  const nested = `nested-${stamp}`;
  const diskOnlyDir = `ns-disk-${stamp}`;

  await api.seedDocs([
    { name: rootDoc, markdown: '# root\n' },
    { name: `${first}/child-a`, markdown: '# a\n' },
    { name: `${second}/child-b`, markdown: '# b\n' },
    { name: `${third}/child-c`, markdown: '# c\n' },
  ]);
  ownedContentPaths.push(
    join(workerServer.contentDir, first, nested),
    join(workerServer.contentDir, diskOnlyDir),
  );
  mkdirSync(join(workerServer.contentDir, first, nested), { recursive: true });
  writeFileSync(join(workerServer.contentDir, first, nested, 'deep-doc.md'), '# deep\n', 'utf-8');
  mkdirSync(join(workerServer.contentDir, diskOnlyDir), { recursive: true });
  writeFileSync(join(workerServer.contentDir, diskOnlyDir, 'diagram.png'), createPngBuffer());

  const { reads, loadFolderPaths } = recordDirectoryReads(page);

  await page.goto('/');
  await page.waitForLoadState('domcontentloaded');

  await expect(folderRow(page, diskOnlyDir)).toBeVisible({ timeout: 15_000 });
  await expect(fileRow(page, `${rootDoc}.md`)).toBeVisible();
  await expect(fileRow(page, 'child-a.md')).toBeHidden();
  await loadFolderPaths(workerServer.baseURL);
  await expect.poll(() => reads.filter((read) => read.parentPath === '').length).toBe(1);
  const readsAfterSeed = reads.length;

  const expandStartedAt = Date.now();
  await expandFolder(page, first);
  await expect(fileRow(page, 'child-a.md')).toBeVisible({ timeout: 15_000 });
  expect(Date.now() - expandStartedAt).toBeLessThan(EXPAND_TO_VISIBLE_BUDGET_MS);
  await expandFolder(page, second);
  await expect(fileRow(page, 'child-b.md')).toBeVisible({ timeout: 15_000 });
  await expandFolder(page, third);
  await expect(fileRow(page, 'child-c.md')).toBeVisible({ timeout: 15_000 });
  await expandFolder(page, nested);
  await expect(fileRow(page, 'deep-doc.md')).toBeVisible({ timeout: 15_000 });
  await expandFolder(page, diskOnlyDir);
  await expect(fileRow(page, 'diagram.png')).toBeVisible({ timeout: 15_000 });

  expect(reads.slice(readsAfterSeed)).toEqual([
    { parentPath: first, cursor: null },
    { parentPath: second, cursor: null },
    { parentPath: third, cursor: null },
    { parentPath: `${first}/${nested}`, cursor: null },
    { parentPath: diskOnlyDir, cursor: null },
  ]);

  await collapseFolder(page, second);
  await expandFolder(page, second);
  await expect(fileRow(page, 'child-b.md')).toBeVisible();
  expect(reads).toHaveLength(readsAfterSeed + 5);
});

test('folder containing same-name .md and .mdx lists and edits both independently', async ({
  page,
  workerServer,
}) => {
  const stamp = uniqueStamp();
  const folder = `showall-dupe-${stamp}`;
  const stem = `foo-${stamp}`;
  const mdxSentinel = `edited-mdx-${stamp}`;
  const mdPath = join(workerServer.contentDir, folder, `${stem}.md`);
  const mdxPath = join(workerServer.contentDir, folder, `${stem}.mdx`);

  ownedContentPaths.push(join(workerServer.contentDir, folder));
  mkdirSync(join(workerServer.contentDir, folder), { recursive: true });
  writeFileSync(mdPath, '# Markdown sibling\n', 'utf-8');
  writeFileSync(mdxPath, '# MDX sibling\n', 'utf-8');
  const mdBytes = readFileSync(mdPath);

  await page.goto('/');
  await page.waitForLoadState('domcontentloaded');

  await expect(folderRow(page, folder)).toBeVisible({ timeout: 15_000 });
  await expandFolder(page, folder);

  const mdRow = fileRow(page, `${stem}.md`);
  const mdxRow = fileRow(page, `${stem}.mdx`);
  await expect(mdRow).toHaveCount(1);
  await expect(mdxRow).toHaveCount(1);
  await mdxRow.click();
  await expect(page.locator('.ProseMirror', { hasText: 'MDX sibling' })).toBeVisible({
    timeout: 30_000,
  });
  const editor = page.locator('.ProseMirror').first();
  await editor.click();
  await page.keyboard.insertText(`\n${mdxSentinel}`);
  await expect(editor).toContainText(mdxSentinel);
  await expect
    .poll(() => readFileSync(mdxPath, 'utf-8'), { timeout: 15_000 })
    .toContain(mdxSentinel);
  expect(readFileSync(mdPath)).toEqual(mdBytes);

  await mdRow.click();
  await expect(page.locator('.ProseMirror', { hasText: 'Markdown sibling' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator('[data-slot="sidebar-container"]')).toBeVisible();
});

test('a large folder pages in as the reader scrolls to its end', async ({ page, workerServer }) => {
  const stamp = uniqueStamp();
  const bigFolder = `paged-${stamp}`;
  ownedContentPaths.push(join(workerServer.contentDir, bigFolder));
  mkdirSync(join(workerServer.contentDir, bigFolder), { recursive: true });
  for (let i = 0; i < PAGED_CHILD_COUNT; i++) {
    writeFileSync(
      join(workerServer.contentDir, bigFolder, `entry-${String(i).padStart(3, '0')}.png`),
      createPngBuffer(`entry ${i}`),
    );
  }
  const { reads, loadFolderPaths } = recordDirectoryReads(page);

  await page.goto('/');
  await page.waitForLoadState('domcontentloaded');
  await expect(folderRow(page, bigFolder)).toBeVisible({ timeout: 15_000 });

  await loadFolderPaths(workerServer.baseURL);
  await expandFolder(page, bigFolder);
  await expect(fileRow(page, 'entry-000.png')).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() => reads.filter((read) => read.parentPath === bigFolder))
    .toEqual([{ parentPath: bigFolder, cursor: null }]);

  await fileRow(page, 'entry-000.png').hover();
  const lastRow = fileRow(page, `entry-${PAGED_CHILD_COUNT - 1}.png`);
  await expect(async () => {
    await page.mouse.wheel(0, 4_000);
    await expect(lastRow).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });

  const folderReads = reads.filter((read) => read.parentPath === bigFolder);
  expect(folderReads).toHaveLength(3);
  expect(folderReads[0]?.cursor).toBeNull();
  expect(folderReads.slice(1).every((read) => read.cursor !== null)).toBe(true);
  expect(reads.filter((read) => read.parentPath === '')).toHaveLength(1);
  await expect(page.getByRole('status').filter({ hasText: 'Showing the first' })).toHaveCount(0);
});
