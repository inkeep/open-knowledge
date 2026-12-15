import type { Page } from '@playwright/test';
import {
  createPdfBuffer,
  createSizedPngBuffer,
  expect,
  test,
  waitForImageDecoded,
} from './_helpers';

async function expectNoRecoveredEdits(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const pool = window.__providerPool;
        const entry = pool?.getActive();
        return entry?.kind === 'active' && entry.hasSynced && !pool?.hasPendingReplay();
      }),
    )
    .toBe(true);
  const copies = await page.evaluate(async () => {
    const databases = (await indexedDB.databases()).filter(
      (db) => db.name?.startsWith('ok@') && db.name.endsWith(':recovered-edits-v1'),
    );
    if (databases.length === 0) throw new Error('Recovery storage was not initialized');
    return Promise.all(
      databases.map(async ({ name }) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name as string);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          return await new Promise<unknown[]>((resolve, reject) => {
            const request = db.transaction('edits').objectStore('edits').getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
        } finally {
          db.close();
        }
      }),
    );
  });
  expect(copies.flat()).toEqual([]);
  await expect(
    page
      .locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')
      .filter({ hasText: /Unsent edits to|Kept unsent edits|Couldn't save/ }),
  ).toHaveCount(0);
}

async function verifyEmbeds(page: Page, expectedImage?: string) {
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror):visible').first();
  await expect(editor).toBeVisible();
  await expect(editor.locator('img:not(.ProseMirror-separator)')).toHaveCount(2);
  if (expectedImage) {
    await expect
      .poll(async () =>
        editor
          .locator('img:not(.ProseMirror-separator)')
          .evaluateAll(
            (images, expected) =>
              images.length === 2 &&
              images.every((image) =>
                decodeURIComponent((image as HTMLImageElement).src).includes(expected),
              ),
            expectedImage,
          ),
      )
      .toBe(true);
  }
  for (const image of await editor.locator('img:not(.ProseMirror-separator)').all()) {
    await waitForImageDecoded(image);
  }
  await expect(editor.locator('a.ok-file-attachment')).toHaveCount(1);
  await expect
    .poll(async () => {
      const href = await editor.locator('a.ok-file-attachment').getAttribute('href');
      if (!href) return 'missing-href';
      const response = await page.request.get(new URL(href, page.url()).href, {
        headers: {
          'openknowledge-connection-type': 'browser',
          'openknowledge-asset-delivery': 'bytes',
        },
      });
      return response.ok() && (await response.body()).subarray(0, 5).toString() === '%PDF-'
        ? 'ok'
        : `${response.status()}: ${await response.text()}`;
    })
    .toBe('ok');
}

async function exerciseRename(page: Page, oldName: string, nextName: string) {
  const sidebar = page.locator('[data-slot="sidebar-container"]').first();
  const folder = sidebar.getByRole('treeitem', { name: /^assets$/ });
  if ((await folder.count()) && (await folder.getAttribute('aria-expanded')) !== 'true')
    await folder.click();
  const row = sidebar.getByRole('treeitem', { name: oldName, exact: true });
  await expect(row).toBeVisible();
  await row.click();
  await row.focus();
  await row.press('F2');
  const input = sidebar.locator('input').last();
  await expect(input).toBeVisible();
  await input.fill(nextName);
  await input.press('Enter');
  await expect(sidebar.getByRole('treeitem', { name: nextName, exact: true })).toBeVisible();
  await page.waitForURL((url) => decodeURIComponent(url.hash).includes(nextName));
  await page.getByRole('button', { name: 'notes/deep/page.md', exact: true }).click();
}

async function exerciseMove(page: Page) {
  const sidebar = page.locator('[data-slot="sidebar-container"]').first();
  const source = sidebar.locator('[role=treeitem][data-item-path="assets/"]');
  const destination = sidebar.getByRole('treeitem', { name: 'archive', exact: true });
  await source.dragTo(destination);
  if ((await destination.getAttribute('aria-expanded')) !== 'true') await destination.click();
  await expect(sidebar.locator('[role=treeitem][data-item-path="archive/assets/"]')).toBeVisible();
  await page.getByRole('button', { name: 'notes/deep/page.md', exact: true }).click();
}

