import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './_helpers';
import { browserTabSessionStorageKey, savedPane } from './_helpers/tab-session-storage-key.ts';

const PLACEHOLDER = 'Start writing to create this page';

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
});

function uniqueStamp(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const editorTab = (page: Page, documentPath: string) =>
  page.locator(`[data-editor-tab-id="${documentPath}.md"]`);

const visibleEditor = (page: Page) =>
  page.locator('.ProseMirror:not(.composer-prosemirror)').filter({ visible: true }).first();

function emptyPlaceholder(editor: Locator): Promise<string> {
  return editor.evaluate((element) => getComputedStyle(element, '::before').content);
}

async function openMissingPage(page: Page, anchorDoc: string, missingDoc: string): Promise<void> {
  await page.goto(`/#/${anchorDoc}.md`);
  await expect(editorTab(page, anchorDoc)).toHaveAttribute('data-active-tab', 'true');
  await page.evaluate((documentPath) => {
    window.location.hash = `#/${documentPath}.md`;
  }, missingDoc);
}

test('a page that does not exist yet shows the create placeholder and writes nothing while viewed', async ({
  page,
  api,
  workerServer,
}) => {
  const stamp = uniqueStamp();
  const anchorDoc = `placeholder-anchor-${stamp}`;
  const missingDoc = `placeholder-missing-${stamp}`;
  await api.createPage(`${anchorDoc}.md`);

  await openMissingPage(page, anchorDoc, missingDoc);

  const editor = visibleEditor(page);
  await expect.poll(() => emptyPlaceholder(editor), { timeout: 15_000 }).toBe(`"${PLACEHOLDER}"`);
  await expect(editor).toBeVisible();
  expect(await editor.evaluate((element) => element.childElementCount)).toBe(0);
  expect(existsSync(join(workerServer.contentDir, `${missingDoc}.md`))).toBe(false);
});

test('a cold load straight to a page that does not exist yet shows the create placeholder', async ({
  page,
  workerServer,
}) => {
  const missingDoc = `placeholder-cold-${uniqueStamp()}`;

  await page.goto(`/#/${missingDoc}.md`);

  const editor = visibleEditor(page);
  await expect.poll(() => emptyPlaceholder(editor), { timeout: 15_000 }).toBe(`"${PLACEHOLDER}"`);
  expect(existsSync(join(workerServer.contentDir, `${missingDoc}.md`))).toBe(false);
});

test('a link opened after viewing a page that does not exist yet stays on that link', async ({
  page,
  api,
  workerServer,
}) => {
  const storageKey = await browserTabSessionStorageKey(workerServer.baseURL);
  const stamp = uniqueStamp();
  const anchorDoc = `placeholder-anchor-${stamp}`;
  const missingDoc = `placeholder-left-${stamp}`;
  const linkedDoc = `placeholder-linked-${stamp}`;
  await api.createPage(`${anchorDoc}.md`);
  await api.createPage(`${linkedDoc}.md`);

  await openMissingPage(page, anchorDoc, missingDoc);
  await expect
    .poll(() => emptyPlaceholder(visibleEditor(page)), { timeout: 15_000 })
    .toBe(`"${PLACEHOLDER}"`);
  await expect
    .poll(async () => (await page.evaluate(savedPane, storageKey))?.activeTabId, {
      timeout: 15_000,
    })
    .toBe(`${missingDoc}.md`);

  await page.goto('about:blank');
  await page.goto(`/#/${linkedDoc}.md`);

  await expect(editorTab(page, anchorDoc)).toHaveCount(1, { timeout: 15_000 });
  await expect(editorTab(page, missingDoc)).toHaveCount(0, { timeout: 15_000 });
  await expect(page).toHaveURL(new RegExp(`#/${linkedDoc}\\.md$`));
  await expect(editorTab(page, linkedDoc)).toHaveAttribute('data-active-tab', 'true');
});

test('typing into a page that does not exist yet hides the placeholder and creates the page', async ({
  page,
  api,
  workerServer,
}) => {
  const stamp = uniqueStamp();
  const anchorDoc = `placeholder-anchor-${stamp}`;
  const missingDoc = `placeholder-typed-${stamp}`;
  const typed = `Created from the placeholder ${stamp}`;
  ownedContentPaths.push(join(workerServer.contentDir, `${missingDoc}.md`));
  await api.createPage(`${anchorDoc}.md`);

  await openMissingPage(page, anchorDoc, missingDoc);

  const editor = visibleEditor(page);
  await expect.poll(() => emptyPlaceholder(editor), { timeout: 15_000 }).toBe(`"${PLACEHOLDER}"`);
  await editor.click({ position: { x: 4, y: 4 } });
  await page.keyboard.insertText(typed);

  await expect(editor).toContainText(typed, { timeout: 5_000 });
  await expect.poll(() => emptyPlaceholder(editor)).toBe('none');
  const path = join(workerServer.contentDir, `${missingDoc}.md`);
  await expect
    .poll(() => (existsSync(path) ? readFileSync(path, 'utf-8') : ''), { timeout: 15_000 })
    .toContain(typed);
});
