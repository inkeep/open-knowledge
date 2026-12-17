import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  expect,
  filterCriticalErrors,
  type LogEntry,
  test,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

const errors: LogEntry[] = [];

async function openDoc(
  page: Page,
  api: {
    createPage(path: string): Promise<void>;
    replaceDoc(documentPath: string, md: string): Promise<void>;
  },
  documentPath: string,
  body: string,
): Promise<void> {
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(documentPath, body);
  await page.goto(`/#/${documentPath}.md`);
  await waitForProvider(page);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
}

async function switchToSource(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
  await page.waitForSelector('.cm-content');
}

test.beforeEach(async ({ page }) => {
  errors.length = 0;
  page.on('pageerror', (err) => errors.push({ type: 'uncaught', text: err.message }));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const location = msg.location();
    errors.push({
      type: 'error',
      text: msg.text(),
      url: location.url,
      line: location.lineNumber,
    });
  });
});

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
  expect(filterCriticalErrors(errors), 'Expected zero critical console errors').toEqual([]);
});

test.describe('local-target links', () => {
  test('the Links tab classifies existing and missing files and pages', async ({
    page,
    api,
    workerServer,
  }) => {
    const folder = `local-target-matrix-${randomUUID().slice(0, 8)}`;
    ownedContentFolders.push(join(workerServer.contentDir, folder));
    const documentPath = `${folder}/matrix`;
    const assetsDir = join(workerServer.contentDir, folder, 'assets');
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, 'NOTICE'), 'existing extensionless file\n', 'utf-8');

    await openDoc(
      page,
      api,
      documentPath,
      [
        '# Local target matrix',
        '',
        '[existing file](assets/NOTICE)',
        '[missing file](assets/missing.pdf)',
        '[missing document](missing.md)',
        '',
      ].join('\n'),
    );

    await page.locator('#tab-links').click();
    await expect(page.getByText('Assets', { exact: true })).toBeVisible();

    const existingFile = `${folder}/assets/NOTICE`;
    const missingFile = `${folder}/assets/missing.pdf`;
    await expect(
      page.getByRole('button', { name: `File ${existingFile}, line 3. Go to reference.` }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByRole('button', { name: `Missing file ${missingFile}, line 4. Go to reference.` }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /Missing page: existing file/i })).toHaveCount(0);
    await expect(
      page.getByRole('button', {
        name: /Missing page: .*missing.*\. Click to create\./i,
      }),
    ).toBeVisible();
  });

  test('creating a missing file heals WYSIWYG and source diagnostics without reload', async ({
    page,
    api,
    workerServer,
  }) => {
    const folder = `local-target-heal-${randomUUID().slice(0, 8)}`;
    ownedContentFolders.push(join(workerServer.contentDir, folder));
    const documentPath = `${folder}/matrix`;
    const relativeTarget = 'assets/report.pdf';
    const targetPath = join(workerServer.contentDir, folder, relativeTarget);
    mkdirSync(join(workerServer.contentDir, folder, 'assets'), { recursive: true });

    await openDoc(page, api, documentPath, `# Healing\n\n[the report](${relativeTarget})\n`);

    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror) [data-resolution-state="unresolved"]'),
    ).toHaveCount(1, { timeout: 15_000 });

    await switchToSource(page);
    const diagnostic = page.locator('.cm-md-link-broken');
    await expect(diagnostic).toHaveCount(1, { timeout: 15_000 });
    await expect
      .poll(() => diagnostic.evaluate((element) => getComputedStyle(element).textDecorationStyle))
      .toBe('wavy');

    writeFileSync(targetPath, '%PDF-1.4 real watcher target\n', 'utf-8');

    await expect(diagnostic).toHaveCount(0, { timeout: 25_000 });

    await page.getByRole('button', { name: 'Markdown editor', pressed: true }).click();
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror) [data-resolution-state="asset"]'),
    ).toHaveCount(1, { timeout: 15_000 });
  });

  test('deleting a referenced file breaks WYSIWYG and source diagnostics without reload', async ({
    page,
    api,
    workerServer,
  }) => {
    const folder = `local-target-break-${randomUUID().slice(0, 8)}`;
    ownedContentFolders.push(join(workerServer.contentDir, folder));
    const documentPath = `${folder}/matrix`;
    const relativeTarget = 'assets/report.pdf';
    const targetPath = join(workerServer.contentDir, folder, relativeTarget);
    mkdirSync(join(workerServer.contentDir, folder, 'assets'), { recursive: true });
    writeFileSync(targetPath, '%PDF-1.4 real watcher target\n', 'utf-8');

    await openDoc(page, api, documentPath, `# Breaking\n\n[the report](${relativeTarget})\n`);

    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror) [data-resolution-state="asset"]'),
    ).toHaveCount(1, { timeout: 15_000 });

    await switchToSource(page);
    const diagnostic = page.locator('.cm-md-link-broken');
    await expect(diagnostic).toHaveCount(0);

    unlinkSync(targetPath);

    await expect(diagnostic).toHaveCount(1, { timeout: 25_000 });

    await page.getByRole('button', { name: 'Markdown editor', pressed: true }).click();
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror) [data-resolution-state="unresolved"]'),
    ).toHaveCount(1, { timeout: 15_000 });
  });
});
