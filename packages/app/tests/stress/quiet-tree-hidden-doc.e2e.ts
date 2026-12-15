import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { readListedDocumentNames } from '../brain-listing.test-helper';
import { expect, test } from './_helpers';

function uniqueStamp(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const sidebar = (page: Page) => page.locator('[data-slot="sidebar-container"]');
const fileRow = (page: Page, fileName: string) =>
  sidebar(page).getByRole('treeitem', { name: fileName, exact: true });
const folderRow = (page: Page, folderName: string) =>
  sidebar(page).getByRole('treeitem', { name: folderName, exact: true });
const selectedRow = (page: Page) => sidebar(page).locator('[aria-selected="true"]');
const treeScroller = (page: Page) => sidebar(page).locator('[data-file-tree-virtualized-scroll]');
const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

const editorHeading = (page: Page, text: string) =>
  page.locator('.ProseMirror:not(.composer-prosemirror) h1', { hasText: text });

async function settleFrames(page: Page, frames = 5): Promise<void> {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let remaining = count;
        const tick = () => {
          if (--remaining <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    frames,
  );
}

async function waitForPagesToInclude(baseURL: string, docNames: string[]): Promise<void> {
  await expect
    .poll(
      async () => {
        const listed = await readListedDocumentNames(baseURL).catch(() => null);
        if (listed === null) return ['__listing-fetch-failed__'];
        const known = new Set(listed);
        return docNames.filter((name) => !known.has(name));
      },
      { timeout: 15_000 },
    )
    .toEqual([]);
}

async function createFolder(baseURL: string, path: string): Promise<void> {
  const response = await fetch(`${baseURL}/v1/brains/local/folders`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  if (!response.ok && response.status !== 409) {
    throw new Error(`create-folder failed for ${path}: ${response.status}`);
  }
}

test('opening a tree-hidden doc keeps the tree quiet: previous row deselects, no auto-scroll', async ({
  page,
  api,
  workerServer,
}) => {
  const stamp = uniqueStamp();
  const hiddenDir = `.quiet-scratch-${stamp}`;
  const hiddenDocName = `${hiddenDir}/hidden-note`;
  ownedContentPaths.push(join(workerServer.contentDir, hiddenDir));
  const targetDoc = `zz-quiet-target-${stamp}`;

  const fillerNames = Array.from(
    { length: 40 },
    (_, i) => `quiet-filler-${stamp}-${String(i).padStart(2, '0')}`,
  );
  for (const name of fillerNames) {
    await api.createPage(`${name}.md`);
  }
  await api.createPage(`${targetDoc}.md`);

  mkdirSync(join(workerServer.contentDir, hiddenDir), { recursive: true });
  writeFileSync(
    join(workerServer.contentDir, hiddenDir, 'hidden-note.md'),
    '# Quiet hidden note\n',
    'utf-8',
  );
  await waitForPagesToInclude(workerServer.baseURL, [hiddenDocName, targetDoc]);

  await page.goto(`/#/${targetDoc}.md`);
  await fileRow(page, `${targetDoc}.md`).waitFor({ state: 'visible', timeout: 15_000 });
  await expect(selectedRow(page)).toHaveCount(1);
  await expect(selectedRow(page)).toHaveAttribute('aria-label', `${targetDoc}.md`);

  expect(await treeScroller(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await treeScroller(page).evaluate((el) => {
    el.scrollTop = 0;
  });
  expect(await treeScroller(page).evaluate((el) => el.scrollTop)).toBe(0);

  await page.evaluate((docName) => {
    window.location.hash = `#/${docName}.md`;
  }, hiddenDocName);

  await expect(editorHeading(page, 'Quiet hidden note')).toBeVisible({ timeout: 15_000 });

  await settleFrames(page);
  await expect(selectedRow(page)).toHaveCount(0);
  expect(await treeScroller(page).evaluate((el) => el.scrollTop)).toBe(0);

  await treeScroller(page).evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await fileRow(page, `${targetDoc}.md`).waitFor({ state: 'visible', timeout: 15_000 });
  await expect(selectedRow(page)).toHaveCount(0);
});

test('visible ancestors of a partially-hidden path stay expanded while the tree stays quiet', async ({
  page,
  api,
  workerServer,
}) => {
  const stamp = uniqueStamp();
  const startDoc = `quiet-start-${stamp}`;
  const parentFolder = `quiet-parent-${stamp}`;
  const hiddenChildDocName = `${parentFolder}/.hidden-child`;
  ownedContentPaths.push(join(workerServer.contentDir, parentFolder));

  await createFolder(workerServer.baseURL, parentFolder);
  await api.createPage(`${startDoc}.md`);
  await api.createPage(`${parentFolder}/sibling-note.md`);
  writeFileSync(
    join(workerServer.contentDir, parentFolder, '.hidden-child.md'),
    '# Quiet hidden child\n',
    'utf-8',
  );
  await waitForPagesToInclude(workerServer.baseURL, [hiddenChildDocName, startDoc]);

  await page.goto(`/#/${startDoc}.md`);
  await fileRow(page, `${startDoc}.md`).waitFor({ state: 'visible', timeout: 15_000 });
  await expect(selectedRow(page)).toHaveCount(1);
  await expect(selectedRow(page)).toHaveAttribute('aria-label', `${startDoc}.md`);

  await treeScroller(page).evaluate((el) => {
    el.scrollTop = 0;
  });
  await folderRow(page, parentFolder).waitFor({ state: 'visible', timeout: 15_000 });
  await expect(folderRow(page, parentFolder)).toHaveAttribute('aria-expanded', 'false');

  await page.evaluate((docName) => {
    window.location.hash = `#/${docName}.md`;
  }, hiddenChildDocName);

  await expect(editorHeading(page, 'Quiet hidden child')).toBeVisible({ timeout: 15_000 });

  await expect(folderRow(page, parentFolder)).toHaveAttribute('aria-expanded', 'true');
  await settleFrames(page);
  await expect(folderRow(page, parentFolder)).toHaveAttribute('aria-expanded', 'true');
  await expect(selectedRow(page)).toHaveCount(0);
  expect(await treeScroller(page).evaluate((el) => el.scrollTop)).toBe(0);
});

test('a direct link opens a page inside a dot folder without selecting a Files row', async ({
  page,
  api,
  workerServer,
}) => {
  const stamp = uniqueStamp();
  const visibleDoc = `visible-${stamp}`;
  await api.seedDocs([{ name: visibleDoc, markdown: '# Visible note\n' }]);
  const hiddenDir = `.indicator-scratch-${stamp}`;
  const hiddenDocName = `${hiddenDir}/indicator-note`;
  ownedContentPaths.push(join(workerServer.contentDir, hiddenDir));

  mkdirSync(join(workerServer.contentDir, hiddenDir), { recursive: true });
  writeFileSync(
    join(workerServer.contentDir, hiddenDir, 'indicator-note.md'),
    '# Indicator note\n',
    'utf-8',
  );
  await waitForPagesToInclude(workerServer.baseURL, [hiddenDocName, visibleDoc]);

  await page.goto(`/#/${hiddenDocName}.md`);
  await expect(editorHeading(page, 'Indicator note')).toBeVisible({ timeout: 15_000 });

  await expect(fileRow(page, `${visibleDoc}.md`)).toBeVisible();
  await expect(folderRow(page, hiddenDir)).toHaveCount(0);
  await expect(selectedRow(page)).toHaveCount(0);
});
