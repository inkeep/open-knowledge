import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { Page } from '@playwright/test';
import { isBrainTreeListing } from '../brain-listing.test-helper';
import { expect, readSourceCaretHead, routeBrainMutation, test } from './_helpers';

const MARKER = 'zebra-marker-7892';
const DOC_CONTENT = `# Hello

This file has memorable content: ${MARKER}.
`;

const PERSISTENCE_SETTLE_MS = 3_000;

const sidebar = (page: Page) => page.locator('[data-slot="sidebar-container"]');
const folderRow = (page: Page, folderName: string) =>
  sidebar(page).getByRole('treeitem', { name: folderName, exact: true });

test.describe('FileTree sidebar rename — content preservation', () => {
  test.afterEach(({ workerServer }) => {
    for (const path of ['renamed-doc.md', 'bar/something.md', 'source-mode-renamed.md']) {
      rmSync(join(workerServer.contentDir, path), { force: true });
    }
  });

  test('content stays in editor and on disk; no orphan at old path', async ({
    page,
    api,
    workerServer,
  }) => {
    await api.seedDocs([{ name: 'source-doc', markdown: DOC_CONTENT }]);
    await page.goto('/#/source-doc.md');
    await page.waitForLoadState('domcontentloaded');
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(MARKER, {
      timeout: 15_000,
    });

    const sourceItem = page.getByRole('treeitem', { name: /source-doc\.md/ });
    await sourceItem.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /rename/i }).click({ timeout: 5_000 });
    const renameInput = page.getByRole('textbox', { name: /rename source-doc\.md/i });
    await renameInput.fill('renamed-doc.md');
    await renameInput.press('Enter');

    const destination = page.locator(
      '[data-ok-activity-host="renamed-doc.md"] .ProseMirror[contenteditable="true"]',
    );
    await expect(destination).toBeVisible({ timeout: 15_000 });
    await expect(destination).toContainText(MARKER);
    await page.evaluate(() => {
      document.addEventListener(
        'keydown',
        (event) => {
          const editor = document.querySelector(
            '[data-ok-activity-host="renamed-doc.md"] .ProseMirror[contenteditable="true"]',
          );
          document.body.dataset.renameFirstKeyTarget =
            editor?.contains(event.target as Node) === true ? 'editor' : 'other';
        },
        { capture: true, once: true },
      );
    });
    await page.keyboard.type('visual-after-rename');
    expect(await page.locator('body').getAttribute('data-rename-first-key-target')).toBe('editor');
    await expect(destination).toContainText('visual-after-rename');

    await wait(PERSISTENCE_SETTLE_MS);

    const renamedContent = readFileSync(join(workerServer.contentDir, 'renamed-doc.md'), 'utf-8');
    expect(renamedContent).toContain(MARKER);
    expect(renamedContent).toContain('visual-after-rename');

    const oldPath = join(workerServer.contentDir, 'source-doc.md');
    expect(existsSync(oldPath)).toBe(false);
  });

  test('renaming the active doc keeps navigation on the renamed doc while page list refresh lags', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'foo/index', markdown: '# Foo index' },
      { name: 'bar/hello', markdown: '# Bar hello\n\nrename-stays-here' },
    ]);

    let serveLaggingPages = false;
    let laggingPagesServed = 0;

    await page.route(isBrainTreeListing, async (route) => {
      if (!serveLaggingPages) {
        await route.fallback();
        return;
      }

      laggingPagesServed++;
      const response = await route.fetch();
      const listing = (await response.json()) as {
        items: Array<{ kind: string; path: string }>;
      };
      await route.fulfill({
        response,
        json: {
          ...listing,
          items: listing.items.filter(
            (entry) => entry.kind !== 'document' || entry.path === 'foo/index.md',
          ),
        },
      });
    });

    await routeBrainMutation(page, 'rename-path', async (route) => {
      const body = route.request().postDataJSON() as {
        kind?: string;
        fromPath?: string;
        toPath?: string;
        path?: string;
      } | null;
      const response = await route.fetch();
      if (
        (body?.kind === 'file' &&
          body?.fromPath === 'bar/hello.md' &&
          body?.toPath === 'bar/something.md') ||
        body?.path === 'bar/something.md'
      ) {
        serveLaggingPages = true;
      }
      await route.fulfill({ response });
    });

    await page.goto('/#/foo/index.md');
    await expect(page.getByRole('button', { name: 'foo/index.md', exact: true })).toBeVisible({
      timeout: 10_000,
    });

    await page.goto('/#/bar/hello.md');
    await expect(page.getByRole('button', { name: 'bar/hello.md', exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(
      'rename-stays-here',
      {
        timeout: 15_000,
      },
    );

    const sourceItem = page.getByRole('treeitem', { name: 'hello.md', exact: true });
    await sourceItem.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /rename/i }).click({ timeout: 5_000 });
    const renameInput = page.getByRole('textbox', { name: /rename hello\.md/i });
    await renameInput.fill('something.md');
    await renameInput.press('Enter');

    await expect.poll(() => laggingPagesServed, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect(page).toHaveURL(/#\/bar\/something\.md$/);
    await expect(page.getByRole('button', { name: 'bar/something.md', exact: true })).toBeVisible({
      timeout: 10_000,
    });
    const destination = page.locator(
      '[data-ok-activity-host="bar/something.md"] .ProseMirror[contenteditable="true"]',
    );
    await expect(destination).toBeVisible({ timeout: 15_000 });
    await expect(destination).toContainText('rename-stays-here');
    await page.keyboard.type('lagged-list-key');
    await expect(destination).toContainText('lagged-list-key');
  });

  test('source mode regains its visible editor after an inline rename without a second click', async ({
    page,
    api,
    workerServer,
  }) => {
    await api.seedDocs([{ name: 'source-mode-doc', markdown: '# Source mode\n\nsource-before' }]);
    await page.goto('/#/source-mode-doc.md');
    await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
    const source = page.locator(
      '[data-ok-activity-host="source-mode-doc.md"] .cm-content[contenteditable="true"]',
    );
    await expect(source).toBeVisible({ timeout: 15_000 });
    await expect(source).toContainText('source-before');
    await source.focus();
    await source.press('ControlOrMeta+End');
    const sourceCaret = await readSourceCaretHead(page);
    expect(sourceCaret).toBe('# Source mode\n\nsource-before'.length);

    const sourceItem = page.getByRole('treeitem', { name: /source-mode-doc\.md/ });
    await sourceItem.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /rename/i }).click({ timeout: 5_000 });
    const renameInput = page.getByRole('textbox', { name: /rename source-mode-doc\.md/i });
    await renameInput.fill('source-mode-renamed.md');
    await renameInput.press('Enter');

    await expect(page).toHaveURL(/#\/source-mode-renamed\.md$/);
    const destination = page.locator(
      '[data-ok-activity-host="source-mode-renamed.md"] .cm-content[contenteditable="true"]',
    );
    await expect(destination).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => readSourceCaretHead(page)).toBe(sourceCaret);
    await page.keyboard.type('source-after-rename');
    await expect(destination).toContainText('source-beforesource-after-rename');
    await wait(PERSISTENCE_SETTLE_MS);
    expect(readFileSync(join(workerServer.contentDir, 'source-mode-renamed.md'), 'utf-8')).toBe(
      '# Source mode\n\nsource-beforesource-after-rename',
    );
  });

  test('renaming the active doc preserves expanded non-active nested folders', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'foo/deep/leaf', markdown: '# Leaf' },
      { name: 'bar/hello', markdown: '# Bar hello\n\nrename-stays-here' },
    ]);

    await page.goto('/#/bar/hello.md');
    await expect(page.getByRole('button', { name: 'bar/hello.md', exact: true })).toBeVisible({
      timeout: 10_000,
    });

    await expect(
      sidebar(page).getByRole('treeitem', { name: 'hello.md', exact: true }),
    ).toHaveAttribute('aria-selected', 'true');

    const fooRow = folderRow(page, 'foo');
    await expect(fooRow).toHaveAttribute('aria-expanded', 'false', { timeout: 10_000 });
    await fooRow.focus();
    await fooRow.press('ArrowRight');
    await expect(fooRow).toHaveAttribute('aria-expanded', 'true');

    const deepRow = folderRow(page, 'deep');
    await expect(deepRow).toHaveAttribute('aria-expanded', 'false', { timeout: 10_000 });
    await deepRow.focus();
    await deepRow.press('ArrowRight');
    await expect(deepRow).toHaveAttribute('aria-expanded', 'true');
    await expect(sidebar(page).getByRole('treeitem', { name: 'leaf.md', exact: true })).toBeVisible(
      { timeout: 10_000 },
    );

    const sourceItem = page.getByRole('treeitem', { name: 'hello.md', exact: true });
    await sourceItem.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /rename/i }).click({ timeout: 5_000 });
    const renameInput = page.getByRole('textbox', { name: /rename hello\.md/i });
    await renameInput.fill('something.md');
    await renameInput.press('Enter');

    await expect(page).toHaveURL(/#\/bar\/something\.md$/);
    await expect(page.getByRole('button', { name: 'bar/something.md', exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(fooRow).toHaveAttribute('aria-expanded', 'true');
    await expect(deepRow).toHaveAttribute('aria-expanded', 'true');
    await expect(sidebar(page).getByRole('treeitem', { name: 'leaf.md', exact: true })).toBeVisible(
      { timeout: 10_000 },
    );
  });

  test('phantom guard: opening a non-existent doc does NOT create a file', async ({
    page,
    workerServer,
  }) => {
    await page.goto(workerServer.baseURL);
    await page.waitForLoadState('domcontentloaded');

    await page.evaluate(async () => {
      await fetch('/v1/brains/local/documents/content?path=nonexistent-ghost.md', {
        headers: { 'openknowledge-connection-type': 'browser' },
      }).then((r) => r.json());
    });

    await wait(PERSISTENCE_SETTLE_MS);

    const ghostPath = join(workerServer.contentDir, 'nonexistent-ghost.md');
    expect(existsSync(ghostPath)).toBe(false);
  });
});