test('nested wiki embeds and file blocks survive local asset renames and folder moves', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([
    {
      name: 'notes/deep/page',
      markdown:
        '# Wiki assets\n\n![[pic.png|Bare image]]\n\n![[assets/pic.png|Project image]]\n\n<WikiEmbedFile src="/assets/spec.pdf" target="assets/spec.pdf" size="1 KB" />\n',
    },
    { name: 'archive/readme', markdown: '# Archive\n' },
    { name: 'assets/readme', markdown: '# Assets\n' },
  ]);
  for (const [name, _mimeType, buffer] of [
    ['pic.png', 'image/png', createSizedPngBuffer(160, 80)],
    ['spec.pdf', 'application/pdf', createPdfBuffer(1)],
  ] as const) {
    await api.upload(buffer, {
      kind: 'new',
      name: name,
      placement: 'parent_dir',
      parentDocumentPath: 'assets/readme.md',
    });
  }
  const url = `${workerServer.baseURL}/#/notes/deep/page.md`;
  await page.goto(url);
  await verifyEmbeds(page);
  await exerciseRename(page, 'pic.png', 'final.png');
  await verifyEmbeds(page, 'assets/final.png');
  await exerciseRename(page, 'spec.pdf', 'final.pdf');
  await verifyEmbeds(page, 'assets/final.png');
  await expect(page.locator('.ProseMirror:visible a.ok-file-attachment')).toHaveAttribute(
    'href',
    /assets\/final\.pdf/,
  );
  await exerciseMove(page);
  await verifyEmbeds(page, 'archive/assets/final.png');
  await page.reload();
  await verifyEmbeds(page, 'archive/assets/final.png');
});

test('moving and renaming an open notes folder keeps embeds without recovery notices', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([
    { name: 'notes/page', markdown: '# Recovery rename\n\n![[pic.png]]\n' },
    { name: 'parent/readme', markdown: '# Parent\n' },
  ]);
  await api.upload(createSizedPngBuffer(160, 80), {
    kind: 'new',
    name: 'pic.png',
    placement: 'parent_dir',
    parentDocumentPath: 'notes/page.md',
  });
  await page.goto(`${workerServer.baseURL}/#/notes/page.md`);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror):visible').first();
  await expect(editor).toContainText('Recovery rename');
  await waitForImageDecoded(editor.locator('img:not(.ProseMirror-separator)'));
  const sidebar = page.locator('[data-slot="sidebar-container"]').first();
  await sidebar
    .locator('[role=treeitem][data-item-path="notes/"]')
    .dragTo(sidebar.getByRole('treeitem', { name: 'parent', exact: true }));
  const movedPage = page.getByRole('button', { name: 'parent/notes/page.md', exact: true });
  await movedPage.click();
  await expect(editor).toContainText('Recovery rename');
  const parent = sidebar.getByRole('treeitem', { name: 'parent', exact: true });
  if ((await parent.getAttribute('aria-expanded')) !== 'true') await parent.click();
  const notes = sidebar.locator('[role=treeitem][data-item-path="parent/notes/"]');
  await notes.click();
  await notes.focus();
  await notes.press('F2');
  const rename = sidebar.getByRole('textbox', { name: 'Rename notes', exact: true });
  await rename.fill('renamed');
  await rename.press('Enter');
  await page.waitForURL((url) => url.hash === '#/parent/renamed/');
  await page.getByRole('button', { name: 'parent/renamed/page.md', exact: true }).click();
  await expect(editor).toContainText('Recovery rename');
  await waitForImageDecoded(editor.locator('img:not(.ProseMirror-separator)'));
  await expectNoRecoveredEdits(page);
  await page.reload();
  await expect(editor).toContainText('Recovery rename');
  await waitForImageDecoded(editor.locator('img:not(.ProseMirror-separator)'));
  await expectNoRecoveredEdits(page);
});
